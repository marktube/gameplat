// 掼蛋引擎（《竞技掼蛋竞赛规则（试行）》口径，家庭局简化处已注明）：
// - 两副牌 108 张，4 人对家组队（0&2 vs 1&3），每人 27 张；出牌顺序座位号 +1（逆时针）。
// - 双方各自级数从 2 打起；本副打庄家方（上一副上游方）级数，首副打 2、
//   由 init.dealer 座位领出（官方首副抓牌定首出，简化为 dealer，缺省座位 0）。
// - 升级：上游搭档二游 +3 / 三游 +2 / 下游 +1，封顶 A；下一副打上游方新级数。
// - 过 A：打 A 方一家上游且搭档非下游即整场胜（finished()=true）；
//   试行规则无"三次不过退回 2"，打 A 失败留 A（aFails 仅记录次数，不退级）。
// - 进贡（第二副起）：单贡下游进上游最大牌（逢人配除外），上游还一张 ≤10 的
//   非级牌（2 可还；打 2 时 2 为级牌不可还；逢人配不可还；无 ≤10 非级牌时还
//   除逢人配外最小牌），还后下游领出。头游+末游时下游是上游搭档，照样进贡。
//   双下双贡：两人各进最大牌，大的给上游、小的给二游，同点由上游下家进上游，
//   对应还牌后由进贡给上游者领出。抗贡：进贡方合计两张大王则免贡，上游领出
//   （自动触发，不可选择不抗）。双下时另两人并列末游（rank=4,4），不再分三/末游。
// - 借风（接风）：上游/二游打完最后一手且余家均不压，其搭档领出；被压过则
//   按一圈都过后最后出牌者领出的通则处理。一队两人出完或三人出完本副结束。
// - 报牌：剩余 ≤10 张时 view 中 reported=true 且张数公开（不露牌面）。
//
// 动作契约（EngineAction）：
// - {type:"play", cards:[...], choice?:"9,9"} 出牌；逢人配原样传，配点放 choice
//   （多张按 cards 中逢人配顺序逗号分隔；缺省取最强解释，见 combo.ts）
// - {type:"pass"} 过牌（领出时不可过）
// - {type:"tribute", cards:[一张]} 进贡（须为手中最大牌，逢人配除外）
// - {type:"return", cards:[一张]} 还贡（须 ≤10 非级牌，见上）
// - {type:"next"} 结算后开下一副；整场结束后开新整场（级数重置，dealer=发动作座位）
// 非法动作返回 {ok:false,error} 且不改状态（含重复牌/手里张数校验）。
// onTimeout：到截止时间后进贡/还贡自动选牌、跟牌自动过、领出自动出最小单张
// （整手恰好成型时整手出完，同 suggestPlay 领出建议）、
// 结算自动开下一副；未到截止时间返回 false。
import {
  LEVEL_RANKS,
  buildDeck,
  cardLabel,
  cardStrength,
  isValidCard,
  isWild,
  makeRng,
  naturalValue,
  rankOf,
  shuffleWith,
  sortHand,
  type Card,
} from "./cards.ts";
import { canBeat, classify, suggestPlay, type Combo } from "./combo.ts";
import type {
  ActionResult,
  EngineAction,
  EngineInit,
  GameEngine,
  GameFactory,
} from "../types.ts";

export { classify, canBeat, suggestPlay } from "./combo.ts";
export type { Combo, ComboType, PlaySuggestion } from "./combo.ts";
export { sortHand, buildDeck, cardLabel } from "./cards.ts";
export type { Card } from "./cards.ts";

export const GD_CONFIG = {
  /** 出牌/进贡/还贡思考窗口（毫秒），超时自动处理，见 onTimeout */
  turnTimeoutMs: 20000,
  /** 本副结算停留窗口（毫秒），超时自动开下一副（UI 也可发 next 提前开） */
  overTimeoutMs: 20000,
  /** 报牌阈值：剩余不超过此张数须报牌 */
  reportAt: 10,
};

export function teamOf(seat: number): number {
  return seat % 2;
}
export function partnerOf(seat: number): number {
  return (seat + 2) % 4;
}

/** 进贡可选牌：除逢人配外牌力最大的牌（同力多张任选其一） */
export function tributeCandidates(hand: Card[], level: string): Card[] {
  const pool = hand.filter((c) => !isWild(c, level));
  if (pool.length === 0) return [];
  const max = Math.max(...pool.map((c) => cardStrength(c, level)));
  return [...new Set(pool.filter((c) => cardStrength(c, level) === max))];
}

/**
 * 还贡可选牌：点数 ≤10 的非级牌（逢人配与级牌不可还，2 在非打 2 时可还）；
 * 一张都没有时只能还除逢人配外最小的一张（官方：全手牌均大于 10 还最小牌）。
 */
export function returnCandidates(hand: Card[], level: string): Card[] {
  const ok = hand.filter((c) => {
    const r = rankOf(c);
    return r !== null && r !== "BJ" && r !== "RJ" && r !== level && naturalValue(r) <= 10;
  });
  if (ok.length > 0) return [...new Set(ok)];
  const pool = hand.filter((c) => !isWild(c, level));
  if (pool.length === 0) return [];
  const min = Math.min(...pool.map((c) => cardStrength(c, level)));
  return [...new Set(pool.filter((c) => cardStrength(c, level) === min))];
}

export type GuandanPhase = "tribute" | "return" | "playing" | "over" | "matchOver";

export interface TributePair {
  from: number;
  /** 收贡者；双贡在两人贡牌都提交后才按大小分配，之前为 null */
  to: number | null;
  card: Card | null;
  returned: Card | null;
  tributeDone: boolean;
  returnDone: boolean;
}

export interface TributeInfo {
  kind: "single" | "double";
  anti: boolean;
  pairs: TributePair[];
  /** 进贡还牌完成后（或抗贡时）的领出者 */
  leaderAfter: number | null;
  prevFirst: number;
  prevSecond: number | null;
}

export interface LastPlay {
  seat: number;
  cards: Card[];
  choice: string | null;
  combo: Combo;
}

export interface DealResult {
  deal: number;
  levelPlayed: string;
  /** 各座位名次 1..4；双下时另两人并列 4 */
  ranks: number[];
  /** 按名次排列的座位（双下时后两人为座位序，不分先后） */
  finishOrder: number[];
  winnerTeam: number;
  upgrade: number;
  doubleDown: boolean;
  levelsAfter: [string, string];
  passedA: boolean;
  aFail: boolean;
}

interface GDState {
  phase: GuandanPhase;
  /** 副序号（从 init.round 起，每开一副 +1） */
  deal: number;
  /** 庄家座位：首副为 init.dealer，之后为上一副上游 */
  dealer: number;
  /** 庄家方（本副打其级数） */
  dealerTeam: number;
  /** 本副级数点数，如 "7" */
  level: string;
  /** 双方级数下标（0=2 ... 12=A），下标为队号 seat%2 */
  levelsIdx: [number, number];
  hands: Card[][];
  /** 各家本副已打出的牌（牌数不变量：hands+played+tribute 在途 = 108） */
  played: Card[][];
  /** 本副洗牌后的完整牌序（存档复现） */
  deckOrder: Card[];
  seed: number;
  rngState: number;
  turn: number;
  lastPlay: LastPlay | null;
  /** 本圈已出/已过记录（领出后重置） */
  trick: { seat: number; cards: Card[] | null; choice: string | null }[];
  passes: number;
  /** 本副出完顺序（实际出完者；双下时只有前两人） */
  finishOrder: number[];
  ranks: (number | null)[];
  tribute: TributeInfo | null;
  prevFirst: number;
  prevSecond: number | null;
  prevDoubleDown: boolean;
  lastResult: DealResult | null;
  history: DealResult[];
  /** 双方打 A 失败次数（仅记录，留 A 不退级） */
  aFails: [number, number];
  matchWinner: number | null;
  points: number[];
  turnDeadline: number;
  log: string[];
}

class GuandanEngine implements GameEngine {
  readonly game = "guandan";
  st: GDState;
  names: (string | null)[];

  constructor(init: EngineInit) {
    this.names = Array.from({ length: 4 }, (_, i) => init.names[i] ?? null);
    const dealer =
      init.dealer !== undefined && Number.isInteger(init.dealer) && init.dealer >= 0 && init.dealer < 4
        ? init.dealer
        : 0;
    const seedBuf = new Uint32Array(1);
    crypto.getRandomValues(seedBuf);
    this.st = {
      phase: "playing",
      deal: init.round,
      dealer,
      dealerTeam: teamOf(dealer),
      level: "2",
      levelsIdx: [0, 0],
      hands: [[], [], [], []],
      played: [[], [], [], []],
      deckOrder: [],
      seed: seedBuf[0],
      rngState: seedBuf[0],
      turn: dealer,
      lastPlay: null,
      trick: [],
      passes: 0,
      finishOrder: [],
      ranks: [null, null, null, null],
      tribute: null,
      prevFirst: -1,
      prevSecond: null,
      prevDoubleDown: false,
      lastResult: null,
      history: [],
      aFails: [0, 0],
      matchWinner: null,
      points: Array.from({ length: 4 }, (_, i) => init.points[i] ?? 0),
      turnDeadline: 0,
      log: [],
    };
    this.startDeal(true);
  }

  nameOf(seat: number): string {
    return this.names[seat] ?? `玩家${seat + 1}`;
  }

  logEvent(msg: string) {
    const time = new Date().toLocaleTimeString("zh-CN", {
      hour12: false,
      timeZone: "Asia/Shanghai",
    });
    this.st.log.push(`[${time}] ${msg}`);
    if (this.st.log.length > 200) this.st.log.splice(0, this.st.log.length - 200);
  }

  setDeadline(ms: number) {
    this.st.turnDeadline = Date.now() + ms;
  }

  // ---------- 开副 / 进贡 ----------

  startDeal(first: boolean) {
    const st = this.st;
    if (!first) st.deal += 1;
    st.level = LEVEL_RANKS[st.levelsIdx[st.dealerTeam]];
    const rng = makeRng(st.rngState);
    const deck = shuffleWith(buildDeck(), rng);
    st.rngState = rng.state;
    st.deckOrder = [...deck];
    st.hands = [[], [], [], []];
    for (let i = 0; i < deck.length; i++) st.hands[i % 4].push(deck[i]);
    st.played = [[], [], [], []];
    st.finishOrder = [];
    st.ranks = [null, null, null, null];
    st.lastPlay = null;
    st.trick = [];
    st.passes = 0;
    st.tribute = null;
    this.logEvent(
      `第 ${st.deal + 1} 副开始，打 ${st.level}（庄家方 ${st.dealerTeam === 0 ? "0&2" : "1&3"}）`
    );

    if (first || st.prevFirst < 0) {
      st.phase = "playing";
      st.turn = st.dealer;
      this.setDeadline(GD_CONFIG.turnTimeoutMs);
      this.logEvent(`${this.nameOf(st.turn)} 首圈领出`);
      return;
    }

    // 进贡：双下两人进贡，单贡（含头游+末游）下游进上游
    const prevFirst = st.prevFirst;
    const tributers = st.prevDoubleDown
      ? [0, 1, 2, 3].filter((s) => teamOf(s) !== teamOf(prevFirst))
      : [[0, 1, 2, 3].find((s) => st.lastResult?.ranks[s] === 4) as number];
    const bigJokers = tributers.reduce(
      (n, s) => n + st.hands[s].filter((c) => c === "RJ").length,
      0
    );
    if (bigJokers >= 2) {
      // 抗贡：进贡方合计两张大王，免贡，上游领出
      st.tribute = {
        kind: st.prevDoubleDown ? "double" : "single",
        anti: true,
        pairs: [],
        leaderAfter: prevFirst,
        prevFirst,
        prevSecond: st.prevSecond,
      };
      st.phase = "playing";
      st.turn = prevFirst;
      this.setDeadline(GD_CONFIG.turnTimeoutMs);
      this.logEvent(`抗贡！进贡方握有两张大王，免贡，${this.nameOf(prevFirst)} 领出`);
      return;
    }
    st.tribute = {
      kind: st.prevDoubleDown ? "double" : "single",
      anti: false,
      pairs: tributers.map((from) => ({
        from,
        to: st.prevDoubleDown ? null : prevFirst,
        card: null,
        returned: null,
        tributeDone: false,
        returnDone: false,
      })),
      leaderAfter: null,
      prevFirst,
      prevSecond: st.prevSecond,
    };
    st.phase = "tribute";
    st.turn = tributers[0];
    this.setDeadline(GD_CONFIG.turnTimeoutMs);
    this.logEvent(
      `${tributers.map((s) => this.nameOf(s)).join("、")} 进贡（最大牌，逢人配除外）`
    );
  }

  /** 双贡分配：大的给上游、小的给二游，同点由上游下家进上游；随后转还贡阶段 */
  assignTribute() {
    const st = this.st;
    const t = st.tribute as TributeInfo;
    if (t.kind === "double") {
      const [a, b] = t.pairs;
      const sa = cardStrength(a.card as Card, st.level);
      const sb = cardStrength(b.card as Card, st.level);
      let toFirst: TributePair;
      if (sa !== sb) toFirst = sa > sb ? a : b;
      else toFirst = a.from === (t.prevFirst + 1) % 4 ? a : b; // 同点：上游下家进上游
      toFirst.to = t.prevFirst;
      (toFirst === a ? b : a).to = t.prevSecond;
      t.leaderAfter = toFirst.from;
    } else {
      t.leaderAfter = t.pairs[0].from;
    }
    for (const p of t.pairs) {
      const hand = st.hands[p.from];
      hand.splice(hand.indexOf(p.card as Card), 1);
      st.hands[p.to as number].push(p.card as Card);
      this.logEvent(
        `${this.nameOf(p.from)} 进贡 ${cardLabel(p.card as Card)} 给 ${this.nameOf(p.to as number)}`
      );
    }
    st.phase = "return";
    st.turn = t.pairs[0].to as number;
    this.setDeadline(GD_CONFIG.turnTimeoutMs);
  }

  // ---------- 动作入口 ----------

  action(seat: number, act: EngineAction): ActionResult {
    const st = this.st;
    if (!Number.isInteger(seat) || seat < 0 || seat >= 4) return { ok: false, error: "无效座位" };
    switch (act.type) {
      case "next":
        return this.onNext(seat);
      case "tribute":
        return this.onTribute(seat, act);
      case "return":
        return this.onReturn(seat, act);
      case "pass":
        return this.onPass(seat);
      case "play":
        return this.onPlay(seat, act);
      default:
        return { ok: false, error: `未知动作 ${act.type}` };
    }
  }

  onNext(seat: number): ActionResult {
    const st = this.st;
    if (st.phase === "over") {
      this.startDeal(false);
      return { ok: true };
    }
    if (st.phase === "matchOver") {
      // 新整场：级数/打A失败清零，发动作座位为首副庄家领出
      st.levelsIdx = [0, 0];
      st.aFails = [0, 0];
      st.matchWinner = null;
      st.history = [];
      st.lastResult = null;
      st.prevFirst = -1;
      st.prevSecond = null;
      st.prevDoubleDown = false;
      st.dealer = seat;
      st.dealerTeam = teamOf(seat);
      st.deal += 1;
      this.startDeal(true);
      return { ok: true };
    }
    return { ok: false, error: "本副未结束，不能开下一副" };
  }

  /** 校验 cards 恰为一张且在手里，返回该牌或错误 */
  singleCardInHand(seat: number, act: EngineAction): Card | ActionResult {
    if (!Array.isArray(act.cards) || act.cards.length !== 1 || !isValidCard(act.cards[0])) {
      return { ok: false, error: "须选择一张牌" };
    }
    const card = act.cards[0];
    if (!this.st.hands[seat].includes(card)) return { ok: false, error: "你没有这张牌" };
    return card;
  }

  onTribute(seat: number, act: EngineAction): ActionResult {
    const st = this.st;
    if (st.phase !== "tribute" || !st.tribute) return { ok: false, error: "当前不在进贡阶段" };
    const pair = st.tribute.pairs.find((p) => p.from === seat && !p.tributeDone);
    if (!pair) return { ok: false, error: "你不需要（或已经）进贡" };
    const card = this.singleCardInHand(seat, act);
    if (typeof card !== "string") return card;
    if (isWild(card, st.level)) return { ok: false, error: "逢人配不进贡" };
    if (!tributeCandidates(st.hands[seat], st.level).includes(card)) {
      return { ok: false, error: "进贡须为手中最大的一张牌（逢人配除外）" };
    }
    pair.card = card;
    pair.tributeDone = true;
    if (st.tribute.pairs.every((p) => p.tributeDone)) {
      this.assignTribute();
    } else {
      st.turn = st.tribute.pairs.find((p) => !p.tributeDone)?.from ?? seat;
      this.setDeadline(GD_CONFIG.turnTimeoutMs);
    }
    return { ok: true };
  }

  onReturn(seat: number, act: EngineAction): ActionResult {
    const st = this.st;
    if (st.phase !== "return" || !st.tribute) return { ok: false, error: "当前不在还贡阶段" };
    const pair = st.tribute.pairs.find((p) => p.to === seat && !p.returnDone);
    if (!pair) return { ok: false, error: "你不需要（或已经）还贡" };
    const card = this.singleCardInHand(seat, act);
    if (typeof card !== "string") return card;
    if (!returnCandidates(st.hands[seat], st.level).includes(card)) {
      return { ok: false, error: "还贡须为不超过 10 的非级牌（逢人配不可还）" };
    }
    st.hands[seat].splice(st.hands[seat].indexOf(card), 1);
    st.hands[pair.from].push(card);
    pair.returned = card;
    pair.returnDone = true;
    // 还贡牌面只有还者与收者知道，日志不具名牌面
    this.logEvent(`${this.nameOf(seat)} 还贡一张给 ${this.nameOf(pair.from)}`);
    if (st.tribute.pairs.every((p) => p.returnDone)) {
      st.phase = "playing";
      st.turn = st.tribute.leaderAfter as number;
      st.lastPlay = null;
      st.trick = [];
      st.passes = 0;
      this.setDeadline(GD_CONFIG.turnTimeoutMs);
      this.logEvent(`${this.nameOf(st.turn)} 首圈领出`);
    } else {
      st.turn = st.tribute.pairs.find((p) => !p.returnDone)?.to ?? seat;
      this.setDeadline(GD_CONFIG.turnTimeoutMs);
    }
    return { ok: true };
  }

  nextActive(from: number): number {
    for (let i = 1; i <= 4; i++) {
      const s = (from + i) % 4;
      if (this.st.hands[s].length > 0) return s;
    }
    return -1;
  }

  onPass(seat: number): ActionResult {
    const st = this.st;
    if (st.phase !== "playing") return { ok: false, error: "当前不在出牌阶段" };
    if (seat !== st.turn) return { ok: false, error: "还没轮到你" };
    if (!st.lastPlay) return { ok: false, error: "领出不能过牌" };
    st.trick.push({ seat, cards: null, choice: null });
    st.passes += 1;
    this.logEvent(`${this.nameOf(seat)} 过`);
    const last = st.lastPlay;
    const required = [0, 1, 2, 3].filter(
      (s) => st.hands[s].length > 0 && s !== last.seat
    ).length;
    if (st.passes >= required) {
      // 一圈都过：最后出牌者领出；其已出完则搭档借风领出
      let leader = last.seat;
      if (st.hands[leader].length === 0) {
        leader = st.hands[partnerOf(last.seat)].length > 0
          ? partnerOf(last.seat)
          : this.nextActive(last.seat);
        this.logEvent(`${this.nameOf(leader)} 借风领出`);
      }
      st.lastPlay = null;
      st.trick = [];
      st.passes = 0;
      st.turn = leader;
    } else {
      st.turn = this.nextActive(seat);
    }
    this.setDeadline(GD_CONFIG.turnTimeoutMs);
    return { ok: true };
  }

  onPlay(seat: number, act: EngineAction): ActionResult {
    const st = this.st;
    if (st.phase !== "playing") return { ok: false, error: "当前不在出牌阶段" };
    if (seat !== st.turn) return { ok: false, error: "还没轮到你" };
    const cards = act.cards;
    if (!Array.isArray(cards) || cards.length < 1 || cards.length > 10) {
      return { ok: false, error: "请选择要出的牌" };
    }
    // 手里张数校验（同编码重复牌按张数核对）
    const handCount = new Map<string, number>();
    for (const c of st.hands[seat]) handCount.set(c, (handCount.get(c) ?? 0) + 1);
    for (const c of cards) {
      if (!isValidCard(c)) return { ok: false, error: `非法牌面 ${String(c)}` };
      const n = handCount.get(c) ?? 0;
      if (n <= 0) return { ok: false, error: `你没有 ${cardLabel(c)}（或张数不足）` };
      handCount.set(c, n - 1);
    }
    const combo = classify(cards, st.level, act.choice ?? null);
    if (!combo) return { ok: false, error: "不是合法牌型（逢人配配点请放 choice）" };
    if (st.lastPlay && !canBeat(combo, st.lastPlay.combo)) {
      return { ok: false, error: `压不过上家的${st.lastPlay.combo.label}` };
    }
    // 校验全过才改状态
    for (const c of cards) st.hands[seat].splice(st.hands[seat].indexOf(c), 1);
    st.played[seat].push(...cards);
    st.lastPlay = { seat, cards: [...cards], choice: combo.choice, combo };
    st.trick.push({ seat, cards: [...cards], choice: combo.choice });
    st.passes = 0;
    this.logEvent(
      `${this.nameOf(seat)} 出 ${cards.map(cardLabel).join(" ")}（${combo.label}）` +
        (st.hands[seat].length > 0 && st.hands[seat].length <= GD_CONFIG.reportAt
          ? `，报牌剩 ${st.hands[seat].length} 张`
          : "")
    );
    if (st.hands[seat].length === 0) {
      st.finishOrder.push(seat);
      st.ranks[seat] = st.finishOrder.length;
      const label = ["上游", "二游", "三游"][st.finishOrder.length - 1];
      this.logEvent(`🎉 ${this.nameOf(seat)} ${label}！`);
      const doubleDown =
        st.finishOrder.length === 2 &&
        teamOf(st.finishOrder[0]) === teamOf(st.finishOrder[1]);
      if (st.finishOrder.length === 3 || doubleDown) {
        this.settle(doubleDown);
        return { ok: true };
      }
    }
    st.turn = this.nextActive(seat);
    this.setDeadline(GD_CONFIG.turnTimeoutMs);
    return { ok: true };
  }

  settle(doubleDown: boolean) {
    const st = this.st;
    const first = st.finishOrder[0];
    const second = st.finishOrder[1];
    const winnerTeam = teamOf(first);
    let finishOrder: number[];
    if (doubleDown) {
      const rest = [0, 1, 2, 3].filter((s) => !st.finishOrder.includes(s));
      for (const s of rest) st.ranks[s] = 4; // 双下并列末游
      finishOrder = [first, second, ...rest];
    } else {
      const last = [0, 1, 2, 3].find((s) => st.ranks[s] === null) as number;
      st.ranks[last] = 4;
      finishOrder = [...st.finishOrder, last];
    }
    const partnerRank = st.ranks[partnerOf(first)] as number;
    const upgrade = partnerRank === 2 ? 3 : partnerRank === 3 ? 2 : 1;
    const passedA = st.level === "A" && st.dealerTeam === winnerTeam && partnerRank !== 4;
    const aFail = st.level === "A" && !passedA;
    if (aFail) st.aFails[st.dealerTeam] += 1; // 留 A 不退级（试行规则无三次退 2）
    st.levelsIdx[winnerTeam] = Math.min(12, st.levelsIdx[winnerTeam] + upgrade);
    const result: DealResult = {
      deal: st.deal,
      levelPlayed: st.level,
      ranks: st.ranks.map((r) => r as number),
      finishOrder,
      winnerTeam,
      upgrade,
      doubleDown,
      levelsAfter: [
        LEVEL_RANKS[st.levelsIdx[0]],
        LEVEL_RANKS[st.levelsIdx[1]],
      ],
      passedA,
      aFail,
    };
    st.lastResult = result;
    st.history.push(result);
    st.prevFirst = first;
    st.prevSecond = second;
    st.prevDoubleDown = doubleDown;
    st.dealer = first;
    st.dealerTeam = winnerTeam;
    st.turn = -1;
    if (passedA) {
      st.phase = "matchOver";
      st.matchWinner = winnerTeam;
      st.turnDeadline = 0;
      this.logEvent(`🏆 ${this.nameOf(first)} 一方打过 A，整场获胜！`);
    } else {
      st.phase = "over";
      this.setDeadline(GD_CONFIG.overTimeoutMs);
      this.logEvent(
        `本副结束：${finishOrder.map((s) => this.nameOf(s)).join(" > ")}` +
          `${doubleDown ? "（双下）" : ""}，胜方升 ${upgrade} 级` +
          `（双方级数 ${result.levelsAfter[0]} / ${result.levelsAfter[1]}）` +
          (aFail ? "，打 A 未过，留 A" : "")
      );
    }
  }

  onTimeout(): boolean {
    const st = this.st;
    if (st.phase === "matchOver" || st.turnDeadline === 0) return false;
    if (Date.now() < st.turnDeadline) return false;
    if (st.phase === "over") {
      this.startDeal(false);
      return true;
    }
    if (st.phase === "tribute" && st.tribute) {
      for (const p of [...st.tribute.pairs]) {
        if (p.tributeDone) continue;
        const card = tributeCandidates(st.hands[p.from], st.level)[0];
        if (card) this.onTribute(p.from, { type: "tribute", cards: [card] });
      }
      return true;
    }
    if (st.phase === "return" && st.tribute) {
      for (const p of [...st.tribute.pairs]) {
        if (p.returnDone || p.to === null) continue;
        const cands = returnCandidates(st.hands[p.to], st.level);
        cands.sort((a, b) => cardStrength(a, st.level) - cardStrength(b, st.level));
        if (cands[0]) this.onReturn(p.to, { type: "return", cards: [cands[0]] });
      }
      return true;
    }
    if (st.phase === "playing" && st.turn >= 0) {
      const seat = st.turn;
      if (st.lastPlay) {
        this.logEvent(`${this.nameOf(seat)} 超时，自动过`);
        return this.onPass(seat).ok;
      }
      const sug = suggestPlay(st.hands[seat], null, st.level);
      if (!sug) return false;
      this.logEvent(`${this.nameOf(seat)} 超时，自动领出`);
      return this.onPlay(seat, { type: "play", cards: sug.cards, choice: sug.choice }).ok;
    }
    return false;
  }

  // ---------- 视图 / 持久化 ----------

  view(seat: number | null): any {
    const st = this.st;
    const serverNow = Date.now();
    const settled = st.phase === "over" || st.phase === "matchOver";
    const base: any = {
      game: this.game,
      serverNow,
      phase: st.phase,
      deal: st.deal,
      round: st.deal,
      dealer: st.dealer,
      dealerTeam: st.dealerTeam,
      /** 本副级牌点数 */
      level: st.level,
      /** 双方当前级数（下标=队号 0&2 / 1&3） */
      levels: [LEVEL_RANKS[st.levelsIdx[0]], LEVEL_RANKS[st.levelsIdx[1]]],
      levelsIdx: [...st.levelsIdx],
      teams: [
        [0, 2],
        [1, 3],
      ],
      turn: st.turn,
      active: [0, 1, 2, 3],
      players: this.names.map((n, i) => ({
        seat: i,
        name: n,
        team: teamOf(i),
        points: st.points[i],
        handCount: st.hands[i].length,
        /** 报牌标记：剩余 ≤10 张（且未出完） */
        reported: st.hands[i].length > 0 && st.hands[i].length <= GD_CONFIG.reportAt,
        rank: st.ranks[i],
        finished: st.finishOrder.includes(i),
        // 结算阶段亮剩余手牌；对局中严格掩牌（只有自己 top-level hand 可见）
        ...(settled ? { revealedHand: sortHand(st.hands[i], st.level) } : {}),
      })),
      lastPlay: st.lastPlay
        ? {
            seat: st.lastPlay.seat,
            cards: [...st.lastPlay.cards],
            choice: st.lastPlay.choice,
            combo: { ...st.lastPlay.combo, cards: [...st.lastPlay.combo.cards] },
          }
        : null,
      trick: st.trick.map((t) => ({ ...t, cards: t.cards ? [...t.cards] : null })),
      tribute: st.tribute
        ? {
            kind: st.tribute.kind,
            anti: st.tribute.anti,
            leaderAfter: st.tribute.leaderAfter,
            prevFirst: st.tribute.prevFirst,
            prevSecond: st.tribute.prevSecond,
            pairs: st.tribute.pairs.map((p) => ({
              from: p.from,
              to: p.to,
              // 贡牌双贡同时亮牌：都提交前只有进贡者自己可见；还贡牌只有还者/收者可见
              card:
                p.card !== null && (st.phase !== "tribute" || seat === p.from)
                  ? p.card
                  : null,
              returned:
                p.returned !== null && (seat === p.from || seat === p.to)
                  ? p.returned
                  : null,
              tributeDone: p.tributeDone,
              returnDone: p.returnDone,
            })),
          }
        : null,
      lastResult: st.lastResult ? JSON.parse(JSON.stringify(st.lastResult)) : null,
      history: JSON.parse(JSON.stringify(st.history)),
      aFails: [...st.aFails],
      matchWinner: st.matchWinner,
      turnDeadline: st.phase === "matchOver" ? null : st.turnDeadline,
      log: st.log.slice(-40),
    };
    if (seat === null || !Number.isInteger(seat) || seat < 0 || seat >= 4) return base;

    let hint: any = null;
    let eligibleCards: Card[] = [];
    if (st.phase === "playing" && st.turn === seat) {
      const sug = suggestPlay(st.hands[seat], st.lastPlay?.combo ?? null, st.level);
      hint = sug ? { cards: sug.cards, choice: sug.choice, combo: sug.combo } : null;
    }
    if (st.phase === "tribute" && st.tribute?.pairs.some((p) => p.from === seat && !p.tributeDone)) {
      eligibleCards = tributeCandidates(st.hands[seat], st.level);
    }
    if (st.phase === "return" && st.tribute?.pairs.some((p) => p.to === seat && !p.returnDone)) {
      eligibleCards = returnCandidates(st.hands[seat], st.level);
    }
    // 进贡/还贡可并行提交：待贡/待还者都算 myTurn（eligibleCards 非空），
    // 出牌阶段 myTurn 即轮到本人
    const myTurn =
      st.phase === "tribute" || st.phase === "return"
        ? eligibleCards.length > 0
        : st.turn === seat;
    return {
      ...base,
      yourSeat: seat,
      yourTeam: teamOf(seat),
      partner: partnerOf(seat),
      hand: sortHand(st.hands[seat], st.level),
      myTurn,
      canPass: st.phase === "playing" && myTurn && st.lastPlay !== null,
      /** 最小跟牌建议（null=建议过/非本人回合）；领出为最小单张或整手成型 */
      hint,
      /** 进贡/还贡阶段本人可选牌（非该阶段为空） */
      eligibleCards,
    };
  }

  save(): unknown {
    return { st: this.st, names: this.names };
  }

  load(data: any) {
    this.st = data.st;
    this.names = Array.from({ length: 4 }, (_, i) => data.names?.[i] ?? this.names[i] ?? null);
    const st = this.st;
    // 缺省字段兜底 + 过长截止时间钳回当前窗口（同卡五星旧存档处理）
    st.history = st.history ?? [];
    st.aFails = st.aFails ?? [0, 0];
    st.trick = st.trick ?? [];
    const now = Date.now();
    const cap = st.phase === "over" ? GD_CONFIG.overTimeoutMs : GD_CONFIG.turnTimeoutMs;
    if (st.turnDeadline > now + cap) st.turnDeadline = now + cap;
  }

  finished(): boolean {
    return this.st.phase === "matchOver";
  }
}

export const guandanFactory: GameFactory = {
  key: "guandan",
  name: "掼蛋",
  minPlayers: 4,
  maxPlayers: 4,
  create(init: EngineInit) {
    return new GuandanEngine(init);
  },
};

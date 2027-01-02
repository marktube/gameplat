// 卡五星引擎（原版规则）：
// - 四人房间、三人上场、赢者轮空（RoomDO 决定每局 active 座位；只有三人时全员上场）
// - 筒/条/中发白共 84 张，起手 13 张，庄家多摸 1 张
// - 可碰可杠（明杠/暗杠/补杠），不能吃
// - 胡牌 = 4 面子 + 将（任意一对）或七对；卡五星 = 胡 5 卡在 4-5-6 中间 ×2
// - 点炮资格：平胡未明牌不能点炮胡（自己/点炮者明牌、倍率≥2、抢杠、杠上炮除外）；自摸平胡可以
// - 明牌（亮倒）：出牌回合宣告并打出一张（打出后须听牌），公开手牌+听口，
//   之后只能打刚摸的牌、不能碰杠；赢家明牌 ×2，明牌者赔付 ×2，流局赔每家底分
// - 计分：自摸两家各付，点炮/抢杠放铳者付双；杠即时计分
// - 番型连乘，见 KW_CONFIG.fans
// - 口口爽等地方加番规则未实现，可在 KW_CONFIG 扩展
import { buildWall, shuffle, tileLabel, type Tile } from "./tiles.ts";
import { canHu, huFans, tingTiles, countTile } from "./hu.ts";
import type { EngineAction, EngineInit, GameEngine, GameFactory, ActionResult } from "../types.ts";

export const KW_CONFIG = {
  handTiles: 13,
  /** 杠后从牌墙头部摸牌（保留尾部做普通摸牌） */
  gangDrawFromHead: true,
  /** 碰/杠/胡 响应窗口（毫秒），超时视为过 */
  claimTimeoutMs: 20000,
  /** 轮到出牌的思考窗口（毫秒），超时自动打出 */
  discardTimeoutMs: 20000,
  scoring: {
    base: 1,
    /** 自摸：其余两家各付 unit × zimoMul */
    zimoMul: 1,
    /** 点炮/抢杠：放铳者付 unit × dianpaoMul */
    dianpaoMul: 2,
    gang: { ming: 1, an: 2, bu: 1 },
  },
  /** 番型倍率（连乘） */
  fans: { 平胡: 1, 碰碰胡: 2, 七对: 4, 龙七对: 8, 卡五星: 2, 清一色: 2, 大三元: 4, 杠上开花: 2, 抢杠胡: 2, 杠上炮: 2, 明牌: 2 } as Record<string, number>,
};

type Meld = {
  seat: number;
  type: "peng" | "gang";
  kind: "ming" | "an" | "bu" | null;
  from: number | null;
  tiles: Tile[];
};

type Pending = {
  tile: Tile;
  from: number;
  kind: "discard" | "bugang";
  /** 出牌者刚杠后摸牌打出（杠上炮：平胡也可胡，番 ×2） */
  gangPao?: boolean;
  awaiting: number[];
  claimed: Record<number, "hu" | "peng" | "gang" | null>;
  deadline: number;
};

type WinInfo = {
  seat: number;
  by: "zimo" | "dianpao" | "qianggang";
  from: number | null;
  tile: Tile;
  fans: string[];
  unit: number;
  delta: number[];
};

interface KWState {
  phase: "playing" | "over";
  round: number;
  dealer: number;
  /** 本局上场的房间座位号（3 个）；不在其中且有人坐的座位即本局轮空 */
  active: number[];
  hands: Tile[][];
  melds: Meld[];
  discards: Tile[][];
  wall: Tile[];
  turn: number;
  /** 当前等待出牌的座位是否刚摸过牌（自摸胡的前提） */
  drew: boolean;
  /** 刚摸的牌来自杠后（杠上开花判定） */
  afterGang: boolean;
  /** 本轮出牌截止时间（毫秒 epoch），0 = 无 */
  turnDeadline: number;
  lastDiscard: { seat: number; tile: Tile } | null;
  /** 全局弃牌时序（RL 观测用；上限 128 条，含被碰/杠回收的历史） */
  discardLog: { seat: number; tile: Tile }[];
  /** 每座位是否已明牌（亮倒） */
  liang: boolean[];
  pending: Pending | null;
  points: number[];
  lastWin: WinInfo | null;
  /** 一炮多响时全部赢家；单赢时与 lastWin 同一人 */
  lastWins: WinInfo[];
  /** 下一局轮空座位：单赢=赢家，多响=本局三人继续（轮空者不变），流局=-1 */
  nextSittingOut: number;
  log: string[];
}

function sortHand(hand: Tile[]): Tile[] {
  const w: Record<string, number> = { d: 0, b: 1, z: 2 };
  const key = (t: Tile) => w[t[0]] * 100 + parseInt(t.slice(1), 10);
  return [...hand].sort((a, b) => key(a) - key(b));
}

class KawuxingEngine implements GameEngine {
  readonly game = "kawuxing";
  st: KWState;
  names: (string | null)[];

  constructor(init: EngineInit) {
    const seatCount = Math.max(3, init.names.length);
    this.names = Array.from({ length: seatCount }, (_, i) => init.names[i] ?? null);
    const wanted = (init.active ?? this.names.map((_, i) => i)).filter(
      (s, i, a) => Number.isInteger(s) && s >= 0 && s < seatCount && a.indexOf(s) === i
    );
    const active = (wanted.length === 3 ? wanted : this.names.map((_, i) => i).slice(0, 3)).sort(
      (a, b) => a - b
    );
    const dealer =
      init.dealer !== undefined && active.includes(init.dealer)
        ? init.dealer
        : active[((init.round % active.length) + active.length) % active.length];
    this.st = {
      phase: "over",
      round: init.round,
      dealer,
      active,
      hands: Array.from({ length: seatCount }, () => []),
      melds: [],
      discards: Array.from({ length: seatCount }, () => []),
      wall: [],
      turn: -1,
      drew: false,
      afterGang: false,
      turnDeadline: 0,
      lastDiscard: null,
      discardLog: [],
      liang: Array.from({ length: seatCount }, () => false),
      pending: null,
      points: Array.from({ length: seatCount }, (_, i) => init.points[i] ?? 0),
      lastWin: null,
      lastWins: [],
      nextSittingOut: -1,
      log: [],
    };
    this.deal();
  }

  /** 本局轮空的座位（有人坐但未上场）；无人轮空时为 -1 */
  sittingOut(): number {
    return this.names.findIndex((n, i) => n !== null && !this.st.active.includes(i));
  }

  nextActive(from: number): number {
    const a = this.st.active;
    const i = a.indexOf(from);
    if (i >= 0) return a[(i + 1) % a.length];
    return a.find((s) => s > from) ?? a[0];
  }

  // ---------- 牌局流程 ----------

  deal() {
    const st = this.st;
    const wall = shuffle(buildWall());
    const hands: Tile[][] = this.names.map(() => []);
    for (let r = 0; r < KW_CONFIG.handTiles; r++) {
      for (const s of st.active) hands[s].push(wall.pop() as Tile);
    }
    st.phase = "playing";
    st.hands = hands;
    st.wall = wall;
    st.melds = [];
    st.discards = this.names.map(() => []);
    st.discardLog = [];
    st.lastDiscard = null;
    st.liang = this.names.map(() => false);
    st.pending = null;
    st.afterGang = false;
    st.lastWin = null;
    st.lastWins = [];
    st.nextSittingOut = -1;
    st.turn = st.dealer;
    this.draw(st.dealer, false); // 庄家第 14 张
    const sitter = this.sittingOut();
    this.logEvent(
      `第 ${st.round + 1} 局开始，庄家：${this.nameOf(st.dealer)}` +
        (sitter >= 0 ? `，${this.nameOf(sitter)} 本局轮空` : "")
    );
  }

  draw(seat: number, afterGang: boolean): boolean {
    const st = this.st;
    const tile = afterGang && KW_CONFIG.gangDrawFromHead ? st.wall.shift() : st.wall.pop();
    if (!tile) {
      this.liuju();
      return false;
    }
    st.hands[seat].push(tile);
    st.turn = seat;
    st.drew = true;
    st.afterGang = afterGang;
    st.turnDeadline = Date.now() + KW_CONFIG.discardTimeoutMs;
    return true;
  }

  liuju() {
    const st = this.st;
    st.phase = "over";
    st.pending = null;
    st.turn = -1;
    st.turnDeadline = 0;
    // 流局：明牌者赔每家底分
    for (const s of st.active) {
      if (!st.liang[s]) continue;
      for (const o of st.active) {
        if (o === s) continue;
        st.points[s] -= KW_CONFIG.scoring.base;
        st.points[o] += KW_CONFIG.scoring.base;
      }
      this.logEvent(`流局明牌赔付：${this.nameOf(s)} 赔每家 ${KW_CONFIG.scoring.base} 分`);
    }
    this.logEvent("荒庄（牌墙已尽），流局");
  }

  meldsOf(seat: number): Meld[] {
    return this.st.melds.filter((m) => m.seat === seat);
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

  // ---------- 动作入口 ----------

  action(seat: number, act: EngineAction): ActionResult {
    const st = this.st;
    if (seat < 0 || seat >= this.names.length) return { ok: false, error: "无效座位" };
    if (!st.active.includes(seat)) return { ok: false, error: "本局轮空，下一局上场" };
    if (st.phase !== "playing") return { ok: false, error: "当前不在牌局中" };
    if (act.type === "claim") {
      const ch = act.choice ?? null;
      if (ch !== null && ch !== "hu" && ch !== "peng" && ch !== "gang") {
        return { ok: false, error: "无效响应" };
      }
      return this.onClaim(seat, ch);
    }
    if (st.pending) return { ok: false, error: "等待碰/杠/和响应中" };

    if (act.type === "discard" || act.type === "liang") {
      if (seat !== st.turn) return { ok: false, error: "还没轮到你" };
      const t = act.tile as Tile;
      // 明牌后打刚摸的牌：同值牌可能多张，按最后一张（刚摸）定位
      const i = act.type === "discard" && st.liang[seat]
        ? st.hands[seat].lastIndexOf(t)
        : st.hands[seat].indexOf(t);
      if (i < 0) return { ok: false, error: "你没有这张牌" };
      if (act.type === "liang") {
        if (st.liang[seat]) return { ok: false, error: "已经明牌了" };
        const rest = [...st.hands[seat]];
        rest.splice(i, 1);
        if (tingTiles(rest, this.meldsOf(seat).length).length === 0) {
          return { ok: false, error: "打出这张后没有听牌，不能明牌" };
        }
        st.liang[seat] = true;
        this.logEvent(`🔆 ${this.nameOf(seat)} 明牌（亮倒）！`);
      } else if (st.liang[seat]) {
        // 明牌后只能打刚摸的牌（手牌最后一张）
        if (!st.drew || i !== st.hands[seat].length - 1) {
          return { ok: false, error: "明牌后只能打刚摸的牌" };
        }
      }
      const gangPao = st.afterGang;
      st.hands[seat].splice(i, 1);
      st.discards[seat].push(t);
      st.discardLog.push({ seat, tile: t });
      if (st.discardLog.length > 128) st.discardLog.splice(0, st.discardLog.length - 128);
      st.lastDiscard = { seat, tile: t };
      st.drew = false;
      st.afterGang = false;
      this.logEvent(`${this.nameOf(seat)} 打出 ${tileLabel(t)}`);
      return this.afterDiscard(seat, t, gangPao);
    }

    if (act.type === "hu") {
      if (seat !== st.turn) return { ok: false, error: "还没轮到你" };
      if (!st.drew) return { ok: false, error: "摸牌后才能和" };
      if (!canHu(st.hands[seat], this.meldsOf(seat).length)) return { ok: false, error: "还没有和" };
      const hand = st.hands[seat];
      return this.win(seat, "zimo", null, hand[hand.length - 1]);
    }

    if (act.type === "angang") {
      if (seat !== st.turn) return { ok: false, error: "还没轮到你" };
      if (st.liang[seat]) return { ok: false, error: "明牌后不能杠" };
      const t = act.tile as Tile;
      if (countTile(st.hands[seat], t) < 4) return { ok: false, error: "暗杠需要手里有 4 张同牌" };
      return this.doAngang(seat, t);
    }

    if (act.type === "bugang") {
      if (seat !== st.turn) return { ok: false, error: "还没轮到你" };
      if (st.liang[seat]) return { ok: false, error: "明牌后不能杠" };
      const t = act.tile as Tile;
      const meld = st.melds.find((m) => m.seat === seat && m.type === "peng" && m.tiles[0] === t);
      if (!meld) return { ok: false, error: "没有对应的碰牌可补杠" };
      if (countTile(st.hands[seat], t) < 1) return { ok: false, error: "手里没有这张牌" };
      return this.doBugang(seat, t, meld);
    }

    return { ok: false, error: `未知动作 ${act.type}` };
  }

  // ---------- 出牌与响应 ----------

  afterDiscard(from: number, tile: Tile, gangPao = false): ActionResult {
    const st = this.st;
    const awaiting: number[] = [];
    // claimed 只在玩家真正响应后才有键（键存在 = 已响应，值为 null = 选了过）
    const claimed: Record<number, "hu" | "peng" | "gang" | null> = {};
    for (const s of st.active) {
      if (s === from) continue;
      const opts = this.claimOptions(s, tile, "discard", from, gangPao);
      if (opts.length > 0) {
        awaiting.push(s);
      }
    }
    if (awaiting.length === 0) {
      this.advance(from);
      return { ok: true };
    }
    st.turnDeadline = 0;
    st.pending = {
      tile,
      from,
      kind: "discard",
      gangPao,
      awaiting,
      claimed,
      deadline: Date.now() + KW_CONFIG.claimTimeoutMs,
    };
    // 日志不具名：点名会泄露谁对该牌能碰/杠/胡
    this.logEvent(`等待响应 ${tileLabel(tile)}`);
    return { ok: true };
  }

  /**
   * 点炮/抢杠胡资格（claimOptions、AI、onClaim 共用）：
   * 牌型成立且（抢杠 / 杠上炮 / 自己或点炮者已明牌 / 总倍率 ≥2）才可胡；
   * 平胡未明牌不能点炮胡。
   */
  canClaimHu(
    seat: number,
    tile: Tile,
    kind: "discard" | "bugang",
    from: number,
    gangPao = false
  ): boolean {
    const st = this.st;
    const melds = this.meldsOf(seat);
    const hand = [...st.hands[seat], tile];
    if (!canHu(hand, melds.length)) return false;
    if (kind === "bugang" || gangPao) return true;
    if (st.liang[seat] || st.liang[from]) return true;
    const fans = huFans(hand, melds.length, melds.flatMap((m) => m.tiles), {
      gangKai: false,
      qianggang: false,
      winTile: tile,
    });
    let mul = 1;
    for (const f of fans) mul *= KW_CONFIG.fans[f] ?? 1;
    return mul >= 2;
  }

  /** seat 对 tile 的可用响应（碰/杠/胡）；明牌后不能碰杠 */
  claimOptions(
    seat: number,
    tile: Tile,
    kind: "discard" | "bugang",
    from = -1,
    gangPao = false
  ): string[] {
    const st = this.st;
    if (kind === "bugang") {
      return this.canClaimHu(seat, tile, kind, from) ? ["hu"] : [];
    }
    const opts: string[] = [];
    if (this.canClaimHu(seat, tile, kind, from, gangPao)) opts.push("hu");
    if (!st.liang[seat]) {
      const cnt = countTile(st.hands[seat], tile);
      if (cnt >= 3) {
        opts.push("gang");
        opts.push("peng"); // 3 张时可选杠或碰
      } else if (cnt >= 2) {
        opts.push("peng");
      }
    }
    return opts;
  }

  onClaim(seat: number, choice: "hu" | "peng" | "gang" | null): ActionResult {
    const st = this.st;
    if (!st.pending) return { ok: false, error: "当前没有可响应的牌" };
    const p = st.pending;
    if (!p.awaiting.includes(seat)) return { ok: false, error: "你不在响应列表中" };
    if (seat in p.claimed) return { ok: false, error: "已经响应过了" };
    // 校验响应合法性：防伪造消息假胡/假杠改分
    if (choice !== null && !this.claimOptions(seat, p.tile, p.kind, p.from, !!p.gangPao).includes(choice)) {
      return { ok: false, error: "你不能这样响应这张牌" };
    }
    p.claimed[seat] = choice;
    const allResponded = p.awaiting.every((s) => s in p.claimed);
    if (!allResponded) return { ok: true };
    return this.resolvePending();
  }

  resolvePending(): ActionResult {
    const st = this.st;
    const p = st.pending as Pending;
    st.pending = null;
    // 胡 > 杠 > 碰；一炮多响：能胡的都胡（抢杠同理）
    const huSeats = p.awaiting.filter((s) => p.claimed[s] === "hu");
    if (huSeats.length > 0) {
      return this.winMulti(huSeats, p.kind === "bugang" ? "qianggang" : "dianpao", p.from, p.tile, !!p.gangPao);
    }
    if (p.kind === "bugang") {
      this.completeBugang(p.from, p.tile);
      return { ok: true };
    }
    const gangSeat = p.awaiting.find((s) => p.claimed[s] === "gang");
    if (gangSeat !== undefined) {
      this.doMingGang(gangSeat, p.tile, p.from);
      return { ok: true };
    }
    const pengSeat = p.awaiting.find((s) => p.claimed[s] === "peng");
    if (pengSeat !== undefined) {
      this.doPeng(pengSeat, p.tile, p.from);
      return { ok: true };
    }
    this.advance(p.from);
    return { ok: true };
  }

  advance(from: number) {
    this.draw(this.nextActive(from), false);
  }

  // ---------- 碰 / 杠 ----------

  /** 被碰/明杠 claim 的弃牌从牌河移除：同一张牌不能既在牌组又在牌河（牌数不变量） */
  takeDiscard(from: number, tile: Tile) {
    const pile = this.st.discards[from];
    const i = pile ? pile.lastIndexOf(tile) : -1;
    if (i >= 0) pile.splice(i, 1);
  }

  doPeng(seat: number, tile: Tile, from: number) {
    const st = this.st;
    if (countTile(st.hands[seat], tile) < 2) return; // 纵深：数量不足不扣牌
    this.takeDiscard(from, tile);
    for (let i = 0; i < 2; i++) st.hands[seat].splice(st.hands[seat].indexOf(tile), 1);
    st.melds.push({ seat, type: "peng", kind: null, from, tiles: [tile, tile, tile] });
    st.turn = seat;
    st.drew = false;
    st.afterGang = false;
    st.turnDeadline = Date.now() + KW_CONFIG.discardTimeoutMs;
    this.logEvent(`${this.nameOf(seat)} 碰 ${tileLabel(tile)}`);
  }

  doMingGang(seat: number, tile: Tile, from: number) {
    const st = this.st;
    if (countTile(st.hands[seat], tile) < 3) return; // 纵深：数量不足不扣牌
    this.takeDiscard(from, tile);
    for (let i = 0; i < 3; i++) st.hands[seat].splice(st.hands[seat].indexOf(tile), 1);
    st.melds.push({ seat, type: "gang", kind: "ming", from, tiles: [tile, tile, tile, tile] });
    this.payGang(seat, KW_CONFIG.scoring.gang.ming, "明杠");
    this.gangDraw(seat);
  }

  doAngang(seat: number, tile: Tile): ActionResult {
    const st = this.st;
    for (let i = 0; i < 4; i++) st.hands[seat].splice(st.hands[seat].indexOf(tile), 1);
    st.melds.push({ seat, type: "gang", kind: "an", from: null, tiles: [tile, tile, tile, tile] });
    this.payGang(seat, KW_CONFIG.scoring.gang.an, "暗杠");
    this.gangDraw(seat);
    return { ok: true };
  }

  doBugang(seat: number, tile: Tile, meld: Meld): ActionResult {
    const st = this.st;
    st.hands[seat].splice(st.hands[seat].indexOf(tile), 1);
    // 牌组先保持「碰」：抢杠胡成立时结算画面不应显示已完成补杠，
    // 无人抢杠时在 completeBugang 里再升级为补杠
    void meld;
    // 抢杠胡检查
    const awaiting: number[] = [];
    // 同上：不预填，键存在 = 已响应
    const claimed: Record<number, "hu" | "peng" | "gang" | null> = {};
    for (const s of st.active) {
      if (s === seat) continue;
      if (this.canClaimHu(s, tile, "bugang", seat)) {
        awaiting.push(s);
      }
    }
    if (awaiting.length === 0) {
      this.completeBugang(seat, tile);
      return { ok: true };
    }
    st.pending = {
      tile,
      from: seat,
      kind: "bugang",
      awaiting,
      claimed,
      deadline: Date.now() + KW_CONFIG.claimTimeoutMs,
    };
    this.logEvent(`${this.nameOf(seat)} 补杠 ${tileLabel(tile)}，等待抢杠`);
    return { ok: true };
  }

  completeBugang(seat: number, tile: Tile) {
    const meld = this.st.melds.find(
      (m) => m.seat === seat && m.type === "peng" && m.tiles[0] === tile
    );
    if (meld) {
      meld.type = "gang";
      meld.kind = "bu";
      meld.tiles.push(tile);
    }
    this.payGang(seat, KW_CONFIG.scoring.gang.bu, "补杠");
    this.gangDraw(seat);
  }

  gangDraw(seat: number) {
    if (!this.draw(seat, true)) return;
    this.logEvent(`${this.nameOf(seat)} 杠后摸牌`);
  }

  payGang(receiver: number, per: number, label: string) {
    const st = this.st;
    let total = 0;
    for (const s of st.active) {
      if (s === receiver) continue;
      st.points[s] -= per;
      st.points[receiver] += per;
      total += per;
    }
    this.logEvent(`${label}：${this.nameOf(receiver)} +${total}`);
  }

  // ---------- 胡牌与计分 ----------

  win(seat: number, by: "zimo" | "dianpao" | "qianggang", from: number | null, tile: Tile): ActionResult {
    return this.winMulti([seat], by, from, tile);
  }

  /** 一炮多响：多位赢家各按自己的番数结算，放炮者逐家赔付 */
  winMulti(seats: number[], by: "zimo" | "dianpao" | "qianggang", from: number | null, tile: Tile, gangPao = false): ActionResult {
    const st = this.st;
    const wins: WinInfo[] = [];
    for (const seat of seats) {
      const hand = by === "zimo" ? st.hands[seat] : [...st.hands[seat], tile];
      const melds = this.meldsOf(seat);
      const fans = huFans(hand, melds.length, melds.flatMap((m) => m.tiles), {
        gangKai: by === "zimo" && st.afterGang,
        qianggang: by === "qianggang",
        gangPao: by === "dianpao" && gangPao,
        winTile: tile,
        liang: !!st.liang[seat],
      });
      let unit = KW_CONFIG.scoring.base;
      for (const f of fans) unit *= KW_CONFIG.fans[f] ?? 1;
      const delta = this.names.map(() => 0);
      if (by === "zimo") {
        for (const s of st.active) {
          if (s === seat) continue;
          // 明牌者被自摸时其赔付 ×2
          const amt = unit * KW_CONFIG.scoring.zimoMul * (st.liang[s] ? 2 : 1);
          delta[s] -= amt;
          delta[seat] += amt;
        }
      } else {
        const payer = from as number;
        // 明牌者点炮时其赔付 ×2（赢家明牌已计入 unit 的明牌番）
        const amt = unit * KW_CONFIG.scoring.dianpaoMul * (st.liang[payer] ? 2 : 1);
        delta[payer] -= amt;
        delta[seat] += amt;
      }
      for (let s = 0; s < this.names.length; s++) st.points[s] += delta[s];
      wins.push({ seat, by, from, tile, fans, unit, delta });
      const byText = by === "zimo" ? "自摸" : by === "qianggang" ? "抢杠和" : "点炮和";
      this.logEvent(`🎉 ${this.nameOf(seat)} ${byText} ${tileLabel(tile)}（${fans.join("、").replace(/胡/g, "和")}）`);
    }
    st.lastWins = wins;
    st.lastWin = wins[0] ?? null;
    // 多响时赢家不止一位：本局三人继续下一局，轮空者不变（Chao 2026-12-30 定）
    st.nextSittingOut = seats.length > 1 ? this.sittingOut() : (seats[0] ?? -1);
    st.phase = "over";
    st.turn = -1;
    st.pending = null;
    st.turnDeadline = 0;
    return { ok: true };
  }

  onTimeout(): boolean {
    const st = this.st;
    const now = Date.now();
    if (st.pending) {
      // 闹钟可能提前/重放触发：未到期限不处理，RoomDO 会按期限重设闹钟
      if (now < st.pending.deadline) return false;
      // 响应超时：未响应者视为过
      this.resolvePending();
      return true;
    }
    if (st.phase === "playing" && st.turn >= 0 && st.turnDeadline > 0 && now >= st.turnDeadline) {
      // 出牌超时：自动打出（优先刚摸的那张 = 手牌最后一张）
      const seat = st.turn;
      const hand = st.hands[seat];
      const t = hand[hand.length - 1];
      if (!t) return false;
      const gangPao = st.afterGang;
      hand.splice(hand.length - 1, 1);
      st.discards[seat].push(t);
      st.discardLog.push({ seat, tile: t });
      if (st.discardLog.length > 128) st.discardLog.splice(0, st.discardLog.length - 128);
      st.lastDiscard = { seat, tile: t };
      st.drew = false;
      st.afterGang = false;
      st.turnDeadline = 0;
      this.logEvent(`${this.nameOf(seat)} 超时，自动打出 ${tileLabel(t)}`);
      this.afterDiscard(seat, t, gangPao);
      return true;
    }
    return false;
  }

  // ---------- 视图 / 持久化 ----------

  /** 暗杠对他人只露牌背（tiles 用 "back" 占位），本人看全牌面；结算阶段翻开 */
  maskMeld(m: Meld, viewer: number | null): Meld {
    if (m.kind === "an" && m.seat !== viewer && this.st.phase === "playing") {
      return { ...m, tiles: m.tiles.map(() => "back" as Tile) };
    }
    return m;
  }

  view(seat: number | null): any {
    const st = this.st;
    const serverNow = Date.now();
    const base: any = {
      game: this.game,
      // 前端用它校准本机时钟偏差，倒计时不直接拿服务端 epoch 减本机时间
      serverNow,
      phase: st.phase,
      round: st.round,
      dealer: st.dealer,
      active: [...st.active],
      sittingOut: this.sittingOut(),
      turn: st.turn,
      players: this.names.map((n, i) => ({
        seat: i,
        name: n,
        points: st.points[i],
        active: st.active.includes(i),
        sittingOut: n !== null && !st.active.includes(i),
        handCount: st.hands[i]?.length ?? 0,
        melds: this.meldsOf(i).map((m) => this.maskMeld(m, seat)),
        liang: !!st.liang?.[i],
        // 明牌后整手暗牌 + 听口公开；牌局结束（结算）所有上场玩家亮牌
        ...(st.liang?.[i] || (st.phase === "over" && st.active.includes(i) && (st.hands[i]?.length ?? 0) > 0)
          ? {
              revealedHand: sortHand(st.hands[i] ?? []),
              revealedTing: st.phase === "playing"
                ? tingTiles(st.hands[i] ?? [], this.meldsOf(i).length)
                : [],
              finalReveal: st.phase === "over",
            }
          : {}),
      })),
      wallRemaining: st.wall.length,
      discardLog: st.discardLog.slice(-64),
      lastDiscard: st.lastDiscard,
      lastWin: st.lastWin,
      lastWins: st.lastWins ?? (st.lastWin ? [st.lastWin] : []),
      pendingDeadline: st.pending ? st.pending.deadline : null,
      turnDeadline:
        st.phase === "playing" && !st.pending && st.turn >= 0 && st.turnDeadline > 0
          ? st.turnDeadline
          : null,
      log: st.log.slice(-40),
    };
    if (seat === null) return base;

    const myMelds = this.meldsOf(seat);
    const hand = st.hands[seat] ?? [];
    // 刚摸的牌从排序手牌中分离（前端在最右侧带间隔展示）
    let rest = hand;
    let drawnTile: Tile | null = null;
    if (st.drew && st.turn === seat && hand.length > 0) {
      drawnTile = hand[hand.length - 1];
      rest = hand.slice(0, -1);
    }
    let myOptions: string[] = [];
    if (st.pending && st.pending.awaiting.includes(seat) && !(seat in st.pending.claimed)) {
      myOptions = this.claimOptions(seat, st.pending.tile, st.pending.kind, st.pending.from, !!st.pending.gangPao);
    }
    const selfOptions =
      st.phase === "playing" && st.turn === seat && !st.pending
        ? {
            canHu: st.drew && canHu(hand, myMelds.length),
            liang: !!st.liang[seat],
            // 可明牌打出的牌：打出后听牌（已明牌则为空）
            canLiangTiles: st.liang[seat]
              ? []
              : [...new Set(hand)].filter((t) => {
                  const rest = [...hand];
                  rest.splice(rest.indexOf(t), 1);
                  return tingTiles(rest, myMelds.length).length > 0;
                }),
            angang: st.liang[seat]
              ? []
              : [...new Set(hand)].filter((t) => countTile(hand, t) >= 4),
            bugang: st.liang[seat]
              ? []
              : [...new Set(hand)].filter(
                  (t) =>
                    countTile(hand, t) >= 1 &&
                    myMelds.some((m) => m.type === "peng" && m.tiles[0] === t)
                ),
          }
        : null;
    const ting = st.phase === "playing" ? tingTiles(hand, myMelds.length) : [];

    return {
      ...base,
      yourSeat: seat,
      hand: sortHand(rest),
      drawnTile,
      handCounts: st.hands.map((h) => h.length),
      meldsAll: st.melds.map((m) => this.maskMeld(m, seat)),
      discards: st.discards,
      pending: st.pending
        ? {
            tile: st.pending.tile,
            from: st.pending.from,
            kind: st.pending.kind,
            myOptions,
            deadlineMs: st.pending.deadline,
            waitSec: Math.min(20, Math.max(0, Math.ceil((st.pending.deadline - serverNow) / 1000))),
          }
        : null,
      selfOptions,
      ting,
      afterGang: st.afterGang,
    };
  }

  save(): unknown {
    return { st: this.st, names: this.names };
  }

  load(data: any) {
    this.st = data.st;
    this.names = data.names ?? this.names;
    // 旧存档迁移：三人时代的数组补到当前座位数，active 缺省为前三座
    const n = Math.max(3, this.names.length);
    this.names = Array.from({ length: n }, (_, i) => this.names[i] ?? null);
    const pad = (arr: any[], fill: () => any) =>
      Array.from({ length: n }, (_, i) => arr?.[i] ?? fill());
    this.st.hands = pad(this.st.hands, () => []);
    this.st.discards = pad(this.st.discards, () => []);
    this.st.points = pad(this.st.points, () => 0);
    this.st.liang = pad(this.st.liang, () => false).map(Boolean);
    if (!Array.isArray(this.st.active) || this.st.active.length !== 3) {
      this.st.active = [0, 1, 2];
    }
    if (!this.st.active.includes(this.st.dealer)) this.st.dealer = this.st.active[0];
    // 旧存档/异常时钟留下的过长截止时间钳到当前 20 秒窗口，避免恢复后倒计时从 59s 起
    const now = Date.now();
    if (this.st.turnDeadline > now + KW_CONFIG.discardTimeoutMs) {
      this.st.turnDeadline = now + KW_CONFIG.discardTimeoutMs;
    }
    if (this.st.pending && this.st.pending.deadline > now + KW_CONFIG.claimTimeoutMs) {
      this.st.pending.deadline = now + KW_CONFIG.claimTimeoutMs;
    }
  }

  finished(): boolean {
    return this.st.phase === "over";
  }
}

export const kawuxingFactory: GameFactory = {
  key: "kawuxing",
  name: "卡五星",
  minPlayers: 3,
  maxPlayers: 4,
  create(init: EngineInit) {
    return new KawuxingEngine(init);
  },
};

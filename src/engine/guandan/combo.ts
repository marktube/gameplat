// 掼蛋牌型判定 / 比较 / 最小跟牌建议（UI、房间、AI 陪玩共用）。
//
// 牌型（官方试行）：单张、对子、三同张、三带二、顺子(5张，王不入顺，A可作1故 A2345/23456 合法)、
// 连对(3对)、钢板(2个三同张)、炸弹(4~10同张)、同花顺、四大天王(2大王+2小王)。
// 大小：四大天王 > 6~10张炸弹(张数多者大) > 同花顺 > 5张炸弹 > 4张炸弹 > 普通牌型；
// 同层级/同型同张数比主点：级牌 > A > K > ... > 2（王对/单王最大）；
// 三带二只比三张部分；顺/连对/钢板比最大张（自然点，A作1时最小）。
//
// 逢人配（红桃级牌）：cards 传原牌，choice 传配点，多张按 cards 中逢人配出现顺序
// 逗号分隔，如 cards=["H7","H7","S9"] choice="9,9"。配点只能是 2..A，不能配王；
// 配同花顺时花色随所配花色（可配任意花色同花顺）。choice 缺省时引擎推断：
// 在所有合法配法中取最强解释（如单张逢人配=级牌单张、5599+配取三张较大的三带二），
// UI 若要打出非最强解释必须显式传 choice。Combo.choice 回填实际采用的配点。
import {
  LEVEL_RANKS,
  isValidCard,
  isWild,
  naturalValue,
  rankFromValue,
  rankOf,
  rankStrength,
  suitOf,
  type Card,
} from "./cards.ts";

export type ComboType =
  | "single" // 单张
  | "pair" // 对子
  | "triple" // 三同张
  | "triplePair" // 三带二
  | "straight" // 顺子
  | "pairStraight" // 连对
  | "plate" // 钢板
  | "bomb" // 炸弹 4~10 张
  | "straightFlush" // 同花顺
  | "jokerBomb"; // 四大天王

export const COMBO_LABELS: Record<ComboType, string> = {
  single: "单张",
  pair: "对子",
  triple: "三同张",
  triplePair: "三带二",
  straight: "顺子",
  pairStraight: "连对",
  plate: "钢板",
  bomb: "炸弹",
  straightFlush: "同花顺",
  jokerBomb: "四大天王",
};

export interface Combo {
  type: ComboType;
  label: string;
  size: number;
  cards: Card[];
  /** 逢人配实际配点（逗号分隔，顺序同 cards 中逢人配）；无逢人配为 null */
  choice: string | null;
  /** 主点：单/对/三/三带二/炸弹为点数（王为 BJ/RJ），顺/连对/钢板为最大张点数 */
  mainRank: string;
  /** 比较值：普通型为牌力（级牌15/小王16/大王17），顺类为最大张自然值（A作1时顺=5） */
  mainStrength: number;
  /** 炸弹层级：0=非炸弹，4炸=1，5炸=2，同花顺=3，6炸=4 ... 10炸=8，四大天王=9 */
  bombTier: number;
}

function bombTierOf(type: ComboType, size: number): number {
  if (type === "jokerBomb") return 9;
  if (type === "straightFlush") return 3;
  if (type !== "bomb") return 0;
  if (size === 4) return 1;
  if (size === 5) return 2;
  return size - 2; // 6->4 ... 10->8
}

interface Eff {
  rank: string;
  suit: string | null; // 逢人配为 null（花色随所配牌型）
}

/** 连续点数检查：ranks 为互不相同的普通点数；A 可作 1 或 14。返回最大张自然值或 null */
function seqTop(ranks: string[]): number | null {
  if (ranks.some((r) => !(LEVEL_RANKS as readonly string[]).includes(r))) return null;
  for (const aceAsOne of [true, false]) {
    const vals = ranks
      .map((r) => (r === "A" && aceAsOne ? 1 : naturalValue(r)))
      .sort((a, b) => a - b);
    let ok = true;
    for (let i = 1; i < vals.length; i++) {
      if (vals[i] !== vals[i - 1] + 1) { ok = false; break; }
    }
    if (ok) return vals[vals.length - 1];
  }
  return null;
}

function evaluate(cards: Card[], level: string, assigned: string[]): Combo | null {
  const size = cards.length;
  let wi = 0;
  const eff: Eff[] = cards.map((c) =>
    isWild(c, level)
      ? { rank: assigned[wi++], suit: null }
      : { rank: rankOf(c) as string, suit: suitOf(c) }
  );
  const counts = new Map<string, number>();
  for (const e of eff) counts.set(e.rank, (counts.get(e.rank) ?? 0) + 1);
  const distinct = [...counts.keys()];
  const choice = assigned.length ? assigned.join(",") : null;
  const make = (type: ComboType, mainRank: string, mainStrength: number): Combo => ({
    type,
    label: type === "bomb" ? `${size}张炸弹` : COMBO_LABELS[type],
    size,
    cards: [...cards],
    choice,
    mainRank,
    mainStrength,
    bombTier: bombTierOf(type, size),
  });

  if (size === 1) {
    const r = eff[0].rank;
    return make("single", r, rankStrength(r, level));
  }
  if (size === 2) {
    if (distinct.length !== 1) return null;
    const r = distinct[0];
    return make("pair", r, rankStrength(r, level));
  }
  if (size === 3) {
    if (distinct.length !== 1 || distinct[0] === "BJ" || distinct[0] === "RJ") return null;
    const r = distinct[0];
    return make("triple", r, rankStrength(r, level));
  }
  if (size === 4 && counts.get("RJ") === 2 && counts.get("BJ") === 2) {
    return make("jokerBomb", "RJ", rankStrength("RJ", level));
  }
  if (size >= 4 && distinct.length === 1) {
    const r = distinct[0];
    if (r === "BJ" || r === "RJ") return null; // 王不能组普通炸弹（只有四大天王）
    return make("bomb", r, rankStrength(r, level));
  }
  if (size === 5) {
    // 三带二：3+2，对子可为王对，三张部分不能是王
    const triple = distinct.find((r) => counts.get(r) === 3);
    const pair = distinct.find((r) => counts.get(r) === 2);
    if (distinct.length === 2 && triple && pair && triple !== "BJ" && triple !== "RJ") {
      return make("triplePair", triple, rankStrength(triple, level));
    }
    // 顺子 / 同花顺：5 个相邻点数；非逢人配花色全同即同花顺（逢人配花色随配）
    if (distinct.length === 5) {
      const top = seqTop(distinct);
      if (top !== null) {
        const suits = new Set(eff.map((e) => e.suit).filter((s) => s !== null));
        const type: ComboType = suits.size <= 1 ? "straightFlush" : "straight";
        return make(type, rankFromValue(top), top);
      }
    }
    return null;
  }
  if (size === 6) {
    // 连对：3 个相邻点数各 2 张
    if (distinct.length === 3 && distinct.every((r) => counts.get(r) === 2)) {
      const top = seqTop(distinct);
      if (top !== null) return make("pairStraight", rankFromValue(top), top);
    }
    // 钢板：2 个相邻点数各 3 张
    if (distinct.length === 2 && distinct.every((r) => counts.get(r) === 3)) {
      const top = seqTop(distinct);
      if (top !== null) return make("plate", rankFromValue(top), top);
    }
    return null;
  }
  return null;
}

/**
 * 牌型判定。非法牌型/非法编码/同编码超过 2 张/choice 与逢人配张数不符时返回 null。
 * choice 缺省且含逢人配时取最强解释（见文件头）。
 */
export function classify(
  cards: Card[],
  level: string,
  choice?: string | null
): Combo | null {
  if (!Array.isArray(cards) || cards.length < 1 || cards.length > 10) return null;
  if (!(LEVEL_RANKS as readonly string[]).includes(level)) return null;
  const codeCount = new Map<string, number>();
  for (const c of cards) {
    if (!isValidCard(c)) return null;
    const n = (codeCount.get(c) ?? 0) + 1;
    if (n > 2) return null; // 两副牌每种编码只有 2 张
    codeCount.set(c, n);
  }
  const wildCount = cards.filter((c) => isWild(c, level)).length;
  if (choice !== undefined && choice !== null && typeof choice !== "string") return null;
  if (choice !== undefined && choice !== null && choice !== "") {
    const parts = choice.split(",").map((s) => s.trim());
    if (parts.length !== wildCount) return null;
    if (parts.some((p) => !(LEVEL_RANKS as readonly string[]).includes(p))) return null;
    return evaluate(cards, level, parts);
  }
  if (wildCount === 0) return evaluate(cards, level, []);
  // 推断配点：枚举全部配法（至多 2 张逢人配，13^2=169）取最强解释
  let best: Combo | null = null;
  const assigned: string[] = new Array(wildCount);
  const search = (i: number) => {
    if (i === wildCount) {
      const combo = evaluate(cards, level, [...assigned]);
      if (!combo) return;
      if (
        !best ||
        combo.bombTier > best.bombTier ||
        (combo.bombTier === best.bombTier && combo.mainStrength > best.mainStrength)
      ) {
        best = combo;
      }
      return;
    }
    for (const r of LEVEL_RANKS) {
      assigned[i] = r;
      search(i + 1);
    }
  };
  search(0);
  return best;
}

/** combo 能否压过 last（last=null 为领出，任意合法牌型可出） */
export function canBeat(combo: Combo, last: Combo | null): boolean {
  if (!last) return true;
  if (combo.bombTier > 0 || last.bombTier > 0) {
    if (combo.bombTier !== last.bombTier) return combo.bombTier > last.bombTier;
    return combo.mainStrength > last.mainStrength;
  }
  return (
    combo.type === last.type &&
    combo.size === last.size &&
    combo.mainStrength > last.mainStrength
  );
}

export interface PlaySuggestion {
  cards: Card[];
  choice: string | null;
  combo: Combo;
}

/** 按需求从手牌挑牌：先挑自然牌（指定花色时只挑该花色），不足用逢人配补（配点=需求点数） */
function pick(
  hand: Card[],
  level: string,
  reqs: { rank: string; count: number; suit?: string; notSuit?: string }[]
): PlaySuggestion | null {
  const pool = [...hand];
  const cards: Card[] = [];
  const assigned = new Map<number, string>(); // cards 下标 -> 配点
  const take = (idx: number, assignRank?: string) => {
    const [c] = pool.splice(idx, 1);
    if (assignRank !== undefined) assigned.set(cards.length, assignRank);
    cards.push(c);
  };
  for (const req of reqs) {
    let need = req.count;
    // 自然牌：点数相同且非逢人配（王按编码匹配）
    for (let i = 0; i < pool.length && need > 0; ) {
      const c = pool[i];
      const match =
        !isWild(c, level) &&
        rankOf(c) === req.rank &&
        (req.suit === undefined || suitOf(c) === req.suit) &&
        (req.notSuit === undefined || suitOf(c) !== req.notSuit);
      if (match) {
        take(i);
        need--;
      } else i++;
    }
    // 逢人配补足（不能配王）
    while (need > 0) {
      if (req.rank === "BJ" || req.rank === "RJ") return null;
      const i = pool.findIndex((c) => isWild(c, level));
      if (i < 0) return null;
      take(i, req.rank);
      need--;
    }
  }
  const choiceParts: string[] = [];
  cards.forEach((c, i) => {
    if (isWild(c, level)) choiceParts.push(assigned.get(i) ?? level);
  });
  const choice = choiceParts.length ? choiceParts.join(",") : null;
  const combo = classify(cards, level, choice);
  if (!combo) return null;
  return { cards, choice, combo };
}

/** 枚举手牌能组出的全部候选牌型（去重），供 suggestPlay 挑选 */
function enumerate(hand: Card[], level: string): PlaySuggestion[] {
  const out: PlaySuggestion[] = [];
  const seen = new Set<string>();
  const add = (s: PlaySuggestion | null) => {
    if (!s) return;
    const key = [...s.cards].sort().join(" ") + "|" + (s.choice ?? "");
    if (seen.has(key)) return;
    seen.add(key);
    out.push(s);
  };
  const wilds = hand.filter((c) => isWild(c, level)).length;
  const natural = new Map<string, number>();
  for (const c of hand) {
    if (isWild(c, level)) continue;
    const r = rankOf(c) as string;
    natural.set(r, (natural.get(r) ?? 0) + 1);
  }
  const total = (r: string) =>
    (natural.get(r) ?? 0) + (r === "BJ" || r === "RJ" ? 0 : wilds);

  for (const r of [...LEVEL_RANKS, "BJ", "RJ"]) {
    if (total(r) >= 1) add(pick(hand, level, [{ rank: r, count: 1 }]));
    if (total(r) >= 2) add(pick(hand, level, [{ rank: r, count: 2 }]));
    if (r !== "BJ" && r !== "RJ") {
      if (total(r) >= 3) add(pick(hand, level, [{ rank: r, count: 3 }]));
      for (let k = 4; k <= Math.min(10, total(r)); k++) {
        add(pick(hand, level, [{ rank: r, count: k }]));
      }
      // 三带二
      if (total(r) >= 3) {
        for (const p of [...LEVEL_RANKS, "BJ", "RJ"]) {
          if (p === r || total(p) < 2) continue;
          add(pick(hand, level, [{ rank: r, count: 3 }, { rank: p, count: 2 }]));
        }
      }
    }
  }
  if ((natural.get("RJ") ?? 0) === 2 && (natural.get("BJ") ?? 0) === 2) {
    add(pick(hand, level, [{ rank: "RJ", count: 2 }, { rank: "BJ", count: 2 }]));
  }
  // 顺子 / 同花顺：最大张 5(A2345)..14(10JQKA)
  for (let top = 5; top <= 14; top++) {
    const ranks = [top - 4, top - 3, top - 2, top - 1, top].map(rankFromValue);
    const plain = pick(hand, level, ranks.map((rank) => ({ rank, count: 1 })));
    add(plain);
    if (plain && plain.combo.type === "straightFlush") {
      // 首选牌恰好同花时别把普通顺子漏掉：逐位换一张异色牌补普通顺候选，
      // 否则 suggest 会误烧同花顺（炸弹层级）或跳过最小顺子
      // 逢人配花色随配，不算同花色：取非逢人配牌的花色为同花顺花色
      const sfSuit = plain.cards
        .filter((c) => !isWild(c, level))
        .map(suitOf)
        .find((s) => s !== null);
      for (let i = 0; i < ranks.length; i++) {
        add(
          pick(
            hand,
            level,
            ranks.map((rank, j) =>
              j === i ? { rank, count: 1, notSuit: sfSuit ?? undefined } : { rank, count: 1 }
            )
          )
        );
      }
    }
    for (const suit of ["S", "H", "C", "D"]) {
      add(pick(hand, level, ranks.map((rank) => ({ rank, count: 1, suit }))));
    }
  }
  // 连对：最大张 3(AA2233)..14(QQKKAA)
  for (let top = 3; top <= 14; top++) {
    const ranks = [top - 2, top - 1, top].map(rankFromValue);
    add(pick(hand, level, ranks.map((rank) => ({ rank, count: 2 }))));
  }
  // 钢板：最大张 2(AAA222)..14(KKKAAA)
  for (let top = 2; top <= 14; top++) {
    const ranks = [top - 1, top].map(rankFromValue);
    add(pick(hand, level, ranks.map((rank) => ({ rank, count: 3 }))));
  }
  return out;
}

/**
 * 最小合法跟牌建议（AI 陪玩 / 提示 / 超时兜底共用，简单启发式，不拆牌型优化）：
 * - 领出（last=null）：整手恰好成型则全出，否则出最小单张；
 * - 跟牌：能压的候选中取最小（先非炸弹同型最小，其次最小炸弹；同等优先少用逢人配），
 *   压不住返回 null（建议过）。是否压对家由调用方决定。
 */
export function suggestPlay(
  hand: Card[],
  last: Combo | null,
  level: string
): PlaySuggestion | null {
  if (hand.length === 0) return null;
  if (!last) {
    if (hand.length <= 10) {
      const whole = classify(hand, level);
      if (whole) return { cards: [...hand], choice: whole.choice, combo: whole };
    }
    const singles = enumerate(hand, level).filter((s) => s.combo.type === "single");
    singles.sort(
      (a, b) =>
        a.combo.mainStrength - b.combo.mainStrength ||
        Number(isWild(a.cards[0], level)) - Number(isWild(b.cards[0], level))
    );
    return singles[0] ?? null;
  }
  const cands = enumerate(hand, level).filter((s) => canBeat(s.combo, last));
  if (cands.length === 0) return null;
  const wildUsed = (s: PlaySuggestion) => s.cards.filter((c) => isWild(c, level)).length;
  cands.sort(
    (a, b) =>
      a.combo.bombTier - b.combo.bombTier ||
      a.combo.mainStrength - b.combo.mainStrength ||
      a.combo.size - b.combo.size ||
      wildUsed(a) - wildUsed(b)
  );
  return cands[0];
}

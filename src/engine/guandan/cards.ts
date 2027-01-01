// 掼蛋牌面编码（联调以此为准）：
// - 普通牌：花色字母 + 点数，花色 S=黑桃 H=红桃 C=梅花 D=方块，
//   点数 2..10、J、Q、K、A，如 "S7"、"H10"、"DA"（黑桃 J 即 "SJ"）。
// - 王：BJ=小王（黑王），RJ=大王（红王）。注意 UI 原型曾用 SJ=小王/BJ=大王，
//   但 SJ 与黑桃 J 撞码，故引擎不用；UI 联调时须改王编码为 BJ/RJ。
// - 两副牌共 108 张：每种编码恰好 2 张（同编码两张不可区分）。
// - 级牌：点数等于本副级数的牌（共 8 张）；逢人配 = 红桃级牌 "H"+级数（共 2 张），
//   可替代除大小王外任意点数（花色随所配牌型，如配梅花同花顺），不可配王。
// - 单张牌力：大王 > 小王 > 级牌 > A > K > ... > 3 > 2（级牌在顺/连对/钢板中按自然点数）。

export type Card = string;

/** 级数顺序：下标 0..12 对应 2..A，升级即下标 +1（封顶 A） */
export const LEVEL_RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"] as const;
export type LevelRank = (typeof LEVEL_RANKS)[number];

export const SUITS = ["S", "H", "C", "D"] as const;

export function isJoker(c: Card): boolean {
  return c === "BJ" || c === "RJ";
}

/** 点数部分：普通牌返回 "2".."A"，王返回 "BJ"/"RJ"；非法编码返回 null */
export function rankOf(c: Card): string | null {
  if (isJoker(c)) return c;
  if (typeof c !== "string" || c.length < 2 || c.length > 3) return null;
  if (!(SUITS as readonly string[]).includes(c[0])) return null;
  const r = c.slice(1);
  return (LEVEL_RANKS as readonly string[]).includes(r) ? r : null;
}

export function isValidCard(c: unknown): c is Card {
  return typeof c === "string" && rankOf(c) !== null;
}

export function suitOf(c: Card): string | null {
  return isJoker(c) ? null : c[0];
}

/** 自然点数值：2..10、J=11、Q=12、K=13、A=14；王为 0。顺/连对/钢板中 A 另可作 1 */
export function naturalValue(rank: string): number {
  const i = (LEVEL_RANKS as readonly string[]).indexOf(rank);
  return i < 0 ? 0 : i + 2;
}

export function rankFromValue(v: number): string {
  // v: 1(A作1) 或 2..14
  if (v === 1) return "A";
  return LEVEL_RANKS[v - 2];
}

/** 是否级牌（点数等于本副级数，含逢人配） */
export function isLevelCard(c: Card, level: string): boolean {
  return rankOf(c) === level;
}

/** 是否逢人配（红桃级牌） */
export function isWild(c: Card, level: string): boolean {
  return c === "H" + level;
}

/**
 * 单张牌力（单张/对子/三同张/三带二的比大小、进贡最大牌、炸弹同张数比点数共用）：
 * 大王 17 > 小王 16 > 级牌 15 > A 14 > K 13 > ... > 2（自然值）。
 * 注意打 2 时 2 是级牌，牌力 15 而非 2。
 */
export function cardStrength(c: Card, level: string): number {
  if (c === "RJ") return 17;
  if (c === "BJ") return 16;
  const r = rankOf(c);
  if (r === null) return -1;
  if (r === level) return 15;
  return naturalValue(r);
}

/** 点数牌力（同上，但入参是点数字符串；王点 "RJ"/"BJ" 亦可） */
export function rankStrength(rank: string, level: string): number {
  if (rank === "RJ") return 17;
  if (rank === "BJ") return 16;
  if (rank === level) return 15;
  return naturalValue(rank);
}

/** 两副牌 108 张（未洗） */
export function buildDeck(): Card[] {
  const deck: Card[] = [];
  for (let copy = 0; copy < 2; copy++) {
    for (const s of SUITS) {
      for (const r of LEVEL_RANKS) deck.push(s + r);
    }
    deck.push("BJ", "RJ");
  }
  return deck;
}

/** mulberry32：可存档的种子随机，save/load 后牌序可复现 */
export interface Rng {
  state: number;
  next(): number; // [0,1)
}

export function makeRng(seed: number): Rng {
  const rng: Rng = {
    state: seed >>> 0,
    next() {
      rng.state = (rng.state + 0x6d2b79f5) >>> 0;
      let t = rng.state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
  };
  return rng;
}

export function shuffleWith<T>(a: T[], rng: Rng): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng.next() * (i + 1));
    const tmp = a[i];
    a[i] = a[j];
    a[j] = tmp;
  }
  return a;
}

/**
 * 手牌排序（UI/AI 共用）：牌力从大到小（大王→小王→级牌→A→...→2），
 * 同点数按花色 S/H/C/D；逢人配与同点级牌同组（红桃在前便于辨认）。
 */
export function sortHand(hand: Card[], level: string): Card[] {
  const suitOrder: Record<string, number> = { H: 0, S: 1, C: 2, D: 3 };
  return [...hand].sort((a, b) => {
    const d = cardStrength(b, level) - cardStrength(a, level);
    if (d !== 0) return d;
    const ra = rankOf(a) ?? "";
    const rb = rankOf(b) ?? "";
    if (ra !== rb) return naturalValue(rb) - naturalValue(ra);
    return (suitOrder[a[0]] ?? 9) - (suitOrder[b[0]] ?? 9);
  });
}

export function cardLabel(c: Card): string {
  if (c === "RJ") return "大王";
  if (c === "BJ") return "小王";
  const suit: Record<string, string> = { S: "黑桃", H: "红桃", C: "梅花", D: "方块" };
  return (suit[c[0]] ?? "") + c.slice(1);
}

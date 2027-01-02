// 胡牌判定：4 面子 + 1 对将（任意一对作将），或七对（无副露时）
// 面子 = 刻子（任意花色）或顺子（仅筒/条）；字牌(中发白)只能成刻
// "卡五星"是番型：胡到的 5筒/5条 卡在 4-5-6 顺子中间，×2
import type { Tile } from "./tiles.ts";
import { allTiles } from "./tiles.ts";

type Counts = Record<string, number>;

function countsOf(tiles: Tile[]): Counts {
  const c: Counts = {};
  for (const t of tiles) c[t] = (c[t] ?? 0) + 1;
  return c;
}

function set(c: Counts, t: string, delta: number) {
  c[t] = (c[t] ?? 0) + delta;
}

function memoKey(c: Counts, melds: number): string {
  let k = `${melds}`;
  for (const t of Object.keys(c).sort()) k += `,${t}${c[t]}`;
  return k;
}

/** 把暗牌拆成指定数量的面子（刻子，或仅筒/条的顺子） */
function decompose(c: Counts, melds: number, allowChi: boolean, memo: Map<string, boolean>): boolean {
  let total = 0;
  for (const k of Object.keys(c)) total += c[k];
  if (total === 0) return melds === 0;
  if (melds <= 0) return false;
  const key = memoKey(c, melds);
  const hit = memo.get(key);
  if (hit !== undefined) return hit;
  let ok = false;
  for (const t of Object.keys(c)) {
    if ((c[t] ?? 0) >= 3) {
      set(c, t, -3);
      if (decompose(c, melds - 1, allowChi, memo)) ok = true;
      set(c, t, 3);
      if (ok) break;
    }
  }
  if (!ok && allowChi) {
    for (const s of ["d", "b"] as const) {
      for (let n = 1; n <= 7 && !ok; n++) {
        const a = `${s}${n}`;
        const b = `${s}${n + 1}`;
        const d3 = `${s}${n + 2}`;
        if ((c[a] ?? 0) > 0 && (c[b] ?? 0) > 0 && (c[d3] ?? 0) > 0) {
          set(c, a, -1);
          set(c, b, -1);
          set(c, d3, -1);
          if (decompose(c, melds - 1, allowChi, memo)) ok = true;
          set(c, a, 1);
          set(c, b, 1);
          set(c, d3, 1);
        }
      }
    }
  }
  memo.set(key, ok);
  return ok;
}

// 全局持久缓存（RL 训练高频调用；牌型分解是纯函数）
const HU_CACHE = new Map<string, boolean>();
const HU_CACHE_CAP = 1_000_000;


function tryWithPair(hand: Tile[], meldsDone: number, allowChi: boolean): boolean {
  const cacheKey = [...hand].sort().join(",") + "|" + meldsDone + "|" + (allowChi ? 1 : 0);
  const hit = HU_CACHE.get(cacheKey);
  if (hit !== undefined) return hit;
  const result = tryWithPairImpl(hand, meldsDone, allowChi);
  if (HU_CACHE.size < HU_CACHE_CAP) HU_CACHE.set(cacheKey, result);
  return result;
}

function tryWithPairImpl(hand: Tile[], meldsDone: number, allowChi: boolean): boolean {
  const need = 4 - meldsDone;
  if (need < 0) return false;
  const c = countsOf(hand);
  const memo = new Map<string, boolean>();
  for (const p of Object.keys(c)) {
    if ((c[p] ?? 0) >= 2) {
      set(c, p, -2);
      const ok = decompose(c, need, allowChi, memo);
      set(c, p, 2);
      if (ok) return true;
    }
  }
  return false;
}

/** 七对判定：无副露、14 张全是对子（4 张同牌算两对，即龙七对） */
export function qiduiKind(hand: Tile[], meldsDone: number): "七对" | "龙七对" | null {
  if (meldsDone !== 0 || hand.length !== 14) return null;
  const c = countsOf(hand);
  let pairs = 0;
  let quad = false;
  for (const t of Object.keys(c)) {
    if (c[t] === 2) pairs += 1;
    else if (c[t] === 4) { pairs += 2; quad = true; }
    else return null;
  }
  if (pairs !== 7) return null;
  return quad ? "龙七对" : "七对";
}

/** 是否胡牌（hidden 手牌 + 已完成面子数） */
export function canHu(hand: Tile[], meldsDone: number): boolean {
  return tryWithPair(hand, meldsDone, true) || qiduiKind(hand, meldsDone) !== null;
}

/** 卡五星：胡到的牌是 5筒/5条，且在手牌中组成 4-5-6 夹五顺子 */
export function isKawuxing(hand: Tile[], meldsDone: number, winTile: Tile): boolean {
  if (winTile !== "d5" && winTile !== "b5") return false;
  const suit = winTile[0];
  const rest = [...hand];
  for (const t of [`${suit}4`, winTile, `${suit}6`]) {
    const i = rest.indexOf(t as Tile);
    if (i < 0) return false;
    rest.splice(i, 1);
  }
  // 余牌须能拆成剩余面子 + 将（meldsDone+1 使七对不参与）
  return tryWithPair(rest, meldsDone + 1, true);
}

/** 碰碰胡判定：全部面子为刻子 */
export function allPungHu(hand: Tile[], meldsDone: number): boolean {
  return tryWithPair(hand, meldsDone, false);
}

/** 听牌：hand 为 3n+1 张暗牌时，能胡的牌列表 */
export function tingTiles(hand: Tile[], meldsDone: number): Tile[] {
  if ((hand.length + 3 * meldsDone - 13) % 3 !== 0) return [];
  const out: Tile[] = [];
  for (const t of allTiles()) {
    if (countTile(hand, t) < 4 && canHu([...hand, t], meldsDone)) out.push(t);
  }
  return out;
}

export function countTile(hand: Tile[], t: Tile): number {
  let n = 0;
  for (const x of hand) {
    if (x === t) n++;
  }
  return n;
}

/** 番型判定：平胡 / 碰碰胡 / 七对 / 龙七对 / 卡五星 / 清一色 / 大三元 / 杠上开花 / 抢杠胡 / 杠上炮 / 明牌 */
export function huFans(
  hand: Tile[],
  meldsDone: number,
  exposedTiles: Tile[],
  flags: {
    gangKai: boolean;
    qianggang: boolean;
    gangPao?: boolean;
    winTile?: Tile;
    liang?: boolean;
  }
): string[] {
  const fans = ["平胡"];
  const qd = qiduiKind(hand, meldsDone);
  if (qd) fans.push(qd);
  else if (allPungHu(hand, meldsDone)) fans.push("碰碰胡");
  if (!qd && flags.winTile && isKawuxing(hand, meldsDone, flags.winTile)) fans.push("卡五星");
  const every = [...hand, ...exposedTiles];
  if (every.length > 0) {
    const suits = new Set(every.map((t) => t[0]));
    if (suits.size === 1 && (suits.has("d") || suits.has("b"))) fans.push("清一色");
  }
  const c = countsOf(every);
  if ((c["z1"] ?? 0) >= 3 && (c["z2"] ?? 0) >= 3 && (c["z3"] ?? 0) >= 3) fans.push("大三元");
  if (flags.gangKai) fans.push("杠上开花");
  if (flags.qianggang) fans.push("抢杠胡");
  if (flags.gangPao) fans.push("杠上炮");
  if (flags.liang) fans.push("明牌");
  return fans;
}

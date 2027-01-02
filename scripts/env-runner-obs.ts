/**
 * 观测构建 + 向听计算（TS 版，V8 JIT）
 * 布局与 Python view_to_obs v2.1 逐位一致（589 维）：
 * [0:21) 手牌计数 [21:42) drawnTile [42:171) 副露 3×43(peng21+gang21+暗杠旗1)
 * [171:234) 弃牌河 3×21 [234:426) 最近8弃牌时序 8×24 [426:447) 可见剩余
 * [447:468) 自己听牌 [468] 向听 [469:472) 明牌标记
 * [472:556) 明牌对手 2×(revealedHand21+revealedTing21)
 * [556:581) pending [581:584) 庄家 [584:587) 分数 [588] afterGang [589] wall  —— 共 589
 */
export const OBS_DIM = 589;
export const N_TILES = 21;

export const TILE_IDS: string[] = [];
for (let n = 1; n <= 9; n++) TILE_IDS.push(`d${n}`);
for (let n = 1; n <= 9; n++) TILE_IDS.push(`b${n}`);
TILE_IDS.push("z1", "z2", "z3");
export const TILE_INDEX: Record<string, number> = {};
TILE_IDS.forEach((t, i) => (TILE_INDEX[t] = i));

// ---------- 通用胡（任意对将 + 七对，向听进度度量） ----------
function huGeneric(cntInput: number[], meldsDone: number): boolean {
  const cnt = cntInput.slice(); // memo 共享要求不改调用方数组
  const need = 4 - meldsDone;
  if (need < 0) return false;
  let total = 0;
  for (let t = 0; t < N_TILES; t++) total += cnt[t];
  if (total !== 3 * need + 2) return false;

  const key = cnt.join(",") + "|" + meldsDone;
  const hit = DECOMP_MEMO.get(key);
  if (hit !== undefined) return hit;

  function decomposeImpl(c: number[], m: number): boolean {
    let t0 = 0;
    for (let t = 0; t < N_TILES; t++) t0 += c[t];
    if (t0 === 0) return m === 0;
    if (m <= 0) return false;
    for (let t = 0; t < N_TILES; t++) {
      if (c[t] >= 3) {
        c[t] -= 3;
        const ok = decomposeImpl(c, m - 1);
        c[t] += 3;
        if (ok) return true;
      }
    }
    for (let t = 0; t < 18; t++) {
      if (t % 9 <= 6 && c[t] > 0 && c[t + 1] > 0 && c[t + 2] > 0) {
        c[t]--; c[t + 1]--; c[t + 2]--;
        const ok = decomposeImpl(c, m - 1);
        c[t]++; c[t + 1]++; c[t + 2]++;
        if (ok) return true;
      }
    }
    return false;
  }

  let result = false;
  for (let p = 0; p < N_TILES; p++) {
    if (cnt[p] >= 2) {
      cnt[p] -= 2;
      result = decomposeImpl(cnt, need);
      cnt[p] += 2;
      if (result) break;
    }
  }
  if (!result && meldsDone === 0 && total === 14 && cnt.every((v) => v === 0 || v === 2 || v === 4)) {
    result = true;
  }
  if (DECOMP_MEMO.size < DECOMP_MEMO_CAP) DECOMP_MEMO.set(key, result);
  return result;
}

// ---------- 进程级分解 memo（跨探针/跨牌局共享子分解） ----------
const DECOMP_MEMO = new Map<string, boolean>();
const DECOMP_MEMO_CAP = 2_000_000;

// ---------- 向听数（0/1/2，带绝张位掩码探针 + 进程级 memo） ----------
const SHANTEN_MEMO = new Map<string, number>();
const SHANTEN_MEMO_CAP = 1_000_000;

function shanten13(ids: number[], meldsDone: number, visMask: number): number {
  const key = ids.join(",") + "|" + meldsDone + "|" + visMask;
  const hit = SHANTEN_MEMO.get(key);
  if (hit !== undefined) return hit;
  if ((ids.length + 3 * meldsDone - 1) % 3 !== 0) {
    if (SHANTEN_MEMO.size < SHANTEN_MEMO_CAP) SHANTEN_MEMO.set(key, 2);
    return 2;
  }
  const cnt = new Array(N_TILES).fill(0);
  for (const t of ids) cnt[t]++;
  // 听牌探针（visMask 位=1 表示该牌可见已达 4 张，跳过）
  for (let t = 0; t < N_TILES; t++) {
    if (visMask & (1 << t)) continue;
    cnt[t]++;
    const ok = huGeneric(cnt, meldsDone);
    cnt[t]--;
    if (ok) { if (SHANTEN_MEMO.size < SHANTEN_MEMO_CAP) SHANTEN_MEMO.set(key, 0); return 0; }
  }
  for (let d = 0; d < N_TILES; d++) {
    if (cnt[d] === 0) continue;
    cnt[d]--;
    for (let t = 0; t < N_TILES; t++) {
      if (visMask & (1 << t)) continue;
      cnt[t]++;
      const ok = huGeneric(cnt, meldsDone);
      cnt[t]--;
      if (ok) { cnt[d]++; if (SHANTEN_MEMO.size < SHANTEN_MEMO_CAP) SHANTEN_MEMO.set(key, 1); return 1; }
    }
    cnt[d]++;
  }
  if (SHANTEN_MEMO.size < SHANTEN_MEMO_CAP) SHANTEN_MEMO.set(key, 2);
  return 2;
}

// ---------- view -> 589 维平坦观测 ----------
export function buildFlatObs(v: any, learnerSeat: number): Float32Array {
  const obs = new Float32Array(OBS_DIM);
  const rel = (s: number) => ((s - learnerSeat) % 3 + 3) % 3;
  let o = 0;

  const hand: string[] = v.hand ?? [];
  const drawn: string | null = v.drawnTile ?? null;

  // 手牌计数（不含 drawnTile）
  for (const t of hand) { const i = TILE_INDEX[t]; if (i !== undefined) obs[o + i] += 0.25; }
  o += 21;
  // drawnTile 分离
  if (drawn) { const i = TILE_INDEX[drawn]; if (i !== undefined) obs[o + i] = 1.0; }
  o += 21;

  // 副露 3×43：peng[0:21) gang[21:42) 隐藏暗杠旗[42]
  for (const m of v.meldsAll ?? []) {
    const s = m.seat;
    if (s === undefined || s === null) continue;
    const base = o + rel(s) * 43;
    const tiles: string[] = m.tiles ?? [];
    const hiddenAn = m.kind === "an" && tiles.some((t: string) => t === "back");
    if (hiddenAn) { obs[base + 42] = 1.0; continue; }
    const zone = m.type === "peng" ? 0 : 21;
    for (const t of tiles) {
      const i = TILE_INDEX[t];
      if (i !== undefined) obs[base + zone + i] = 1.0;
    }
  }
  o += 129;

  // 弃牌河 3×21 计数 + 全局时序序列
  const seq: { s: number; t: string }[] = [];
  const piles: string[][] = v.discards ?? [];
  for (let s = 0; s < 3; s++) {
    for (const t of piles[s] ?? []) {
      const i = TILE_INDEX[t];
      if (i !== undefined) obs[o + rel(s) * 21 + i] += 0.25;
      seq.push({ s, t });
    }
  }
  o += 63;

  // 最近 8 弃牌（全局时序，来自 discardLog）
  const log: any[] = v.discardLog ?? [];
  const lastK = log.slice(-8);
  for (let i = 0; i < lastK.length; i++) {
    const idx = TILE_INDEX[lastK[i].tile];
    if (idx !== undefined) obs[o + i * 24 + idx] = 1.0;
    obs[o + i * 24 + 21 + rel(lastK[i].seat)] = 1.0;
  }
  o += 8 * 24;

  // 可见剩余（扣手/副/河/明牌对手公开牌；learner 自己 revealedHand 跳过）
  const visible = new Array(N_TILES).fill(0);
  const handAll = [...hand, ...(drawn ? [drawn] : [])];
  for (const t of handAll) { const i = TILE_INDEX[t]; if (i !== undefined) visible[i]++; }
  for (const m of v.meldsAll ?? []) {
    for (const t of m.tiles ?? []) { const i = TILE_INDEX[t]; if (i !== undefined) visible[i]++; }
  }
  for (let s = 0; s < 3; s++) {
    for (const t of piles[s] ?? []) { const i = TILE_INDEX[t]; if (i !== undefined) visible[i]++; }
  }
  for (const p of v.players ?? []) {
    if (p.seat === learnerSeat) continue;
    for (const t of p.revealedHand ?? []) { const i = TILE_INDEX[t]; if (i !== undefined) visible[i]++; }
  }
  for (let t = 0; t < N_TILES; t++) obs[o + t] = Math.max(0, 4 - visible[t]) / 4.0;
  o += 21;

  // 自己听牌集合
  for (const t of v.ting ?? []) { const i = TILE_INDEX[t]; if (i !== undefined) obs[o + i] = 1.0; }
  o += 21;

  // 向听（visMask 探针：可见 >=4 的牌跳过）
  let visMask = 0;
  for (let t = 0; t < N_TILES; t++) if (visible[t] >= 4) visMask |= (1 << t);
  const ids: number[] = [];
  for (const t of handAll) { const i = TILE_INDEX[t]; if (i !== undefined) ids.push(i); }
  const meldsDone = (v.meldsAll ?? []).filter((m: any) => m.seat === learnerSeat).length;
  const total = ids.length + 3 * meldsDone;
  let sh = 2;
  if ((total - 2) % 3 === 0) {
    let best = 99;
    const seen = new Set<number>();
    for (const d of ids) {
      if (seen.has(d)) continue;
      seen.add(d);
      const h2 = ids.slice(); h2.splice(h2.indexOf(d), 1);
      best = Math.min(best, shanten13(h2, meldsDone, visMask));
    }
    sh = best === 99 ? 2 : best;
  } else if ((total - 1) % 3 === 0) {
    sh = shanten13(ids, meldsDone, visMask);
  }
  obs[o] = sh / 2.0;
  (globalThis as any).__kw_last_shanten = sh;
  o += 1;

  // 明牌标记（相对）
  for (const p of v.players ?? []) {
    if (p.seat === undefined || p.seat === null) continue;
    if (p.liang) obs[o + rel(p.seat)] = 1.0;
  }
  o += 3;

  // 明牌对手 2 槽（rel1->槽0, rel2->槽1）：revealedHand 计数 + revealedTing 二值
  for (const p of v.players ?? []) {
    if (p.seat === undefined || p.seat === null || p.seat === learnerSeat) continue;
    if (!p.liang) continue;
    const slot = rel(p.seat) - 1;
    if (slot < 0 || slot > 1) continue;
    const base = o + slot * 42;
    for (const t of p.revealedHand ?? []) { const i = TILE_INDEX[t]; if (i !== undefined) obs[base + i] += 0.5; }
    for (const t of p.revealedTing ?? []) { const i = TILE_INDEX[t]; if (i !== undefined) obs[base + 21 + i] = 1.0; }
  }
  o += 84;

  // pending：来源相对 + kind + 牌
  if (v.pending) {
    obs[o + rel(v.pending.from ?? 0)] = 1.0;
    obs[o + 3] = v.pending.kind === "bugang" ? 1.0 : 0.0;
    const idx = TILE_INDEX[v.pending.tile];
    if (idx !== undefined) obs[o + 4 + idx] = 1.0;
  }
  o += 25;

  // 庄家相对
  if (v.dealer !== undefined && v.dealer !== null) obs[o + rel(v.dealer)] = 1.0;
  o += 3;

  // 分数（相对，/20）
  for (const p of v.players ?? []) {
    if (p.seat === undefined || p.seat === null) continue;
    obs[o + rel(p.seat)] = (p.points ?? 0) / 20.0;
  }
  o += 3;

  obs[o] = v.afterGang ? 1.0 : 0.0; o += 1;
  obs[o] = Math.min(1.0, (v.wallRemaining ?? 0) / 84.0); o += 1;
  return obs;
}

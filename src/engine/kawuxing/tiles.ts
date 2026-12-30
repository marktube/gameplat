// 卡五星牌定义：筒(d1-d9) + 条(b1-b9) + 中发白(z1红中 z2发财 z3白板)，共 84 张
export type Tile = string;

export function buildWall(): Tile[] {
  const wall: Tile[] = [];
  for (const s of ["d", "b"] as const) {
    for (let n = 1; n <= 9; n++) {
      for (let i = 0; i < 4; i++) wall.push(`${s}${n}`);
    }
  }
  for (let n = 1; n <= 3; n++) {
    for (let i = 0; i < 4; i++) wall.push(`z${n}`);
  }
  return wall;
}

export function allTiles(): Tile[] {
  const out: Tile[] = [];
  for (const s of ["d", "b"] as const) {
    for (let n = 1; n <= 9; n++) out.push(`${s}${n}`);
  }
  for (let n = 1; n <= 3; n++) out.push(`z${n}`);
  return out;
}

export function shuffle<T>(a: T[]): T[] {
  // 密码学随机 + 拒绝采样，避免取模偏差
  const buf = new Uint32Array(1);
  const randBelow = (n: number) => {
    const limit = Math.floor(0x100000000 / n) * n;
    do { crypto.getRandomValues(buf); } while (buf[0] >= limit);
    return buf[0] % n;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = randBelow(i + 1);
    const tmp = a[i];
    a[i] = a[j];
    a[j] = tmp;
  }
  return a;
}

export function tileLabel(t: Tile): string {
  const s = t[0];
  const n = t.slice(1);
  if (s === "d") return `${n}筒`;
  if (s === "b") return `${n}条`;
  if (n === "1") return "红中";
  if (n === "2") return "发财";
  return "白板";
}

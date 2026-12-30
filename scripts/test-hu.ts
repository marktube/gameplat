// 胡牌判定单元测试（node 原生 TS 直接跑）
import { canHu, tingTiles, huFans } from "../src/engine/kawuxing/hu.ts";

declare const process: any;

let pass = 0;
let fail = 0;
function eq(name: string, got: unknown, want: unknown) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g === w) {
    pass++;
    console.log(`✓ ${name}`);
  } else {
    fail++;
    console.error(`✗ ${name}: got ${g}, want ${w}`);
  }
}

// --- canHu：4 面子 + 将（任意一对） / 七对 ---
eq(
  "平胡（将=五筒，顺子+刻子混合）",
  canHu(["d1", "d1", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "b1", "b2", "b3", "d5", "d5"], 0),
  true
);
eq(
  "将=二筒 → 可胡（任意对作将）",
  canHu(["d1", "d1", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "b1", "b2", "b3", "d2", "d2"], 0),
  true
);
eq(
  "将=白板 → 可胡",
  canHu(["d1", "d2", "d3", "d4", "d5", "d6", "b1", "b2", "b3", "b7", "b8", "b9", "z3", "z3"], 0),
  true
);
eq(
  "七对可胡",
  canHu(["d1", "d1", "d3", "d3", "d5", "d5", "b2", "b2", "b7", "b7", "z1", "z1", "z3", "z3"], 0),
  true
);
eq(
  "七对有副露 → 不胡",
  canHu(["d1", "d1", "d3", "d3", "d5", "d5", "b2", "b2", "b7", "b7", "z1", "z1"], 1),
  false
);
eq(
  "平胡（将=五条，含字牌刻）",
  canHu(["b5", "b5", "b1", "b2", "b3", "b7", "b8", "b9", "d1", "d2", "d3", "z1", "z1", "z1"], 0),
  true
);
eq(
  "碰碰胡（全刻子）",
  canHu(["z1", "z1", "z1", "z2", "z2", "z2", "z3", "z3", "z3", "d5", "d5", "d9", "d9", "d9"], 0),
  true
);
eq(
  "碰一圈后 11 张暗牌可胡",
  canHu(["d1", "d1", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d5", "d5"], 1),
  true
);
eq(
  "筒条不能混顺",
  canHu(["d1", "d1", "d1", "b2", "d3", "d4", "d5", "d6", "d7", "b8", "b9", "b1", "d5", "d5"], 0),
  false
);
eq(
  "无对子作将 → 不胡",
  canHu(["z1", "z1", "z1", "z2", "z2", "z2", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8"], 0),
  false
);

// --- tingTiles ---
const ting = tingTiles(
  ["d1", "d1", "d1", "d2", "d3", "d5", "d6", "d7", "d8", "b1", "b2", "b3", "d5"],
  0
);
eq("听牌包含 d4", ting.includes("d4"), true);
eq("听牌不包含 d2", ting.includes("d2"), false);

// --- huFans ---
const fansPengpeng = huFans(
  ["z1", "z1", "z1", "z2", "z2", "z2", "z3", "z3", "z3", "d5", "d5", "d9", "d9", "d9"],
  0,
  [],
  { gangKai: false, qianggang: false }
);
eq("碰碰胡番型", fansPengpeng.includes("碰碰胡"), true);
eq("大三元番型", fansPengpeng.includes("大三元"), true);
eq(
  "清一色番型（含杠上开花）",
  huFans(
    ["d1", "d1", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d5", "d5", "d9", "d9", "d9"],
    0,
    [],
    { gangKai: true, qianggang: false }
  ).includes("清一色"),
  true
);
eq(
  "混色不算清一色",
  huFans(
    ["d1", "d1", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "d5", "d5", "b9", "b9", "b9"],
    0,
    [],
    { gangKai: false, qianggang: false }
  ).includes("清一色"),
  false
);

// --- 卡五星 / 七对番型 ---
eq(
  "卡五星：胡 d5 夹在 4-5-6 中间",
  huFans(
    ["d4", "d5", "d6", "d1", "d1", "d1", "b2", "b3", "b4", "b7", "b8", "b9", "z2", "z2"],
    0, [], { gangKai: false, qianggang: false, winTile: "d5" }
  ).includes("卡五星"),
  true
);
eq(
  "胡 d5 但不在 4-5-6 中间 → 无卡五星",
  huFans(
    ["d5", "d5", "d5", "d1", "d1", "d1", "b2", "b3", "b4", "b7", "b8", "b9", "z2", "z2"],
    0, [], { gangKai: false, qianggang: false, winTile: "d5" }
  ).includes("卡五星"),
  false
);
eq(
  "七对番",
  huFans(
    ["d1", "d1", "d3", "d3", "d5", "d5", "b2", "b2", "b7", "b7", "z1", "z1", "z3", "z3"],
    0, [], { gangKai: false, qianggang: false }
  ).includes("七对"),
  true
);
eq(
  "龙七对番（含四张同牌）",
  huFans(
    ["d1", "d1", "d1", "d1", "d3", "d3", "b2", "b2", "b7", "b7", "z1", "z1", "z3", "z3"],
    0, [], { gangKai: false, qianggang: false }
  ).includes("龙七对"),
  true
);

console.log(`\n结果：${pass} 通过，${fail} 失败`);
if (fail > 0) {
  process.exit(1);
}

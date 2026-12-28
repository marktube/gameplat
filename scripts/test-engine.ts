// 引擎冒烟测试：发牌数量 / 自摸计分 / save-load / 出牌推进
import { kawuxingFactory } from "../src/engine/kawuxing/engine.ts";

declare const process: any;

const names = ["甲", "乙", "丙"];

// 1) 发牌数量：庄家 14、闲家 13、牌墙 84-40=44
const e = kawuxingFactory.create({ names: [...names], points: [0, 0, 0], round: 0 });
const st: any = (e as any).st;
const okDeal =
  st.hands[st.dealer].length === 14 &&
  st.hands[(st.dealer + 1) % 3].length === 13 &&
  st.wall.length === 44;
if (okDeal) console.log("✓ 发牌数量正确（14/13/44）");
else {
  console.error(`✗ 发牌数量错误: hands=${JSON.stringify(st.hands.map((h: any) => h.length))} wall=${st.wall.length}`);
  process.exit(1);
}

// 2) 自摸平胡：基础分 1 × 平胡 1 × zimoMul 1 × 两家 = +2/-1/-1
st.hands[0] = ["d1", "d1", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "b1", "b2", "b3", "d5", "d5"];
st.turn = 0;
st.drew = true;
const r = e.action(0, { type: "hu" });
if (r.ok && st.phase === "over" && st.points[0] === 2 && st.points[1] === -1 && st.points[2] === -1) {
  console.log(`✓ 自摸平胡计分正确 ${JSON.stringify(st.points)}`);
} else {
  console.error(`✗ 计分错误 r=${JSON.stringify(r)} points=${JSON.stringify(st.points)}`);
  process.exit(1);
}

// 3) save / load 往返
const saved = JSON.parse(JSON.stringify(e.save()));
const e2 = kawuxingFactory.create({ names: [...names], points: [0, 0, 0], round: 0 });
e2.load(saved);
if (JSON.stringify((e2 as any).st.points) === JSON.stringify(st.points) && (e2 as any).st.phase === "over") {
  console.log("✓ save/load 往返正确");
} else {
  console.error("✗ save/load 失败");
  process.exit(1);
}

// 4) 出牌后无人响应 → 下家自动摸牌
const e3 = kawuxingFactory.create({ names: [...names], points: [0, 0, 0], round: 0 });
const st3: any = (e3 as any).st;
const turn0 = st3.turn;
// 固定手牌：庄家打 d1；其他家持 z1 堆（无法碰/杠/胡 d1）
st3.hands[turn0] = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "b1", "b2", "b3", "z1", "z1", "z1", "z2"];
st3.hands[(turn0 + 1) % 3] = Array(13).fill("z1");
st3.hands[(turn0 + 2) % 3] = Array(13).fill("z1");
const r2 = e3.action(turn0, { type: "discard", tile: "d1" });
const st3b: any = (e3 as any).st;
if (
  r2.ok &&
  st3b.turn === (turn0 + 1) % 3 &&
  st3b.hands[(turn0 + 1) % 3].length === 14 &&
  st3b.discards[turn0].length === 1
) {
  console.log("✓ 出牌 → 下家自动摸牌（14 张）");
} else {
  console.error(`✗ 出牌流程错误 r=${JSON.stringify(r2)} turn=${st3b.turn}`);
  process.exit(1);
}

// 5) 碰响应流程：下家打 b9，对家碰 → 对家回合 11 张暗牌 + 1 碰
const e4 = kawuxingFactory.create({ names: [...names], points: [0, 0, 0], round: 0 });
const st4: any = (e4 as any).st;
const t4 = st4.turn;
const next4 = (t4 + 1) % 3;
const opp4 = (t4 + 2) % 3;
st4.hands[t4] = ["b9", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "b1", "b2", "b3", "z1", "z1", "z2"];
st4.hands[next4] = Array(13).fill("z1");
st4.hands[opp4] = ["b9", "b9", "z1", "z1", "z1", "z1", "z1", "z1", "z1", "z1", "z1", "z1", "z1"];
const r4 = e4.action(t4, { type: "discard", tile: "b9" });
if (!r4.ok) {
  console.error(`✗ 出牌失败 ${JSON.stringify(r4)}`);
  process.exit(1);
}
// next4 无可响应选项（awaiting 只含 opp4），opp4 响应后立即结算
const r4b = e4.action(opp4, { type: "claim", choice: "peng" });
const st4b: any = (e4 as any).st;
if (
  r4b.ok &&
  st4b.turn === opp4 &&
  st4b.hands[opp4].length === 11 &&
  st4b.melds.some((m: any) => m.seat === opp4 && m.type === "peng")
) {
  console.log("✓ 碰响应 → 碰家回合（11 张暗牌 + 明碰）");
} else {
  console.error(`✗ 碰流程错误 r4b=${JSON.stringify(r4b)} turn=${st4b.turn}`);
  process.exit(1);
}

console.log("\n引擎冒烟测试全部通过");

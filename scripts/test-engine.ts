// 引擎冒烟测试：发牌数量 / 自摸计分 / save-load / 出牌推进
import { kawuxingFactory, KW_CONFIG } from "../src/engine/kawuxing/engine.ts";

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

// 1b) 视图：刚摸的牌单独分离（drawnTile），出牌截止时间已设置
const v1: any = e.view(st.dealer);
const lastTile = st.hands[st.dealer][st.hands[st.dealer].length - 1];
// 注意手牌里可能有与刚摸牌同值的牌，不能用 includes 判断分离
const recombined = [...v1.hand, v1.drawnTile].sort().join(",");
const dealerHand = [...st.hands[st.dealer]].sort().join(",");
if (v1.drawnTile === lastTile && v1.hand.length === 13 && recombined === dealerHand) {
  console.log("✓ 视图分离刚摸的牌（drawnTile，手牌 13 张）");
} else {
  console.error(`✗ drawnTile 错误: drawn=${JSON.stringify(v1.drawnTile)} last=${lastTile} handLen=${v1.hand.length}`);
  process.exit(1);
}
if (
  KW_CONFIG.claimTimeoutMs === 20000 &&
  KW_CONFIG.discardTimeoutMs === 20000 &&
  v1.serverNow > 0 &&
  v1.turnDeadline - v1.serverNow > 19000 &&
  v1.turnDeadline - v1.serverNow <= 20000
) {
  console.log("✓ 出牌/响应倒计时统一 20s，视图带 serverNow 校准时钟");
} else {
  console.error(
    `✗ 倒计时窗口错误: claim=${KW_CONFIG.claimTimeoutMs} discard=${KW_CONFIG.discardTimeoutMs} remaining=${v1.turnDeadline - v1.serverNow}`
  );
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

// 3b) 旧存档里 60s 的截止时间恢复时钳回 20s 窗口
const stale = JSON.parse(JSON.stringify(e.save()));
stale.st.phase = "playing";
stale.st.turnDeadline = Date.now() + 60000;
stale.st.pending = { tile: "d1", from: 0, kind: "discard", awaiting: [1], claimed: {}, deadline: Date.now() + 60000 };
const e2b = kawuxingFactory.create({ names: [...names], points: [0, 0, 0], round: 0 });
e2b.load(stale);
const st2b: any = (e2b as any).st;
if (
  st2b.turnDeadline - Date.now() <= 20000 &&
  st2b.pending.deadline - Date.now() <= 20000
) {
  console.log("✓ 旧存档过长截止时间钳回 20s");
} else {
  console.error(`✗ 旧存档截止时间未钳制: turn=${st2b.turnDeadline - Date.now()} pending=${st2b.pending.deadline - Date.now()}`);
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
// 回归：碰窗口内，碰家的视图必须给出 myOptions 提示
const v4: any = e4.view(opp4);
if (
  v4.pending &&
  v4.pending.myOptions.includes("peng") &&
  v4.pending.deadlineMs - v4.serverNow > 19000 &&
  v4.pending.deadlineMs - v4.serverNow <= 20000 &&
  v4.pending.waitSec <= 20
) {
  console.log("✓ 碰窗口视图提示正确（myOptions 含 peng，响应倒计时 20s）");
} else {
  console.error(`✗ 碰窗口视图提示缺失: ${JSON.stringify(v4.pending)}`);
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

// 6) 出牌超时：onTimeout 自动打出刚摸的牌并推进到下家
const e5 = kawuxingFactory.create({ names: [...names], points: [0, 0, 0], round: 0 });
const st5: any = (e5 as any).st;
const t5 = st5.turn;
st5.hands[t5] = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "b1", "b2", "b3", "z1", "z1", "z1", "z2"];
st5.hands[(t5 + 1) % 3] = Array(13).fill("z1");
st5.hands[(t5 + 2) % 3] = Array(13).fill("z1");
// 未到期限时闹钟提前触发不应误判超时
if (e5.onTimeout() === false && st5.discards[t5].length === 0) {
  console.log("✓ 未到期 onTimeout 不误触发");
} else {
  console.error("✗ 未到期 onTimeout 误触发");
  process.exit(1);
}
st5.turnDeadline = Date.now() - 1;
const r5 = e5.onTimeout();
const st5b: any = (e5 as any).st;
if (
  r5 &&
  st5b.discards[t5].includes("z2") &&
  st5b.turn === (t5 + 1) % 3 &&
  st5b.hands[(t5 + 1) % 3].length === 14
) {
  console.log("✓ 出牌超时自动打出（z2）并推进下家");
} else {
  console.error(`✗ 超时出牌错误 r=${r5} turn=${st5b.turn} discards=${JSON.stringify(st5b.discards)}`);
  process.exit(1);
}

// 7) 杠提示回归：A 持三张 z1，B 打出 z1 → A 视图出现杠提示，期间 C 不摸牌
const e6 = kawuxingFactory.create({ names: [...names], points: [0, 0, 0], round: 0 });
const st6: any = (e6 as any).st;
const t6 = st6.turn;
const next6 = (t6 + 1) % 3;
const opp6 = (t6 + 2) % 3;
st6.hands[t6] = ["z1", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "b1", "b2", "b3", "z2", "z2", "z3"];
st6.hands[next6] = Array(13).fill("z3");
st6.hands[opp6] = ["z1", "z1", "z1", "z1", "z1", "z1", "z1", "z1", "z1", "z1", "z1", "z1", "d9"];
const r6 = e6.action(t6, { type: "discard", tile: "z1" });
const st6b: any = (e6 as any).st;
const v6opp: any = e6.view(opp6);
const v6next: any = e6.view(next6);
if (
  r6.ok &&
  st6b.pending &&
  st6b.turn === t6 &&
  st6b.hands[next6].length === 13 &&
  v6opp.pending &&
  v6opp.pending.myOptions.includes("gang") &&
  v6next.pending &&
  v6next.pending.myOptions.length === 0
) {
  console.log("✓ 杠窗口：A 收到杠提示，牌局停在等待，C 不摸牌");
} else {
  console.error(
    `✗ 杠窗口错误 r=${JSON.stringify(r6)} pending=${!!st6b.pending} myOpp=${JSON.stringify(v6opp.pending && v6opp.pending.myOptions)}`
  );
  process.exit(1);
}
// A 选择杠 → 明杠成立并杠后摸牌（12 张暗牌 = 10 - 3 + 摸 1 + ... 即 11 张）
const r6b = e6.action(opp6, { type: "claim", choice: "gang" });
const st6c: any = (e6 as any).st;
if (
  r6b.ok &&
  st6c.melds.some((m: any) => m.seat === opp6 && m.type === "gang") &&
  st6c.turn === opp6 &&
  st6c.hands[opp6].length === 11
) {
  console.log("✓ 明杠成立，杠后摸牌（11 张暗牌待出）");
} else {
  console.error(
    `✗ 明杠流程错误 r=${JSON.stringify(r6b)} turn=${st6c.turn} handLen=${st6c.hands[opp6].length}`
  );
  process.exit(1);
}

// 8) 四人房间三人上场：座位3轮空，手牌为空；出牌推进跳过轮空者；轮空者不能动作
const e7 = kawuxingFactory.create({
  names: ["甲", "乙", "丙", "丁"],
  points: [0, 0, 0, 0],
  round: 0,
  active: [0, 1, 2],
  dealer: 0,
});
const st7: any = (e7 as any).st;
const v7: any = e7.view(3);
if (
  st7.hands[0].length === 14 && st7.hands[1].length === 13 &&
  st7.hands[2].length === 13 && st7.hands[3].length === 0 &&
  v7.sittingOut === 3 && v7.players[3].sittingOut === true
) {
  console.log("✓ 四人房间三人上场（轮空者无手牌）");
} else {
  console.error(`✗ 四人上场错误 hands=${JSON.stringify(st7.hands.map((h: any) => h.length))} sitting=${v7.sittingOut}`);
  process.exit(1);
}
if (!e7.action(3, { type: "discard", tile: "d1" }).ok) {
  console.log("✓ 轮空者不能出牌");
} else {
  console.error("✗ 轮空者居然能出牌");
  process.exit(1);
}
// 庄家(0)出牌无人响应 → 下家1摸牌；再让2出牌 → 跳过轮空3回到0
st7.hands[0] = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "b1", "b2", "b3", "z1", "z1", "z1", "z2"];
st7.hands[1] = Array(13).fill("z3");
st7.hands[2] = ["b9", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "b1", "b2", "b3", "z2", "z2"];
st7.turn = 2;
st7.drew = true;
st7.hands[2].push("z3");
const r7 = e7.action(2, { type: "discard", tile: "b9" });
if (r7.ok && st7.turn === 0 && st7.hands[3].length === 0) {
  console.log("✓ 出牌推进跳过轮空者（2 → 0）");
} else {
  console.error(`✗ 推进未跳过轮空 r=${JSON.stringify(r7)} turn=${st7.turn}`);
  process.exit(1);
}

// 9) 暗杠脱敏：他人视图只见牌背，本人见全牌面；杠分不扣轮空者
const e8 = kawuxingFactory.create({
  names: ["甲", "乙", "丙", "丁"],
  points: [0, 0, 0, 10],
  round: 0,
  active: [0, 1, 2],
  dealer: 0,
});
const st8: any = (e8 as any).st;
st8.hands[0] = ["d9", "d9", "d9", "d9", "d1", "d2", "d3", "d4", "d5", "d6", "d7", "b1", "b2", "b3"];
st8.turn = 0;
st8.drew = true;
const r8 = e8.action(0, { type: "angang", tile: "d9" });
const v8other: any = e8.view(1);
const v8mine: any = e8.view(0);
const meldOther = v8other.meldsAll.find((m: any) => m.kind === "an");
const meldMine = v8mine.meldsAll.find((m: any) => m.kind === "an");
if (
  r8.ok &&
  meldOther && meldOther.tiles.every((t: string) => t === "back") &&
  meldMine && meldMine.tiles.every((t: string) => t === "d9") &&
  st8.points[3] === 10 && st8.points[0] === 4
) {
  console.log("✓ 暗杠对他人脱敏为牌背，杠分不扣轮空者");
} else {
  console.error(`✗ 暗杠脱敏错误 r=${JSON.stringify(r8)} other=${JSON.stringify(meldOther)} points=${JSON.stringify(st8.points)}`);
  process.exit(1);
}


// 10) 补杠被抢杠：牌组保持「碰」；无人抢杠才升级补杠
function bugangSetup() {
  const e = kawuxingFactory.create({
    names: ["甲", "乙", "丙", "丁"], points: [0, 0, 0, 0], round: 0,
    active: [0, 1, 2], dealer: 0,
  });
  const st: any = (e as any).st;
  st.melds = [{ seat: 0, type: "peng", kind: null, from: 1, tiles: ["d9", "d9", "d9"] }];
  st.hands[0] = ["d9", "d1", "d2", "d3", "b1", "b2", "b3", "b7", "b8", "z2", "z2"];
  // 乙听 d9（将 d5 已有对，d9 成刻... 用顺子听：d7d8 听 d9 成顺+将d5）
  st.hands[1] = ["d1", "d1", "d1", "b1", "b2", "b3", "b7", "b8", "b9", "d7", "d8", "d5", "d5"];
  st.hands[2] = ["z3", "z3", "z3", "b4", "b4", "b4", "d2", "d2", "d2", "b6", "b6", "b6", "z1"];
  st.turn = 0; st.drew = true; st.pending = null;
  return { e, st };
}
{
  const { e, st } = bugangSetup();
  const r = e.action(0, { type: "bugang", tile: "d9" });
  const meldDuring = st.melds[0];
  const rHu = e.action(1, { type: "claim", choice: "hu" });
  // 丙也可能被等待（听 z1? 将须 d5/b5，丙无五，不听）→ 乙胡后应结算
  if (r.ok && meldDuring.type === "peng" && st.phase === "over" &&
      st.melds[0].type === "peng" && st.melds[0].tiles.length === 3 &&
      st.lastWin?.by === "qianggang") {
    console.log("✓ 补杠被抢杠后牌组保持碰、抢杠胡结算");
  } else {
    console.error(`✗ 抢杠显示错误 r=${JSON.stringify(r)} rHu=${JSON.stringify(rHu)} phase=${st.phase} meld=${JSON.stringify(st.melds[0])} lastWin=${JSON.stringify(st.lastWin)}`);
    process.exit(1);
  }
}
{
  const { e, st } = bugangSetup();
  st.hands[1] = ["z3", "z3", "z3", "b4", "b4", "b4", "d2", "d2", "d2", "b6", "b6", "b6", "z1"];
  const r = e.action(0, { type: "bugang", tile: "d9" });
  if (r.ok && st.melds[0].type === "gang" && st.melds[0].kind === "bu" &&
      st.melds[0].tiles.length === 4 && st.points[0] === 2) {
    console.log("✓ 无人抢杠时补杠升级并付分");
  } else {
    console.error(`✗ 补杠完成错误 r=${JSON.stringify(r)} meld=${JSON.stringify(st.melds[0])} points=${JSON.stringify(st.points)}`);
    process.exit(1);
  }
}


// 11) 一炮多响：两家同胡一张牌，放炮者逐家赔付，本局三人继续下一局
{
  const e = kawuxingFactory.create({
    names: ["甲", "乙", "丙", "丁"], points: [0, 0, 0, 0], round: 0,
    active: [0, 1, 2], dealer: 1,
  });
  const st: any = (e as any).st;
  const tingD9 = ["d1", "d1", "d1", "b1", "b1", "b1", "b7", "b7", "b7", "d9", "d9", "d5", "d5"]; // 碰碰胡听 d9（平胡未明牌不能点炮）
  st.hands[0] = [...tingD9];
  st.hands[2] = [...tingD9];
  st.hands[1] = ["d9", "z3", "z3", "z3", "b4", "b4", "b4", "d2", "d2", "d2", "b6", "b6", "b6", "z1"];
  st.turn = 1; st.drew = true; st.pending = null; st.melds = [];
  const rD = e.action(1, { type: "discard", tile: "d9" });
  const r0 = e.action(0, { type: "claim", choice: "hu" });
  const midPhase = st.phase;
  const r2 = e.action(2, { type: "claim", choice: "hu" });
  if (rD.ok && r0.ok && midPhase === "playing" && r2.ok &&
      st.phase === "over" && st.lastWins.length === 2 &&
      st.points[0] > 0 && st.points[2] > 0 &&
      st.points[1] === -(st.points[0] + st.points[2]) && st.points[3] === 0 &&
      st.nextSittingOut === 3) {
    console.log("✓ 一炮多响两家同胡、放炮者逐家赔付、本局三人继续");
  } else {
    console.error(`✗ 一炮多响错误 rD=${JSON.stringify(rD)} r0=${JSON.stringify(r0)} r2=${JSON.stringify(r2)} phase=${st.phase} lastWins=${JSON.stringify(st.lastWins)} points=${JSON.stringify(st.points)} nextSittingOut=${st.nextSittingOut}`);
    process.exit(1);
  }
}


// 12) 安全：伪造 claim 假胡/假杠被拒，重复响应被拒
{
  const e = kawuxingFactory.create({
    names: ["甲", "乙", "丙", "丁"], points: [0, 0, 0, 0], round: 0,
    active: [0, 1, 2], dealer: 1,
  });
  const st: any = (e as any).st;
  // 甲对 d9 只有碰资格（两张 d9），不能胡也不能杠
  st.hands[0] = ["d9", "d9", "d1", "d2", "d3", "b1", "b2", "b3", "b7", "b8", "z1", "z1", "z2"];
  st.hands[2] = ["z3", "z3", "z3", "b4", "b4", "b4", "d2", "d2", "d2", "b6", "b6", "b6", "z1"];
  st.hands[1] = ["d9", "z3", "b4", "d2", "b6", "z1", "d1", "b1", "b7", "d4", "b9", "z2", "d6", "b3"];
  st.turn = 1; st.drew = true; st.pending = null; st.melds = [];
  const rD = e.action(1, { type: "discard", tile: "d9" });
  const rFakeHu = e.action(0, { type: "claim", choice: "hu" });
  const rFakeGang = e.action(0, { type: "claim", choice: "gang" });
  const rPeng = e.action(0, { type: "claim", choice: "peng" });
  if (rD.ok && !rFakeHu.ok && !rFakeGang.ok && rPeng.ok &&
      st.phase === "playing" && st.turn === 0 && st.points.every((x: number) => x === 0)) {
    console.log("✓ 伪造假胡/假杠被拒，正常碰不受影响");
  } else {
    console.error(`✗ 假胡校验错误 rD=${JSON.stringify(rD)} hu=${JSON.stringify(rFakeHu)} gang=${JSON.stringify(rFakeGang)} peng=${JSON.stringify(rPeng)} points=${JSON.stringify(st.points)}`);
    process.exit(1);
  }
}


// 13) 截图回归：5筒将+678筒+888条+白板对（已碰一组），B 打白板
//     未明牌平胡 → 只有碰、无胡；明牌后 → 可胡
{
  const setup = (liang: boolean) => {
    const e = kawuxingFactory.create({
      names: ["我", "B", "丙"], points: [0, 0, 0], round: 0, active: [0, 1, 2], dealer: 1,
    });
    const st: any = (e as any).st;
    st.melds = [{ seat: 0, type: "peng", kind: null, from: 1, tiles: ["b3", "b3", "b3"] }];
    st.hands[0] = ["d5", "d5", "d6", "d7", "d8", "b8", "b8", "b8", "z3", "z3"];
    st.hands[1] = ["z3", "d1", "d2", "d3", "b1", "b2", "b4", "b6", "b9", "d9", "z1", "z2", "d4", "b5"];
    st.hands[2] = ["z1", "z1", "z1", "b4", "b4", "b4", "d2", "d2", "d2", "b6", "b6", "b6", "z2"];
    st.liang = [liang, false, false];
    st.turn = 1; st.drew = true; st.pending = null;
    return { e, st };
  };
  const a = setup(false);
  const rD = a.e.action(1, { type: "discard", tile: "z3" });
  const optsA = (a.e.view(0) as any).pending?.myOptions ?? [];
  const rFake = a.e.action(0, { type: "claim", choice: "hu" });
  if (rD.ok && optsA.includes("peng") && !optsA.includes("hu") && !rFake.ok) {
    console.log("✓ 截图场景：未明牌平胡点炮只有碰、无胡，伪造胡被拒");
  } else {
    console.error(`✗ 截图场景错误 opts=${JSON.stringify(optsA)} fake=${JSON.stringify(rFake)}`);
    process.exit(1);
  }
  const b = setup(true);
  b.e.action(1, { type: "discard", tile: "z3" });
  const optsB = (b.e.view(0) as any).pending?.myOptions ?? [];
  const rHu = b.e.action(0, { type: "claim", choice: "hu" });
  // 明牌平胡点炮：unit=平胡1×明牌2=2，点炮付双 → +4/-4
  if (optsB.includes("hu") && !optsB.includes("peng") && rHu.ok &&
      b.st.phase === "over" && b.st.points[0] === 4 && b.st.points[1] === -4) {
    console.log("✓ 明牌后平胡可点炮胡且 ×2 结算，明牌后无碰选项");
  } else {
    console.error(`✗ 明牌胡错误 opts=${JSON.stringify(optsB)} rHu=${JSON.stringify(rHu)} points=${JSON.stringify(b.st.points)}`);
    process.exit(1);
  }
}

// 14) 明牌宣告：打出后听牌才可明牌；公开手牌+听口；之后只能打刚摸的牌
{
  const e = kawuxingFactory.create({
    names: ["甲", "乙", "丙"], points: [0, 0, 0], round: 0, active: [0, 1, 2], dealer: 0,
  });
  const st: any = (e as any).st;
  // 甲听 d9（碰碰），多一张 z2 可明牌打出；乙丙无法响应 z2
  st.hands[0] = ["d1", "d1", "d1", "b1", "b1", "b1", "b7", "b7", "b7", "d9", "d9", "d5", "d5", "z2"];
  st.hands[1] = ["z3", "z3", "z3", "b4", "b4", "b4", "d2", "d2", "d2", "b6", "b6", "b6", "z1"];
  st.hands[2] = ["z3", "z3", "z3", "b4", "b4", "b4", "d2", "d2", "d2", "b6", "b6", "b6", "z1"];
  st.melds = []; st.turn = 0; st.drew = true; st.pending = null;
  const rBad = e.action(0, { type: "liang", tile: "d1" }); // 打 d1 后不听
  const canTiles = (e.view(0) as any).selfOptions?.canLiangTiles ?? [];
  const r = e.action(0, { type: "liang", tile: "z2" });
  const vOther: any = e.view(1);
  const pub = vOther.players[0];
  if (!rBad.ok && canTiles.includes("z2") && r.ok && st.liang[0] === true &&
      pub.liang === true && pub.revealedHand?.length === 13 &&
      pub.revealedTing?.includes("d9")) {
    console.log("✓ 明牌校验（不听拒绝）+ 公开手牌与听口");
  } else {
    console.error(`✗ 明牌宣告错误 rBad=${JSON.stringify(rBad)} can=${JSON.stringify(canTiles)} r=${JSON.stringify(r)} pub=${JSON.stringify(pub)}`);
    process.exit(1);
  }
  // 轮转回甲：乙丙各打一张无人响应（乙打 z1，丙打 z1；甲明牌不能碰 z1 且无 z1）
  e.action(1, { type: "discard", tile: st.hands[1][st.hands[1].length - 1] });
  if (st.pending) e.action(0, { type: "claim", choice: null });
  if (st.pending) e.action(2, { type: "claim", choice: null });
  e.action(2, { type: "discard", tile: st.hands[2][st.hands[2].length - 1] });
  if (st.pending) e.action(0, { type: "claim", choice: null });
  if (st.pending) e.action(1, { type: "claim", choice: null });
  const drawn = st.hands[0][st.hands[0].length - 1];
  const rWrong = st.turn === 0 ? e.action(0, { type: "discard", tile: "d1" }) : { ok: false };
  const rDrawn = st.turn === 0 ? e.action(0, { type: "discard", tile: drawn }) : { ok: false };
  if (st.liang[0] && !rWrong.ok && rDrawn.ok) {
    console.log("✓ 明牌后只能打刚摸的牌");
  } else {
    console.error(`✗ 明牌摸打错误 turn=${st.turn} wrong=${JSON.stringify(rWrong)} drawn=${JSON.stringify(rDrawn)} hand=${JSON.stringify(st.hands[0])}`);
    process.exit(1);
  }
}

// 15) 明牌者点炮赔付 ×2 + 流局明牌赔每家底分
{
  const e = kawuxingFactory.create({
    names: ["甲", "乙", "丙"], points: [0, 0, 0], round: 0, active: [0, 1, 2], dealer: 0,
  });
  const st: any = (e as any).st;
  // 乙碰碰听 d9，甲已明牌打出 d9：unit=2，点炮付双=4，明牌赔付再 ×2 → 8
  st.hands[1] = ["d1", "d1", "d1", "b1", "b1", "b1", "b7", "b7", "b7", "d9", "d9", "d5", "d5"];
  st.hands[0] = ["d9", "d2", "d3", "d4", "b2", "b3", "b4", "b6", "b8", "d6", "d7", "d8", "z1", "z2"];
  st.hands[2] = ["z3", "z3", "z3", "b4", "b4", "b4", "d2", "d2", "d2", "b6", "b6", "b6", "z1"];
  st.melds = []; st.liang = [true, false, false];
  st.turn = 0; st.drew = true; st.pending = null;
  // 甲明牌只能打刚摸的牌：把 d9 放到最后模拟刚摸
  st.hands[0].push(st.hands[0].shift());
  e.action(0, { type: "discard", tile: "d9" });
  const r = e.action(1, { type: "claim", choice: "hu" });
  if (r.ok && st.points[1] === 8 && st.points[0] === -8) {
    console.log("✓ 明牌者点炮赔付 ×2");
  } else {
    console.error(`✗ 明牌点炮赔付错误 r=${JSON.stringify(r)} points=${JSON.stringify(st.points)}`);
    process.exit(1);
  }
}
{
  const e = kawuxingFactory.create({
    names: ["甲", "乙", "丙"], points: [0, 0, 0], round: 0, active: [0, 1, 2], dealer: 0,
  });
  const st: any = (e as any).st;
  st.liang = [true, false, false];
  st.wall = [];
  e.action(0, { type: "discard", tile: st.hands[0][st.hands[0].length - 1] });
  // 无人响应时下家摸牌墙尽 → 流局；有人响应则全过后同样流局
  for (let i = 0; i < 4 && st.pending; i++) {
    for (const s of [...st.pending.awaiting]) {
      if (!(s in st.pending.claimed)) e.action(s, { type: "claim", choice: null });
    }
  }
  if (st.phase === "over" && st.points[0] === -2 && st.points[1] === 1 && st.points[2] === 1) {
    console.log("✓ 流局明牌者赔每家底分");
  } else {
    console.error(`✗ 流局赔付错误 phase=${st.phase} points=${JSON.stringify(st.points)}`);
    process.exit(1);
  }
}

// 16) 七对点炮可胡（倍率 ≥2）+ 卡五星点炮可胡
{
  const e = kawuxingFactory.create({
    names: ["甲", "乙", "丙"], points: [0, 0, 0], round: 0, active: [0, 1, 2], dealer: 0,
  });
  const st: any = (e as any).st;
  st.hands[1] = ["d1", "d1", "d3", "d3", "b2", "b2", "b7", "b7", "z1", "z1", "z3", "z3", "d5"];
  st.hands[0] = ["d5", "d2", "d4", "d6", "d8", "b3", "b5", "b9", "z2", "d7", "b4", "b6", "b8", "d9"];
  st.hands[2] = ["z3", "z3", "z3", "b4", "b4", "b4", "d2", "d2", "d2", "b6", "b6", "b6", "z1"];
  st.melds = []; st.turn = 0; st.drew = true; st.pending = null;
  e.action(0, { type: "discard", tile: "d5" });
  const opts = (e.view(1) as any).pending?.myOptions ?? [];
  const r = e.action(1, { type: "claim", choice: "hu" });
  // 七对 ×4，点炮付双 → 8
  if (opts.includes("hu") && r.ok && st.points[1] === 8 && st.lastWin?.fans?.includes("七对")) {
    console.log("✓ 七对点炮可胡 ×4 结算");
  } else {
    console.error(`✗ 七对错误 opts=${JSON.stringify(opts)} r=${JSON.stringify(r)} points=${JSON.stringify(st.points)} fans=${JSON.stringify(st.lastWin?.fans)}`);
    process.exit(1);
  }
}

// 17) 牌数不变量：碰/明杠 claim 的弃牌离开牌河；随机多局全桌每种牌 ≤4 且总数 84
{
  const e = kawuxingFactory.create({
    names: ["甲", "乙", "丙"], points: [0, 0, 0], round: 0, active: [0, 1, 2], dealer: 0,
  });
  const st: any = (e as any).st;
  st.hands[0] = ["b5", "d2", "d4", "d6", "d8", "b3", "b9", "z2", "d7", "b4", "b6", "b8", "d9", "z3"];
  st.hands[1] = ["b5", "b5", "d1", "d2", "d3", "b1", "b2", "b3", "b7", "b8", "b9", "z1", "z2"];
  st.hands[2] = ["z3", "z3", "z3", "b4", "b4", "b4", "d2", "d2", "d2", "b6", "b6", "b6", "z1"];
  st.melds = []; st.turn = 0; st.drew = true; st.pending = null;
  e.action(0, { type: "discard", tile: "b5" });
  const r = e.action(1, { type: "claim", choice: "peng" });
  const b5Total = [...st.hands.flat(), ...st.melds.flatMap((m: any) => m.tiles),
    ...st.discards.flat()].filter((t: string) => t === "b5").length;
  if (r.ok && st.discards[0].filter((t: string) => t === "b5").length === 0 &&
      st.melds[0]?.tiles.length === 3 && b5Total === 3) {
    console.log("✓ 碰 claim 后弃牌离开牌河（不重复计牌）");
  } else {
    console.error(`✗ 碰后牌河重复 r=${JSON.stringify(r)} discards=${JSON.stringify(st.discards)} melds=${JSON.stringify(st.melds)}`);
    process.exit(1);
  }
}
{
  let ok = true; let detail = "";
  for (let game = 0; game < 30 && ok; game++) {
    const e = kawuxingFactory.create({
      names: ["甲", "乙", "丙", "丁"], points: [0, 0, 0, 0], round: game,
      active: [0, 1, 2], dealer: game % 3,
    });
    const st: any = (e as any).st;
    const check = (when: string) => {
      const all = [...st.hands.flat(), ...st.melds.flatMap((m: any) => m.tiles),
        ...st.discards.flat(), ...st.wall];
      const counts: Record<string, number> = {};
      for (const t of all) counts[t] = (counts[t] ?? 0) + 1;
      const over = Object.entries(counts).filter(([, n]) => n > 4);
      if (all.length !== 84 || over.length) {
        ok = false; detail = `game=${game} ${when} total=${all.length} over=${JSON.stringify(over)}`;
      }
    };
    check("deal");
    for (let step = 0; step < 400 && ok && st.phase === "playing"; step++) {
      if (st.pending) {
        for (const seat of [...st.pending.awaiting]) {
          if (seat in st.pending.claimed) continue;
          const opts: string[] = (e.view(seat) as any).pending?.myOptions ?? [];
          // 随机响应：优先胡，其次随机碰/杠/过，覆盖 claim 路径
          const choice = opts.includes("hu") ? "hu"
            : opts.length && Math.random() < 0.6 ? opts[Math.floor(Math.random() * opts.length)] : null;
          e.action(seat, { type: "claim", choice: choice as any });
          check("claim");
        }
        continue;
      }
      const seat = st.turn;
      if (seat < 0) break;
      const v: any = e.view(seat);
      if (v.selfOptions?.canHu) { e.action(seat, { type: "hu" }); check("hu"); break; }
      const gang = [...(v.selfOptions?.angang ?? []), ...(v.selfOptions?.bugang ?? [])];
      if (gang.length && Math.random() < 0.7) {
        const t = gang[0];
        e.action(seat, { type: (v.selfOptions.angang ?? []).includes(t) ? "angang" : "bugang", tile: t });
        check("gang");
        continue;
      }
      const tile = v.drawnTile || v.hand[Math.floor(Math.random() * v.hand.length)];
      if (!tile) break;
      e.action(seat, { type: "discard", tile });
      check("discard");
    }
    check("end");
  }
  if (ok) console.log("✓ 牌数不变量：随机 30 局全桌每种牌 ≤4、总数恒 84");
  else { console.error(`✗ 牌数不变量破坏 ${detail}`); process.exit(1); }
}

// 结算亮牌：对局中他人手牌/暗杠脱敏，phase=over 后公开，下一局恢复脱敏
{
  const e = kawuxingFactory.create({
    names: ["甲", "乙", "丙", "丁"], points: [0, 0, 0, 0], round: 0,
    active: [0, 1, 2], dealer: 0,
  });
  const st: any = (e as any).st;
  st.hands[1] = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "b1", "b2", "b3", "b4"];
  st.melds.push({ seat: 1, type: "gang", kind: "an", tiles: ["z1", "z1", "z1", "z1"] });
  const during: any = e.view(0);
  const hiddenOk = !during.players[1].revealedHand &&
    during.meldsAll.find((m: any) => m.kind === "an").tiles.every((t: string) => t === "back");
  st.phase = "over";
  const after: any = e.view(0);
  const spec: any = e.view(null);
  const shownOk = after.players[1].revealedHand?.length === 13 &&
    after.players[1].finalReveal === true &&
    spec.players[1].revealedHand?.length === 13 &&
    after.meldsAll.find((m: any) => m.kind === "an").tiles.every((t: string) => t === "z1") &&
    !after.players[3].revealedHand; // 轮空者无手牌不亮
  st.phase = "playing";
  const again: any = e.view(0);
  const rehiddenOk = !again.players[1].revealedHand;
  if (hiddenOk && shownOk && rehiddenOk) {
    console.log("✓ 结算亮牌：对局中脱敏、结算公开手牌+暗杠翻开、下一局恢复脱敏");
  } else {
    console.error(`✗ 结算亮牌错误 hidden=${hiddenOk} shown=${shownOk} rehidden=${rehiddenOk}`);
    process.exit(1);
  }
}

console.log("\n引擎冒烟测试全部通过");

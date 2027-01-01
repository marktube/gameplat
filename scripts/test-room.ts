// 房间管理测试：四人入座 / 重连令牌 / 赢者轮空 / 座位释放 / 持久化恢复
import { RoomDO } from "../src/room.ts";

declare const process: any;

function assert(cond: boolean, label: string, extra?: unknown) {
  if (cond) console.log(`✓ ${label}`);
  else {
    console.error(`✗ ${label}`, extra ?? "");
    process.exit(1);
  }
}

class FakeStorage {
  map = new Map<string, any>();
  alarm: number | null = null;
  async get(key: string) {
    return this.map.get(key);
  }
  async put(obj: Record<string, any>) {
    for (const [k, v] of Object.entries(obj)) this.map.set(k, v);
  }
  async setAlarm(t: number) {
    this.alarm = t;
  }
  async deleteAlarm() {
    this.alarm = null;
  }
}

class FakeWS {
  readyState = 1;
  attachment: any = { seat: -1 };
  sent: any[] = [];
  closedCode: number | null = null;
  serializeAttachment(a: any) {
    this.attachment = a;
  }
  deserializeAttachment() {
    return this.attachment;
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close(code?: number) {
    this.readyState = 3;
    this.closedCode = code ?? 1000;
  }
  last(t: string) {
    return [...this.sent].reverse().find((m) => m.t === t);
  }
}

function makeRoom(storage = new FakeStorage()) {
  const sockets: FakeWS[] = [];
  const state: any = {
    storage,
    acceptWebSocket(ws: FakeWS) {
      sockets.push(ws);
    },
    getWebSockets() {
      return sockets.filter((w) => w.readyState === 1);
    },
  };
  const room = new RoomDO(state, {} as any);
  return { room, state, sockets, storage };
}

async function join(room: RoomDO, ws: FakeWS, name: string, token = "") {
  await room.webSocketMessage(ws as any, JSON.stringify({ t: "join", name, token }));
}
async function send(room: RoomDO, ws: FakeWS, obj: any) {
  await room.webSocketMessage(ws as any, JSON.stringify(obj));
}

const { room, storage } = makeRoom();
const ws = [new FakeWS(), new FakeWS(), new FakeWS(), new FakeWS()];
// 模拟 fetch 入口的 accept（直接登记到 state 的连接表）
for (const w of ws) (room.state as any).acceptWebSocket(w);

await join(room, ws[0], "甲");
await join(room, ws[1], "乙");
await join(room, ws[2], "丙");
await join(room, ws[3], "丁");
assert(
  JSON.stringify(room.seats) ===
    JSON.stringify(["东方不败", "南宫问天", "西门吹雪", "北冥有鱼"]),
  "四人入座 0-3，座位固定名（东南西北）",
  room.seats
);
const tokens = ws.map((w) => w.last("joined")?.token);
assert(tokens.every(Boolean) && new Set(tokens).size === 4, "每人下发独立重连令牌");

// 第五人进不来
const ws5 = new FakeWS();
(room.state as any).acceptWebSocket(ws5);
await join(room, ws5, "戊");
assert(ws5.last("err")?.fatal === true && ws5.closedCode === 4002, "第五人被拒（房间已满）");

// 满员后凭固定名也进不来（名字不作身份）；同一连接重复 join 不占新座
const wsDup = new FakeWS();
(room.state as any).acceptWebSocket(wsDup);
await join(room, wsDup, "甲");
assert(wsDup.last("err")?.fatal === true, "满员凭固定名加入被拒（只认令牌）");
await join(room, ws[0], "甲");
assert(room.seats.filter(Boolean).length === 4, "同一连接重复 join 不重复占座");

// 房主开局：首位入座甲为房主，非房主乙开局被拒；房主开局后四号位轮空
assert(room.hostSeat === 0 && room.isHost(0), "首位入座者为房主");
assert(ws[0].last("lobby")?.room?.youAreHost === true &&
  ws[1].last("lobby")?.room?.youAreHost === false &&
  ws[1].last("lobby")?.room?.hostPresent === true &&
  !("hostToken" in (ws[1].last("lobby")?.room ?? {})), "房主身份广播（youAreHost/hostPresent，不泄令牌）");
await send(room, ws[1], { t: "start" });
assert((ws[1].last("err")?.msg || "").includes("房主"), "非房主开局被拒");
await send(room, ws[0], { t: "start" });
const st0 = ws[3].last("state")?.s;
assert(st0 && st0.sittingOut === 3 && JSON.stringify(st0.active) === "[0,1,2]",
  "首局三人上场、四号位轮空", st0 && { sittingOut: st0.sittingOut, active: st0.active });
await send(room, ws[3], { t: "act", type: "discard", tile: "d1" });
assert((ws[3].last("err")?.msg || "").includes("轮空"), "轮空者动作被拒");

// 模拟甲获胜结束本局 → 下一局甲轮空，乙坐庄，丁上场
const eng: any = room.engine;
eng.st.phase = "over";
eng.st.lastWin = { seat: 0, by: "zimo", from: null, tile: "d5", fans: ["平胡"], unit: 1, delta: [2, -1, -1, 0] };
eng.st.points = [2, -1, -1, 0];
const info = room.startInfo();
assert(info.sittingOut === 0 && info.dealer === 1 &&
  JSON.stringify(info.activeNext) === "[1,2,3]",
  "赢者轮空、庄家轮换、轮空者上场", info);
await send(room, ws[1], { t: "start" });
assert((ws[1].last("err")?.msg || "").includes("房主"), "第二局庄家乙非房主仍不能开局");
await send(room, ws[0], { t: "start" }); // 房主甲本局轮空也可开局
const st1 = ws[0].last("state")?.s;
assert(st1 && st1.sittingOut === 0 && st1.dealer === 1, "房主轮空开局：第二局甲轮空乙坐庄", st1 && {
  sittingOut: st1.sittingOut, dealer: st1.dealer,
});

// 令牌重连接管：新连接凭乙的令牌入座，旧连接被踢
const ws1b = new FakeWS();
(room.state as any).acceptWebSocket(ws1b);
await join(room, ws1b, "乙", tokens[1]);
assert(ws1b.last("joined")?.seat === 1 && ws[1].closedCode === 4001,
  "令牌重连接管原座位并踢旧连接");

// 非法消息不崩
await room.webSocketMessage(ws[0] as any, "null");
await room.webSocketMessage(ws[0] as any, "123");
await room.webSocketMessage(ws[0] as any, "x".repeat(5000));
assert(true, "非法/超大消息不崩");

// 一局结束后断线释放座位（注意 room.engine 已是第二局的新引擎）
(room.engine as any).st.phase = "over";
ws[2].close();
await room.webSocketClose(ws[2] as any);
assert(room.seats[2] === null && room.seatTokens[2] === null, "局末断线释放座位与令牌");

// 持久化：meta 与 engine 都在，座位数组为 4
assert(storage.map.has("meta") && storage.map.has("engine") &&
  storage.map.get("meta").seats.length === 4, "meta+engine 原子落盘");

// 恢复：新 RoomDO 实例从同一 storage 加载，凭令牌接回丁的座位
const { room: room2 } = makeRoom(storage);
const ws3b = new FakeWS();
(room2.state as any).acceptWebSocket(ws3b);
await join(room2, ws3b, "丁", room.seatTokens[3] || "");
assert(ws3b.last("joined")?.seat === 3 && room2.engine !== null,
  "DO 重启后状态恢复且令牌可接回座位");


// ---------- 简单 AI：庄家限操作 / 拿什么打什么 / 胡牌自动判定 ----------
{
  const { room: r3 } = makeRoom();
  const h = new FakeWS(); const h2 = new FakeWS();
  (r3.state as any).acceptWebSocket(h); (r3.state as any).acceptWebSocket(h2);
  await join(r3, h, "主人");
  await join(r3, h2, "客人");
  // 非房主（客人）加 AI 被拒
  await send(r3, h2, { t: "addai" });
  assert((h2.last("err")?.msg || "").includes("房主"), "非房主加 AI 被拒");
  assert(r3.aiSeats.every((x) => !x), "被拒后无 AI 入座");
  // 庄家加两个 AI 凑满四人
  await send(r3, h, { t: "addai" });
  await send(r3, h, { t: "addai" });
  assert(r3.aiSeats.filter(Boolean).length === 2 && r3.seats.every(Boolean),
    "房主加入 AI 凑满四人", r3.seats);
  assert(r3.seats[2] === "西门吹雪" && r3.seats[3] === "北冥有鱼",
    "AI 座位亦用固定名", r3.seats);
  await send(r3, h, { t: "addai" });
  assert((h.last("err")?.msg || "").includes("已满"), "满员时加 AI 被拒");
  // 庄家移除一个 AI 再加回
  await send(r3, h, { t: "removeai" });
  assert(r3.aiSeats.filter(Boolean).length === 1, "房主移除 AI");
  await send(r3, h, { t: "addai" });
  // 开局：首局四号位（AI）轮空，庄家主人先出
  await send(r3, h, { t: "start" });
  const v0 = h.last("state")?.s;
  assert(v0 && v0.turn === 0 && v0.sittingOut === 3, "含 AI 开局正常", v0 && { turn: v0.turn });
  // 牌局进行中不能调整 AI
  await send(r3, h, { t: "removeai" });
  assert((h.last("err")?.msg || "").includes("进行中"), "牌局进行中调整 AI 被拒");
  // 主人打出摸的牌 → 客人过/出牌后轮到 AI，alarm 驱动 AI 拿什么打什么
  const drawn = v0.drawnTile || v0.hand[0];
  await send(r3, h, { t: "act", type: "discard", tile: drawn });
  // 客人若需响应则过，然后出牌
  let guard = 0;
  while (guard++ < 30) {
    const v = h.last("state")?.s;
    if (!v || v.phase !== "playing") break;
    if (v.pending) {
      const vh = h2.last("state")?.s;
      if (vh?.pending?.myOptions?.length) await send(r3, h2, { t: "act", type: "claim", choice: null });
      const vm = h.last("state")?.s;
      if (vm?.pending?.myOptions?.length) await send(r3, h, { t: "act", type: "claim", choice: null });
      r3.aiDueAt = 0; await r3.alarm();
      continue;
    }
    if (v.turn === 1) {
      const vh = h2.last("state")?.s;
      await send(r3, h2, { t: "act", type: "discard", tile: vh.drawnTile || vh.hand[0] });
      continue;
    }
    if (r3.aiSeats[v.turn]) { r3.aiDueAt = 0; await r3.alarm(); continue; }
    break; // 回到主人回合
  }
  const vEnd = h.last("state")?.s;
  const aiDiscarded = (vEnd?.log || []).some((l: string) => l.includes("西门吹雪") && l.includes("打出"));
  assert(aiDiscarded, "AI 自动出牌（拿什么打什么）", vEnd?.log?.slice(-4));
  // AI 自摸自动判定：构造 AI 听牌且摸到胡牌
  const eng3: any = r3.engine;
  eng3.st.pending = null; eng3.st.turn = 2; eng3.st.drew = true;
  eng3.st.melds = eng3.st.melds.filter((m: any) => m.seat !== 2);
  eng3.st.hands[2] = ["d1","d1","d1","d2","d3","d4","b6","b7","b8","z1","z1","z1","d5","d5"];
  const act = r3.aiNextAction();
  assert(act?.seat === 2 && act?.act?.type === "hu", "AI 能自摸时自动胡", act);
  // AI 点炮自动判定：pending 等待 AI 且能胡
  eng3.st.hands[2] = ["d1","d1","d1","b1","b1","b1","z1","z1","z1","d5","d5","b9","b9"]; // 碰碰听 d5（平胡未明牌不能点炮）
  eng3.st.pending = { tile: "d5", from: 0, kind: "discard", awaiting: [2], claimed: {}, deadline: Date.now() + 10000 };
  const act2 = r3.aiNextAction();
  assert(act2?.act?.type === "claim" && act2?.act?.choice === "hu", "AI 能点炮胡时自动胡", act2);
  // AI 不能胡时过（不碰不杠）：手里两张 d5 也只过
  eng3.st.hands[2] = ["d5","d5","d1","d2","d3","b1","b2","b3","b7","b8","b9","z1","z2"];
  eng3.st.pending = { tile: "d5", from: 0, kind: "discard", awaiting: [2], claimed: {}, deadline: Date.now() + 10000 };
  const act3 = r3.aiNextAction();
  assert(act3?.act?.choice === null, "AI 不碰不杠、不能胡就过", act3);

  // ---- 托管：真人开托管后自动出牌/过碰，手动操作自动取消，记录带 auto 标记 ----
  eng3.st.pending = null; eng3.st.turn = 0; eng3.st.drew = true;
  eng3.st.hands[0] = ["d1","d2","d3","d4","d6","d7","b1","b2","b3","b6","b7","b8","z1","z2"];
  await send(r3, h, { t: "auto", on: true });
  assert(r3.autoSeats[0] === true, "开托管标记座位");
  assert(h.last("state")?.room?.autoSeats?.[0] === true, "托管状态广播给客户端");
  const autoAct = r3.autoNextAction();
  assert(autoAct?.seat === 0 && autoAct?.act?.type === "discard" && autoAct?.act?.tile === "z2",
    "托管自动打刚摸的牌", autoAct);
  r3.aiDueAt = 0; await r3.alarm();
  assert(r3.records.some((r: any) => r.seat === 0 && r.auto === true && r.action?.type === "discard"),
    "托管动作记录带 auto 标记");
  // 托管响应：能碰也自动过（不能胡时）
  eng3.st.hands[0] = ["d5","d5","d1","d2","d3","b1","b2","b3","b7","b8","b9","z1","z2"];
  eng3.st.pending = { tile: "d5", from: 1, kind: "discard", awaiting: [0], claimed: {}, deadline: Date.now() + 10000 };
  const autoClaim = r3.autoNextAction();
  assert(autoClaim?.seat === 0 && autoClaim?.act?.choice === null, "托管碰/杠自动过", autoClaim);
  // 手动操作自动取消托管
  eng3.st.pending = null; eng3.st.turn = 0; eng3.st.drew = true;
  eng3.st.hands[0] = ["d1","d2","d3","d4","d6","d7","b1","b2","b3","b6","b7","b8","z1","z2"];
  await send(r3, h, { t: "act", type: "discard", tile: "z2" });
  assert(r3.autoSeats[0] === false, "手动出牌自动取消托管");
}

// ---------- 房主离线代开/代管；新占座者不继承房主 ----------
{
  const { room: r4 } = makeRoom();
  const a = new FakeWS(); const b = new FakeWS(); const c = new FakeWS();
  for (const w of [a, b, c]) (r4.state as any).acceptWebSocket(w);
  await join(r4, a, "房主甲");
  await join(r4, b, "乙");
  await join(r4, c, "丙");
  assert(r4.hostSeat === 0 && r4.isHost(0) && !r4.isHost(1), "房主身份 seat+令牌双认");
  const hostToken = a.last("joined")?.token;
  // 房主大厅断线离座 → 新人占旧座不继承；乙可代管 AI、可代开
  a.close();
  await r4.webSocketClose(a as any);
  assert(r4.seats[0] === null && r4.hostSeat === 0 && !r4.hostOnline(), "房主离座保留身份、离线状态");
  const d = new FakeWS();
  (r4.state as any).acceptWebSocket(d);
  await join(r4, d, "新人");
  assert(d.last("joined")?.seat === 0 && !r4.isHost(0) &&
    d.last("lobby")?.room?.youAreHost === false, "新占房主旧座不继承房主");
  await send(r4, b, { t: "addai" });
  assert(r4.aiSeats.filter(Boolean).length === 1, "房主离线时真人可代管 AI");
  await send(r4, b, { t: "start" });
  assert(!!b.last("state")?.s, "房主离线时真人可代开");
  // 房主凭令牌回来恢复身份（局末新人离座后）；无令牌冒充固定名不恢复
  (r4.engine as any).st.phase = "over";
  d.close();
  await r4.webSocketClose(d as any);
  const fake = new FakeWS();
  (r4.state as any).acceptWebSocket(fake);
  await join(r4, fake, "东方不败");
  assert(fake.last("joined")?.seat === 0 && !r4.isHost(0), "无令牌占房主座不恢复房主身份");
  fake.close();
  await r4.webSocketClose(fake as any);
  const a2 = new FakeWS();
  (r4.state as any).acceptWebSocket(a2);
  await join(r4, a2, "", hostToken);
  assert(a2.last("joined")?.seat === 0 && r4.isHost(0), "房主凭令牌回来恢复房主身份");
  // 占座新人凭自己令牌重连不得夺房主：房主离座→新人占座→新人重连→仍非房主
  a2.close();
  await r4.webSocketClose(a2 as any);
  const e = new FakeWS();
  (r4.state as any).acceptWebSocket(e);
  await join(r4, e, "");
  const eToken = e.last("joined")?.token;
  assert(e.last("joined")?.seat === 0 && !r4.isHost(0), "新人占房主座非房主");
  const e2 = new FakeWS();
  (r4.state as any).acceptWebSocket(e2);
  await join(r4, e2, "", eToken);
  assert(e2.last("joined")?.seat === 0 && !r4.isHost(0), "占座新人凭自己令牌重连不夺房主");
}


// ---------- 掼蛋房间：建房选游戏 / 四人座 / AI+托管跑完一副 / 进贡还贡 / next ----------
{
  // 默认（不带 game）仍是卡五星，旧房兼容
  const { room: rDef } = makeRoom();
  const wDef = new FakeWS();
  (rDef.state as any).acceptWebSocket(wDef);
  await join(rDef, wDef, "");
  assert(rDef.gameKey === "kawuxing" && wDef.last("lobby")?.game === "kawuxing",
    "不带 game 建房默认卡五星");

  const { room: rg, storage: sg } = makeRoom();
  // 加入前查房间：未创建
  const info0 = await (await rg.fetch(new Request("http://x/api/info"))).json() as any;
  assert(info0.exists === false, "roominfo：新房号未创建", info0);
  const g0 = new FakeWS(); const g1 = new FakeWS();
  for (const w of [g0, g1]) (rg.state as any).acceptWebSocket(w);
  await send(rg, g0, { t: "join", token: "", game: "guandan" });
  assert(rg.gameKey === "guandan" && g0.last("joined")?.game === "guandan" &&
    g0.last("lobby")?.game === "guandan", "建房选掼蛋存 meta 并广播 game");
  const info1 = await (await rg.fetch(new Request("http://x/api/info"))).json() as any;
  assert(info1.exists === true && info1.game === "guandan", "roominfo：已建掼蛋房", info1);
  // 后来者带别的 game 不能改房
  await send(rg, g1, { t: "join", token: "", game: "kawuxing" });
  assert(rg.gameKey === "guandan" && g1.last("joined")?.seat === 1, "已建房间游戏不可改");
  // 三人不能开（掼蛋须四人），加两个 AI 凑满
  await send(rg, g0, { t: "start" });
  assert((g0.last("err")?.msg || "").includes("2/4"), "掼蛋三人以下不能开局");
  await send(rg, g0, { t: "addai" });
  await send(rg, g0, { t: "addai" });
  assert(rg.seats.every(Boolean) && rg.aiSeats.filter(Boolean).length === 2, "掼蛋房加 AI 凑满四人");
  await send(rg, g1, { t: "start" });
  assert((g1.last("err")?.msg || "").includes("房主"), "掼蛋非房主开局被拒");
  await send(rg, g0, { t: "start" });
  const gv = g0.last("state")?.s;
  assert(gv?.game === "guandan" && gv.phase === "playing" && gv.hand.length === 27 &&
    gv.turn === 0 && JSON.stringify(gv.active) === "[0,1,2,3]" &&
    g0.last("state")?.room?.game === "guandan" &&
    g0.last("state")?.room?.nextSittingOut === -1,
    "掼蛋开局：四人上场无轮空、房主领出、27 张", gv && { turn: gv.turn, phase: gv.phase });
  // 记录局中隔离：本副未结束时导出不含本副记录（防偷看手牌）
  const recDuring = await (await rg.fetch(new Request(
    "http://x/api/records?token=" + encodeURIComponent(rg.seatTokens[0] || "")))).text();
  assert(recDuring.trim() === "", "掼蛋局中记录导出为空", recDuring.slice(0, 80));
  // 房主按 hint 出牌；下一家非法出牌被拒
  const hintCards = gv.hint?.cards;
  assert(Array.isArray(hintCards) && hintCards.length >= 1, "领出 hint 给出建议", gv.hint);
  await send(rg, g0, { t: "act", type: "play", cards: hintCards, choice: gv.hint.choice ?? null });
  assert(g0.last("state")?.s?.hand.length === 27 - hintCards.length, "按 hint 出牌成功");
  const g1v = g1.last("state")?.s;
  await send(rg, g1, { t: "act", type: "play", cards: [g1v.hand[0], g1v.hand[0], g1v.hand[0]] });
  assert(!!g1.last("err")?.msg, "非法出牌被拒并回 error", g1.last("err"));
  // 两真人托管 + 两 AI，alarm 驱动跑完一副到 over（finished 仍 false）
  await send(rg, g0, { t: "auto", on: true });
  await send(rg, g1, { t: "auto", on: true });
  let steps = 0;
  while (g0.last("state")?.s?.phase === "playing" && steps < 3000) {
    rg.aiDueAt = 0;
    await rg.alarm();
    steps++;
  }
  const over = g0.last("state")?.s;
  assert(over?.phase === "over" && rg.engine?.finished() === false,
    `AI+托管跑完一副到 over（${steps} 步），整场未结束`, over?.phase);
  const ranks = [...(over.lastResult?.ranks ?? [])].sort();
  assert(JSON.stringify(ranks) === "[1,2,3,4]" || JSON.stringify(ranks) === "[1,2,4,4]",
    "结算名次合法（双下并列末游）", over.lastResult);
  assert(rg.records.some((r: any) => r.game === "guandan" && r.action?.type === "play" &&
    Array.isArray(r.action.cards)), "掼蛋记录含 cards（同格式）");
  // over 阶段：非房主 next 被拒、start 被拒提示 next、房主 next 开下一副
  await send(rg, g1, { t: "act", type: "next" });
  assert((g1.last("err")?.msg || "").includes("房主"), "非房主开下一副被拒");
  await send(rg, g0, { t: "start" });
  assert((g0.last("err")?.msg || "").includes("下一副"), "over 阶段 start 提示走 next");
  await send(rg, g0, { t: "act", type: "next" });
  let phase = g0.last("state")?.s?.phase;
  assert(phase === "tribute" || phase === "playing", "房主 next 开下一副（进贡或抗贡领出）", phase);
  // 进贡/还贡由 AI+托管自动完成到 playing（手动 next 已取消房主托管，重新打开）
  await send(rg, g0, { t: "auto", on: true });
  steps = 0;
  while ((phase === "tribute" || phase === "return") && steps < 50) {
    rg.aiDueAt = 0;
    await rg.alarm();
    phase = g0.last("state")?.s?.phase;
    steps++;
  }
  assert(phase === "playing", "进贡还贡自动完成进入出牌", phase);
  const recAfter = await (await rg.fetch(new Request(
    "http://x/api/records?token=" + encodeURIComponent(rg.seatTokens[0] || "")))).text();
  assert(recAfter.includes('"type":"play"') && recAfter.includes('"game":"guandan"'),
    "下一副开始后上一副记录可导出");

  // 强制房主（座0）单贡：关托管，摆 prev 名次后 next，手动进贡
  await send(rg, g0, { t: "auto", on: false });
  const gst: any = (rg.engine as any).st;
  let tributeView: any = null;
  for (let tries = 0; tries < 10 && !tributeView; tries++) {
    gst.phase = "over";
    gst.prevFirst = 1; gst.prevSecond = 2; gst.prevDoubleDown = false;
    gst.lastResult = { ...(gst.lastResult ?? {}), ranks: [4, 1, 2, 3] };
    gst.turnDeadline = Date.now() + 20000;
    await send(rg, g0, { t: "act", type: "next" });
    const v = g0.last("state")?.s;
    if (v?.phase === "tribute" && v.eligibleCards?.length) tributeView = v;
    // 抗贡（座0握两大王）则重摆再来
  }
  assert(!!tributeView, "强制单贡：房主 eligibleCards 非空", tributeView?.tribute);
  const ineligible = tributeView.hand.find((c: string) => !tributeView.eligibleCards.includes(c));
  await send(rg, g0, { t: "act", type: "tribute", cards: [ineligible] });
  assert(!!g0.last("err")?.msg, "进贡非最大牌被拒", g0.last("err"));
  await send(rg, g0, { t: "act", type: "tribute", cards: [tributeView.eligibleCards[0]] });
  assert(g0.last("state")?.s?.phase === "return", "手动进贡成功转还贡");
  steps = 0;
  while (g0.last("state")?.s?.phase === "return" && steps < 50) {
    rg.aiDueAt = 0;
    await rg.alarm();
    steps++;
  }
  const afterReturn = g0.last("state")?.s;
  assert(afterReturn?.phase === "playing" && afterReturn.turn === 0,
    "AI 还贡完成、进贡者领出", afterReturn && { phase: afterReturn.phase, turn: afterReturn.turn });
  assert(rg.records.some((r: any) => r.action?.type === "tribute" && Array.isArray(r.action.cards)),
    "进贡动作入记录");

  // 持久化恢复：新实例凭令牌接回，仍是掼蛋局
  const { room: rg2 } = makeRoom(sg);
  const g0b = new FakeWS();
  (rg2.state as any).acceptWebSocket(g0b);
  await send(rg2, g0b, { t: "join", token: rg.seatTokens[0] || "", game: "kawuxing" });
  assert(rg2.gameKey === "guandan" && g0b.last("joined")?.seat === 0 &&
    g0b.last("state")?.s?.game === "guandan", "DO 重启后掼蛋房恢复且令牌接回");
}


  // 房主离线时非房主可代开下一副
  {
    const { room: rh } = makeRoom();
    const h0 = new FakeWS(); const h1 = new FakeWS();
    for (const w of [h0, h1]) (rh.state as any).acceptWebSocket(w);
    await send(rh, h0, { t: "join", token: "", game: "guandan" });
    await send(rh, h1, { t: "join", token: "", game: "guandan" });
    await send(rh, h0, { t: "addai" });
    await send(rh, h0, { t: "addai" });
    await send(rh, h0, { t: "start" });
    await send(rh, h0, { t: "auto", on: true });
    await send(rh, h1, { t: "auto", on: true });
    let n = 0;
    while (h1.last("state")?.s?.phase === "playing" && n < 3000) {
      rh.aiDueAt = 0;
      await rh.alarm();
      n++;
    }
    assert(h1.last("state")?.s?.phase === "over", "代开测试：跑完一副到 over");
    h0.close();
    await rh.webSocketClose(h0 as any);
    assert(!rh.hostOnline() && rh.seats[0] !== null, "房主结算阶段断线保留座位、离线");
    await send(rh, h1, { t: "act", type: "next" });
    const np = h1.last("state")?.s?.phase;
    assert(np === "tribute" || np === "return" || np === "playing",
      "房主离线非房主代开下一副", np);
  }

// 显式退出房间（2027-01-01 Chao 实机：卡五星结算无退出按钮）：
// 大厅/结算释放座位与令牌；掼蛋副间 over 显式退出也释放（断线则保留）；
// 对局中退出保留座位与令牌可接回。
{
  const { room: rl } = makeRoom();
  const l0 = new FakeWS(); const l1 = new FakeWS();
  for (const w of [l0, l1]) (rl.state as any).acceptWebSocket(w);
  await send(rl, l0, { t: "join", token: "", game: "guandan" });
  await send(rl, l1, { t: "join", token: "", game: "guandan" });
  await send(rl, l0, { t: "addai" });
  await send(rl, l0, { t: "addai" });
  await send(rl, l0, { t: "start" });
  const tok1 = rl.seatTokens[1];
  await send(rl, l1, { t: "leave" });
  assert(rl.seats[1] !== null && rl.seatTokens[1] === tok1, "掼蛋对局中退出保留座位与令牌");
  // 托管跑完一副到 over，再显式退出 → 释放
  const l1b = new FakeWS();
  (rl.state as any).acceptWebSocket(l1b);
  await send(rl, l1b, { t: "join", token: tok1 || "", game: "guandan" });
  await send(rl, l0, { t: "auto", on: true });
  await send(rl, l1b, { t: "auto", on: true });
  let n = 0;
  while (l0.last("state")?.s?.phase === "playing" && n < 3000) {
    rl.aiDueAt = 0;
    await rl.alarm();
    n++;
  }
  assert(l0.last("state")?.s?.phase === "over", "退出测试：跑完一副到 over");
  await send(rl, l1b, { t: "leave" });
  assert(rl.seats[1] === null && rl.seatTokens[1] === null, "掼蛋结算显式退出释放座位与令牌");
  await send(rl, l0, { t: "leave" });
  assert(rl.seats[0] === null && rl.hostSeat === -1, "最后真人退出后房间重置（清 AI/房主）");
}
{
  // 卡五星大厅退出释放
  const { room: rk } = makeRoom();
  const k0 = new FakeWS();
  (rk.state as any).acceptWebSocket(k0);
  await send(rk, k0, { t: "join", token: "", game: "kawuxing" });
  assert(rk.seats[0] !== null, "卡五星大厅入座");
  await send(rk, k0, { t: "leave" });
  assert(rk.seats[0] === null && rk.seatTokens[0] === null && rk.hostSeat === -1,
    "卡五星大厅退出释放座位与令牌");
}

console.log("\n房间管理测试全部通过");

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

console.log("\n房间管理测试全部通过");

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
  JSON.stringify(room.seats) === JSON.stringify(["甲", "乙", "丙", "丁"]),
  "四人入座 0-3",
  room.seats
);
const tokens = ws.map((w) => w.last("joined")?.token);
assert(tokens.every(Boolean) && new Set(tokens).size === 4, "每人下发独立重连令牌");

// 第五人进不来
const ws5 = new FakeWS();
(room.state as any).acceptWebSocket(ws5);
await join(room, ws5, "戊");
assert(ws5.last("err")?.fatal === true && ws5.closedCode === 4002, "第五人被拒（房间已满）");

// 同名在线串号被拒；同一连接重复 join 不占新座
const wsDup = new FakeWS();
(room.state as any).acceptWebSocket(wsDup);
await join(room, wsDup, "甲");
assert(wsDup.last("err")?.fatal === true, "同名在线加入被拒");
await join(room, ws[0], "甲");
assert(room.seats.filter(Boolean).length === 4, "同一连接重复 join 不重复占座");

// 非庄家不能开局；庄家开局后四号位轮空
await send(room, ws[1], { t: "start" });
assert(!!ws[1].last("err"), "非庄家开局被拒");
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
const st1 = ws[0].last("state")?.s;
assert(st1 && st1.sittingOut === 0 && st1.dealer === 1, "第二局甲轮空乙坐庄", st1 && {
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

console.log("\n房间管理测试全部通过");

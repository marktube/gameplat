// RoomDO：通用游戏房间壳子
// - 一个房间 = 一个 Durable Object（按房间码 idFromName）
// - WebSocket hibernation：空闲连接不计费
// - 牌局状态持久化到 DO storage，DO 休眠/重启后自动恢复
// - 游戏本体通过 registry 注入，本文件不包含任何具体游戏规则
import { GAMES } from "./engine/registry.ts";
import type { GameEngine } from "./engine/types.ts";

interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
}

export class RoomDO {
  state: DurableObjectState;
  env: Env;
  loaded = false;
  gameKey = "kawuxing";
  seats: (string | null)[] = [null, null, null];
  engine: GameEngine | null = null;
  round = 0;
  points: number[] = [0, 0, 0];

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  // ---------- 状态加载 / 持久化 ----------

  async load() {
    const meta: any = (await this.state.storage.get("meta")) ?? null;
    if (meta) {
      this.gameKey = meta.game ?? "kawuxing";
      this.seats = meta.seats ?? [null, null, null];
      this.round = meta.round ?? 0;
      this.points = meta.points ?? [0, 0, 0];
    }
    const saved: any = await this.state.storage.get("engine");
    if (saved) {
      const f = GAMES[this.gameKey];
      if (f) {
        const st = saved.st ?? {};
        this.engine = f.create({
          names: saved.names ?? this.seats,
          points: st.points ?? this.points,
          round: st.round ?? this.round,
        });
        this.engine.load(saved);
      }
    }
    this.loaded = true;
  }

  async persist() {
    await this.state.storage.put("meta", {
      game: this.gameKey,
      seats: this.seats,
      round: this.round,
      points: this.points,
    });
    if (this.engine) {
      await this.state.storage.put("engine", this.engine.save());
    }
  }

  // ---------- WebSocket 入口 ----------

  async fetch(req: Request): Promise<Response> {
    if (!this.loaded) await this.load();
    if ((req.headers.get("Upgrade") ?? "").toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      (pair[1] as any).serializeAttachment({ seat: -1 });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return new Response("not found", { status: 404 });
  }

  attOf(ws: WebSocket): { seat: number } {
    const w = ws as any;
    let a: any = null;
    try {
      a = w.deserializeAttachment ? w.deserializeAttachment() : w.serializeAttachment();
    } catch {
      a = null;
    }
    return a && typeof a === "object" ? a : { seat: -1 };
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (!this.loaded) await this.load();
    let msg: any;
    try {
      msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
    } catch {
      return;
    }
    const seat = this.attOf(ws).seat;
    try {
      if (msg.t === "ping") {
        ws.send(JSON.stringify({ t: "pong" }));
        return;
      }
      if (msg.t === "join") {
        await this.join(ws, msg.name);
        return;
      }
      if (seat < 0) {
        this.sendErr(ws, "请先加入房间");
        return;
      }
      if (msg.t === "start") {
        await this.startGame(ws, seat);
        return;
      }
      if (msg.t === "act" && this.engine) {
        const r = this.engine.action(seat, {
          type: String(msg.type ?? ""),
          tile: msg.tile,
          choice: msg.choice ?? null,
        });
        if (!r.ok) {
          this.sendErr(ws, r.error ?? "动作无效");
          return;
        }
        await this.afterChange();
        return;
      }
      this.sendErr(ws, "未知消息");
    } catch (e: any) {
      this.sendErr(ws, e?.message ?? "服务器错误");
    }
  }

  async webSocketClose(ws: WebSocket) {
    if (!this.loaded) await this.load();
    const seat = this.attOf(ws).seat;
    // 大厅阶段断线释放座位；牌局中保留以便重连
    if (seat >= 0 && !this.engine && !this.hasLive(seat, ws)) {
      this.seats[seat] = null;
      await this.persist();
      this.broadcast();
    }
  }

  // ---------- 房间 / 牌局管理 ----------

  hasLive(seat: number, exclude?: WebSocket): boolean {
    return this.state.getWebSockets().some((w) => {
      if (exclude && w === exclude) return false;
      return this.attOf(w).seat === seat;
    });
  }

  async join(ws: WebSocket, name: string) {
    name = String(name ?? "").trim().slice(0, 12) || "玩家";
    // 同名重连：优先接管没有活连接的座位
    let seat = -1;
    for (let i = 0; i < this.seats.length; i++) {
      if (this.seats[i] === name && !this.hasLive(i, ws)) {
        seat = i;
        break;
      }
    }
    if (seat < 0) seat = this.seats.indexOf(null);
    if (seat < 0) {
      this.sendErr(ws, "房间已满（3 人）");
      return;
    }
    this.seats[seat] = name;
    (ws as any).serializeAttachment({ seat });
    await this.persist();
    this.broadcast();
  }

  async startGame(ws: WebSocket, seat: number) {
    const f = GAMES[this.gameKey];
    if (!f) {
      this.sendErr(ws, `未注册的游戏：${this.gameKey}`);
      return;
    }
    if (this.engine && !this.engine.finished()) {
      this.broadcast(); // 已在牌局中，重发状态
      return;
    }
    const joined = this.seats.filter((n) => n !== null).length;
    if (joined < f.minPlayers) {
      this.sendErr(ws, `人还没齐（${joined}/${f.minPlayers}）`);
      return;
    }
    // 只有下一局的庄家才能开局（首局庄家 = 座位1，之后按局数轮换）
    let nextRound = this.round;
    if (this.engine) {
      const saved: any = this.engine.save();
      this.points = (saved.st?.points ?? this.points).map((x: number) => x);
      nextRound = (saved.st?.round ?? this.round) + 1;
    }
    const nextDealer = ((nextRound % 3) + 3) % 3;
    if (seat !== nextDealer) {
      this.sendErr(ws, `只有庄家（${this.seats[nextDealer] || `座位${nextDealer + 1}`}）才能开局`);
      return;
    }
    this.round = nextRound;
    this.engine = f.create({
      names: [...this.seats],
      points: this.points,
      round: this.round,
    });
    await this.afterChange();
  }

  async afterChange() {
    await this.persist();
    // 响应超时闹钟
    if (this.engine && !this.engine.finished()) {
      const v: any = this.engine.view(null);
      const deadline = v.pendingDeadline || v.turnDeadline || 0;
      if (deadline) {
        await this.state.storage.setAlarm(Math.max(Date.now() + 1000, deadline));
      } else {
        await this.state.storage.deleteAlarm();
      }
    } else {
      await this.state.storage.deleteAlarm();
    }
    this.broadcast();
  }

  async alarm() {
    if (!this.loaded) await this.load();
    if (!this.engine) return;
    if (this.engine.onTimeout()) {
      await this.afterChange();
    }
  }

  // ---------- 广播 ----------

  broadcast() {
    for (const ws of this.state.getWebSockets()) {
      try {
        const seat = this.attOf(ws).seat;
        if (this.engine) {
          ws.send(JSON.stringify({ t: "state", s: this.engine.view(seat >= 0 ? seat : null) }));
        } else {
          ws.send(
            JSON.stringify({
              t: "lobby",
              game: this.gameKey,
              seats: this.seats,
              round: this.round,
              points: this.points,
              yourSeat: seat,
            })
          );
        }
      } catch {
        // 忽略单个连接的发送失败
      }
    }
  }

  sendErr(ws: WebSocket, msg: string) {
    try {
      ws.send(JSON.stringify({ t: "err", msg }));
    } catch {
      // ignore
    }
  }
}

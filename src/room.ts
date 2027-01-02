// RoomDO：通用游戏房间壳子
// - 一个房间 = 一个 Durable Object（按房间码 idFromName），四人房间
// - WebSocket hibernation：空闲连接不计费；座位靠 attachment + 重连令牌恢复
// - 牌局状态持久化到 DO storage，DO 休眠/重启后自动恢复
// - 游戏本体通过 registry 注入，本文件不包含任何具体游戏规则
//   （卡五星的"三人上场、赢者轮空"在这里决定每局 active 座位，规则细节在引擎里）
import { GAMES } from "./engine/registry.ts";
import type { GameEngine } from "./engine/types.ts";

interface Env {
  ROOM: DurableObjectNamespace;
  ASSETS: Fetcher;
}

const SEAT_COUNT = 4;
/** 四座固定名（东南西北，与出牌轮转/相对方位一致：下家=南、对家=西、上家=北） */
export const SEAT_NAMES = ["东方不败", "南宫问天", "西门吹雪", "北冥有鱼"];
const MAX_CONNECTIONS = 16;
const MAX_MESSAGE_BYTES = 4096;

/** 掼蛋单张牌力（AI 还贡选最小用）：大王17>小王16>级牌15>A14>...>2 */
function gdStrength(card: string, level: string): number {
  if (card === "RJ") return 17;
  if (card === "BJ") return 16;
  const r = card.slice(1);
  if (r === level) return 15;
  const order = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
  return order.indexOf(r) + 2;
}

function pad<T>(arr: any, fill: T): T[] {
  return Array.from({ length: SEAT_COUNT }, (_, i) => (Array.isArray(arr) ? arr[i] ?? fill : fill));
}

export class RoomDO {
  state: DurableObjectState;
  env: Env;
  loaded = false;
  loadPromise: Promise<void> | null = null;
  queue: Promise<unknown> = Promise.resolve();
  gameKey = "kawuxing";
  /** 房间是否已创建过（meta 落盘或有人入座）；旧房/已建房的游戏不可再改 */
  existed = false;
  seats: (string | null)[] = pad(null, null);
  seatTokens: (string | null)[] = pad(null, null);
  aiSeats: boolean[] = pad(null, false);
  /** 真人托管座位（服务端自动摸打/过碰/自动胡，手动操作自动取消） */
  autoSeats: boolean[] = pad(null, false);
  aiDueAt = 0;
  /** 房主座位（创建房间者）；-1 = 尚无房主。AI 永不为房主 */
  hostSeat = -1;
  /** 房主令牌：固定名公开可冒充，房主身份只认令牌（新占座者不继承） */
  hostToken: string | null = null;
  engine: GameEngine | null = null;
  /** 对局记录（供后续强化学习训练）：每步一条，含行动前全状态快照 */
  records: any[] = [];
  round = 0;
  points: number[] = pad(null, 0);

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  // ---------- 状态加载 / 持久化 ----------

  ensureLoaded(): Promise<void> {
    if (this.loaded) return Promise.resolve();
    if (!this.loadPromise) {
      this.loadPromise = this.load().catch((e) => {
        this.loadPromise = null;
        throw e;
      });
    }
    return this.loadPromise;
  }

  async load() {
    const meta: any = (await this.state.storage.get("meta")) ?? null;
    if (meta) {
      this.existed = true;
      this.gameKey = meta.game ?? "kawuxing";
      this.seats = pad(meta.seats, null);
      this.seatTokens = pad(meta.seatTokens, null);
      this.aiSeats = pad(meta.aiSeats, false).map(Boolean);
      this.autoSeats = pad(meta.autoSeats, false).map(Boolean);
      this.hostSeat = Number.isInteger(meta.hostSeat) ? meta.hostSeat : -1;
      this.hostToken = typeof meta.hostToken === "string" ? meta.hostToken : null;
      // 旧房间迁移：座位名统一改为固定名；无房主令牌时仅当旧 hostName 与房主座
      // 旧昵称一致才取该座令牌（占座新人不得继承；离座已清则身份不可恢复，他人可代开）
      const legacyHostOk = this.hostSeat >= 0 &&
        typeof meta.hostName === "string" && meta.hostName === this.seats[this.hostSeat];
      this.seats = this.seats.map((n, i) => (n !== null ? SEAT_NAMES[i] : null));
      if (this.hostSeat < 0) {
        const first = this.seats.findIndex((n, i) => n !== null && !this.aiSeats[i]);
        if (first >= 0) this.hostSeat = first;
      }
      if (!this.hostToken && this.hostSeat >= 0 && (legacyHostOk || !("hostName" in meta))) {
        this.hostToken = this.seatTokens[this.hostSeat] ?? null;
      }
      this.round = meta.round ?? 0;
      this.points = pad(meta.points, 0);
    }
    const savedRecords: any = await this.state.storage.get("records");
    if (Array.isArray(savedRecords)) this.records = savedRecords;
    const saved: any = await this.state.storage.get("engine");
    if (saved) {
      const f = GAMES[this.gameKey];
      if (f) {
        const st = saved.st ?? {};
        // 旧存档引擎名统一固定名（load 会用 saved.names 覆盖，先就地规范化）
        if (Array.isArray(saved.names)) {
          saved.names = pad(saved.names, null).map((n: any, i: number) => (n !== null ? SEAT_NAMES[i] : null));
        }
        this.engine = f.create({
          names: pad(saved.names ?? this.seats, null),
          points: pad(st.points ?? this.points, 0),
          round: st.round ?? st.deal ?? this.round,
          active: st.active,
          dealer: st.dealer,
        });
        this.engine.load(saved);
        // 旧存档迁移：后增字段缺省（discardLog/revealTing 等），防 view/出牌 TypeError
        const eng: any = this.engine;
        if (eng.st) {
          if (!Array.isArray(eng.st.discardLog)) eng.st.discardLog = [];
          if (!Array.isArray(eng.st.liang)) eng.st.liang = eng.st.hands.map(() => false);
          if (!Array.isArray(eng.st.lastWins)) eng.st.lastWins = [];
        }
        this.points = pad(st.points ?? this.points, 0);
        this.round = st.round ?? st.deal ?? this.round;
      }
    }
    this.loaded = true;
  }

  async persist() {
    let engineSave: unknown = null;
    if (this.engine) {
      engineSave = this.engine.save();
      const st: any = (engineSave as any)?.st ?? {};
      this.points = pad(st.points ?? this.points, 0);
      this.round = st.round ?? st.deal ?? this.round;
    }
    // meta 与 engine 单次批量写，避免中途失败造成两者状态分裂
    await this.state.storage.put({
      meta: {
        game: this.gameKey,
        seats: this.seats,
        seatTokens: this.seatTokens,
        aiSeats: this.aiSeats,
        autoSeats: this.autoSeats,
        hostSeat: this.hostSeat,
        hostToken: this.hostToken,
        round: this.round,
        points: this.points,
      },
      ...(this.engine ? { engine: engineSave } : {}),
      records: this.records,
    });
  }

  /** 所有写操作串行执行，避免 join/start/act/alarm 在 await 间隙交错 */
  enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.then(
      () => undefined,
      () => undefined
    );
    return p;
  }

  // ---------- WebSocket 入口 ----------

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/api/info") {
      await this.ensureLoaded();
      return Response.json({ exists: this.existed, game: this.gameKey });
    }
    if (url.pathname === "/api/records") {
      // 导出对局记录 JSONL：须持座位令牌，且只给已结束的局（防局中偷看手牌）
      await this.ensureLoaded();
      const token = url.searchParams.get("token") ?? "";
      if (!token || !this.seatTokens.includes(token)) {
        return new Response("bad token", { status: 403 });
      }
      const finished = !this.engine || this.engine.finished();
      const rows = this.records.filter(
        (r) => finished || r.round < this.round
      );
      return new Response(rows.map((r) => JSON.stringify(r)).join("\n") + "\n", {
        headers: {
          "Content-Type": "application/x-ndjson; charset=utf-8",
          "Content-Disposition": 'attachment; filename="gameplat-records.jsonl"',
          "Cache-Control": "no-store",
        },
      });
    }
    if ((req.headers.get("Upgrade") ?? "").toLowerCase() === "websocket") {
      const sockets = this.state.getWebSockets();
      if (sockets.length >= MAX_CONNECTIONS) {
        // 满员时踢最旧的未入座连接，防止未入座连接占满槽位锁死房间
        const unseated = sockets.find((w) => this.attOf(w).seat < 0);
        if (!unseated) return new Response("room connection limit", { status: 429 });
        try { unseated.close(4003, "connection limit"); } catch {}
      }
      const pair = new WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      (pair[1] as any).serializeAttachment({ seat: -1 });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    return new Response("not found", { status: 404 });
  }

  attOf(ws: WebSocket): { seat: number } {
    try {
      const a = (ws as any).deserializeAttachment?.();
      return a && typeof a === "object" && Number.isInteger(a.seat) ? a : { seat: -1 };
    } catch {
      return { seat: -1 };
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    return this.enqueue(async () => {
      try {
        await this.ensureLoaded();
        const size = typeof message === "string" ? message.length : message.byteLength;
        if (size > MAX_MESSAGE_BYTES) {
          this.sendErr(ws, "消息过大");
          return;
        }
        let msg: any;
        try {
          msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message));
        } catch {
          return;
        }
        if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.t !== "string") return;
        const seat = this.attOf(ws).seat;
        // 单连接消息限流：10 秒内最多 60 条（正常打牌远低于此），超限断开
        const att: any = (ws as any).deserializeAttachment?.() ?? { seat };
        const nowMs = Date.now();
        const times: number[] = Array.isArray(att.msgTimes)
          ? att.msgTimes.filter((t: number) => nowMs - t < 10000) : [];
        times.push(nowMs);
        if (times.length > 60) {
          try { ws.close(4003, "rate limit"); } catch {}
          return;
        }
        (ws as any).serializeAttachment({ ...att, seat, msgTimes: times });
        if (msg.t === "ping") {
          ws.send(JSON.stringify({ t: "pong" }));
          return;
        }
        if (msg.t === "join") {
          await this.join(ws, msg.token, msg.game);
          return;
        }
        if (seat < 0) {
          this.sendErr(ws, "请先加入房间");
          return;
        }
        if (msg.t === "leave") {
          await this.leaveRoom(ws, seat);
          return;
        }
        if (msg.t === "addai" || msg.t === "removeai") {
          await this.manageAi(ws, seat, msg.t === "addai");
          return;
        }
        if (msg.t === "auto") {
          if (this.aiSeats[seat]) { this.sendErr(ws, "AI 座位无需托管"); return; }
          this.autoSeats[seat] = msg.on === true;
          await this.afterChange();
          return;
        }
        if (msg.t === "start") {
          await this.startGame(ws, seat);
          return;
        }
        if (msg.t === "act") {
          if (!this.engine) {
            this.sendErr(ws, "牌局还没开始");
            return;
          }
          const type = typeof msg.type === "string" ? msg.type.slice(0, 16) : "";
          const tile = typeof msg.tile === "string" ? msg.tile.slice(0, 4) : undefined;
          // choice: 卡五星 hu/peng/gang，掼蛋逢人配配点（多张逗号分隔）；引擎各自校验
          const choice = typeof msg.choice === "string" ? msg.choice.slice(0, 32) : null;
          const cards = Array.isArray(msg.cards)
            ? msg.cards.filter((c: unknown) => typeof c === "string").slice(0, 27).map((c: string) => c.slice(0, 4))
            : undefined;
          const amount = typeof msg.amount === "number" && Number.isFinite(msg.amount) ? msg.amount : undefined;
          const phaseNow = (this.engine.view(null) as any)?.phase;
          if (this.gameKey === "guandan" && type === "next" &&
              (phaseNow === "over" || phaseNow === "matchOver") &&
              !this.isHost(seat) && this.hostOnline()) {
            this.sendErr(ws, `只有房主（${this.hostLabel()}）才能开下一副`);
            return;
          }
          const before = this.snapshot();
          const r = this.engine.action(seat, { type, tile, choice, cards, amount });
          if (!r.ok) {
            this.sendErr(ws, r.error ?? "动作无效");
            return;
          }
          this.autoSeats[seat] = false; // 手动操作成功才取消托管（无效点击不误清）
          this.recordAction(seat, { type, tile: tile ?? null, choice, cards: cards ?? null, amount: amount ?? null }, before);
          await this.afterChange();
          return;
        }
        this.sendErr(ws, "未知消息");
      } catch (e) {
        console.error("webSocketMessage failed", e);
        this.sendErr(ws, "服务器错误，请重试");
      }
    });
  }

  async webSocketClose(ws: WebSocket) {
    return this.enqueue(() => this.handleDisconnect(ws));
  }

  async webSocketError(ws: WebSocket) {
    return this.enqueue(() => this.handleDisconnect(ws));
  }

  // 释放座位与令牌；无真人在座（全空或仅剩 AI）则房间重置：
  // 清 AI、重置房主，新房间首位真人即房主
  async releaseSeat(seat: number) {
    this.seats[seat] = null;
    this.seatTokens[seat] = null;
    this.aiSeats[seat] = false;
    this.autoSeats[seat] = false;
    if (this.seats.every((n, i) => n === null || this.aiSeats[i])) {
      for (let i = 0; i < SEAT_COUNT; i++) {
        if (this.aiSeats[i]) {
          this.seats[i] = null; this.seatTokens[i] = null;
          this.aiSeats[i] = false; this.autoSeats[i] = false;
        }
      }
      this.hostSeat = -1; this.hostToken = null;
    }
    await this.persist();
    this.broadcast();
  }

  async handleDisconnect(ws: WebSocket) {
    await this.ensureLoaded();
    const seat = this.attOf(ws).seat;
    // 大厅或一局结束时断线释放座位；牌局进行中保留座位与令牌以便重连
    if (seat >= 0 && !this.hasLive(seat, ws) && (!this.engine || this.engine.finished())) {
      await this.releaseSeat(seat);
    }
  }

  // 显式退出房间（退出按钮）：大厅/结算（卡五星 over、掼蛋 over/matchOver）
  // 释放座位与令牌；牌局进行中只断开、保留座位与令牌，凭房间号可接回。
  // 掼蛋副间结算 finished()=false，故显式退出比直接关页多释放一步，
  // 避免座位被已离开的人长期占住。
  async leaveRoom(ws: WebSocket, seat: number) {
    const phase = this.engine ? (this.engine.view(null) as any)?.phase : null;
    const settled = !this.engine || this.engine.finished() ||
      phase === "over" || phase === "matchOver";
    if (seat >= 0 && settled && !this.aiSeats[seat]) {
      await this.releaseSeat(seat);
    }
    try { ws.close(4000, "leave"); } catch {}
  }

  // ---------- 房间 / 牌局管理 ----------

  hasLive(seat: number, exclude?: WebSocket): boolean {
    return this.state.getWebSockets().some((w) => {
      if (exclude && w === exclude) return false;
      const rs = (w as any).readyState;
      if (rs !== undefined && rs !== 1) return false;
      return this.attOf(w).seat === seat;
    });
  }

  async join(ws: WebSocket, rawToken: unknown, rawGame?: unknown) {
    const token = typeof rawToken === "string" ? rawToken.slice(0, 64) : "";
    // 建房选游戏：只有从未有人进过的房间采纳 join 带来的 game 并随 meta 落盘；
    // 已建房间（含旧卡五星房，meta 无 game 时默认 kawuxing）游戏不可改，
    // 客户端凭 joined/lobby 里的 game 路由到正确牌桌。
    if (!this.existed && typeof rawGame === "string" && GAMES[rawGame]) {
      this.gameKey = rawGame;
    }

    // 同一连接重复 join：不重复占座
    const current = this.attOf(ws).seat;
    if (current >= 0 && this.seats[current] !== null) {
      this.sendJoined(ws, current);
      this.sendStateTo(ws);
      return;
    }

    let seat = -1;
    let returning = false; // 凭令牌回原座（托管状态保留）
    // 1) 座位令牌验身：接管原座位（换设备/切网重连），踢掉旧连接。
    //    固定名公开，不再作身份判断（防凭名字冒充接管看手牌）。
    if (token) {
      const idx = this.seatTokens.indexOf(token);
      if (idx >= 0 && this.seats[idx] !== null && !this.aiSeats[idx]) {
        seat = idx;
        returning = true;
      }
    }
    // 2) 房主令牌：大厅离座后座位令牌已清，凭房主令牌回房恢复房主身份
    //    （原座空着回原座；已被新人占则坐空位，房主身份随人走）
    const isReturningHost = !!token && !!this.hostToken && token === this.hostToken;
    if (seat < 0 && isReturningHost) {
      seat = this.seats[this.hostSeat] === null ? this.hostSeat : this.seats.indexOf(null);
    }
    // 3) 新玩家占空位
    if (seat < 0) seat = this.seats.indexOf(null);
    if (seat < 0) {
      this.sendErr(ws, "房间已满（4 人）", true);
      try {
        ws.close(4002, "room full");
      } catch {}
      return;
    }

    for (const w of this.state.getWebSockets()) {
      if (w !== ws && this.attOf(w).seat === seat) {
        try {
          w.close(4001, "replaced by reconnect");
        } catch {}
      }
    }
    if (!returning) this.autoSeats[seat] = false; // 新入座者不继承托管
    this.seats[seat] = SEAT_NAMES[seat];
    this.aiSeats[seat] = false;
    this.seatTokens[seat] = crypto.randomUUID();
    // 首位真人入座即房主（创建房间者）；房主凭令牌回来时同步新令牌
    if (this.hostSeat < 0) {
      this.hostSeat = seat;
      this.hostToken = this.seatTokens[seat];
    } else if (isReturningHost) {
      this.hostSeat = seat;
      this.hostToken = this.seatTokens[seat];
    }
    (ws as any).serializeAttachment({ seat });
    this.existed = true;
    await this.persist();
    this.sendJoined(ws, seat);
    this.broadcast();
  }

  sendJoined(ws: WebSocket, seat: number) {
    try {
      ws.send(JSON.stringify({ t: "joined", seat, token: this.seatTokens[seat], game: this.gameKey }));
    } catch {}
  }

  /**
   * 下一局的轮空/上场/庄家安排：
   * - 四人齐：三人上场；上一局赢者轮空，流局则轮空者不变，首局四号位轮空
   * - 只有三人：全员上场，无人轮空
   * - 庄家按座位顺序轮换到下一位上场玩家
   */
  /** seat 是否房主本人（座位+令牌双认，新占座者不算） */
  isHost(seat: number): boolean {
    return seat >= 0 && seat === this.hostSeat && !this.aiSeats[seat] &&
      !!this.hostToken && this.seatTokens[seat] === this.hostToken;
  }

  /** 房主固定名（广播/报错用） */
  hostLabel(): string {
    return this.hostSeat >= 0 ? SEAT_NAMES[this.hostSeat] : "房主";
  }

  /** 房主是否在线（在座且有活连接） */
  hostOnline(): boolean {
    return this.isHost(this.hostSeat) && this.hasLive(this.hostSeat);
  }

  startInfo() {
    const occupied = this.seats
      .map((n, i) => (n !== null ? i : -1))
      .filter((i) => i >= 0);
    const prev: any = this.engine ? (this.engine.save() as any)?.st : null;
    if (this.gameKey === "guandan") {
      // 掼蛋恒四座上场、无轮空；首副由房主座领出（房主座空/AI 时取首个在座者）
      const dealer = occupied.includes(this.hostSeat) ? this.hostSeat : (occupied[0] ?? -1);
      return {
        occupied,
        nextRound: this.engine ? (prev?.deal ?? this.round) + 1 : this.round,
        sittingOut: -1,
        activeNext: [0, 1, 2, 3],
        dealer,
        dealerOnline: dealer >= 0 && !this.aiSeats[dealer] && this.hasLive(dealer),
        canStart: occupied.length === SEAT_COUNT,
      };
    }
    const nextRound = this.engine ? (prev?.round ?? this.round) + 1 : this.round;
    let sittingOut = -1;
    if (occupied.length === SEAT_COUNT) {
      const prevSitter = Number.isInteger(prev?.nextSittingOut) && prev.nextSittingOut >= 0
        ? prev.nextSittingOut
        : prev?.lastWin?.seat;
      if (Number.isInteger(prevSitter) && occupied.includes(prevSitter)) {
        sittingOut = prevSitter;
      } else if (Array.isArray(prev?.active)) {
        sittingOut = occupied.find((s) => !prev.active.includes(s)) ?? occupied[SEAT_COUNT - 1];
      } else {
        sittingOut = occupied[SEAT_COUNT - 1];
      }
    }
    const activeNext = occupied.filter((s) => s !== sittingOut);
    let dealer = activeNext[0] ?? -1;
    if (prev && Number.isInteger(prev.dealer) && activeNext.length > 0) {
      dealer = activeNext.find((s) => s > prev.dealer) ?? activeNext[0];
    }
    return {
      occupied,
      nextRound,
      sittingOut,
      activeNext,
      dealer,
      dealerOnline: dealer >= 0 && !this.aiSeats[dealer] && this.hasLive(dealer),
      canStart: occupied.length >= 3,
    };
  }

  async startGame(ws: WebSocket, seat: number) {
    const f = GAMES[this.gameKey];
    if (!f) {
      this.sendErr(ws, `未注册的游戏：${this.gameKey}`);
      return;
    }
    if (this.engine && !this.engine.finished()) {
      // 掼蛋本副结算（over）不等于整场结束：下一副走 act next，不走 start
      if (this.gameKey === "guandan" && (this.engine.view(null) as any)?.phase === "over") {
        this.sendErr(ws, "本副已结束，请点「下一副」");
      } else {
        this.sendStateTo(ws); // 已在牌局中，只给请求者重发状态
      }
      return;
    }
    const info = this.startInfo();
    if (!info.canStart) {
      const need = this.gameKey === "guandan" ? SEAT_COUNT : 3;
      this.sendErr(ws, `人还没齐（${info.occupied.length}/${need}）`);
      return;
    }
    // 房主开局（庄家只决定先手/轮空）；房主离线/离座时其他真人可代开，避免卡死。
    // 房主本局轮空也可开局。
    if (!this.isHost(seat) && this.hostOnline()) {
      this.sendErr(ws, `只有房主（${this.hostLabel()}）才能开局`);
      return;
    }
    if (this.aiSeats[seat]) {
      this.sendErr(ws, "AI 不能开局");
      return;
    }
    this.autoSeats[seat] = false; // 手动开局成功才取消托管（被拒不误清）
    this.round = info.nextRound;
    this.engine = f.create({
      names: [...this.seats],
      points: [...this.points],
      round: this.round,
      active: info.activeNext,
      dealer: info.dealer,
    });
    // 开局记录含完整牌墙顺序，可精确复现整局
    const st: any = (this.engine.save() as any)?.st;
    this.recordAction(seat, { type: "start", seats: [...this.seats],
      aiSeats: [...this.aiSeats], wall: st?.wall ?? st?.deckOrder ?? [] }, this.snapshot());
    await this.afterChange();
  }

  // ---------- 简单 AI（拿什么打什么，胡牌自动判定） ----------
  // 加入/移除 AI 限房主操作；房主离线时任一真人可代管（与代开一致），避免卡死

  async manageAi(ws: WebSocket, seat: number, add: boolean) {
    if (this.engine && !this.engine.finished()) {
      this.sendErr(ws, "牌局进行中不能调整 AI，下一局开始前再改");
      return;
    }
    if (this.aiSeats[seat]) {
      this.sendErr(ws, "AI 不能管理 AI");
      return;
    }
    if (!this.isHost(seat) && this.hostOnline()) {
      this.sendErr(ws, `只有房主（${this.hostLabel()}）才能加入/移除 AI`);
      return;
    }
    if (add) {
      const empty = this.seats.indexOf(null);
      if (empty < 0) {
        this.sendErr(ws, "房间已满，没有空位给 AI");
        return;
      }
      this.seats[empty] = SEAT_NAMES[empty]; // AI 亦用座位固定名，靠 AI 徽章区分
      this.aiSeats[empty] = true;
      this.autoSeats[empty] = false;
      this.seatTokens[empty] = null;
    } else {
      const idx = this.aiSeats.lastIndexOf(true);
      if (idx < 0) {
        this.sendErr(ws, "房间里没有 AI");
        return;
      }
      this.seats[idx] = null;
      this.aiSeats[idx] = false;
      this.autoSeats[idx] = false;
      this.seatTokens[idx] = null;
    }
    await this.persist();
    this.broadcast();
  }

  aiNextAction(): { seat: number; act: any } | null {
    return this.autoNextAction(true);
  }

  /** 当前需要自动行动（AI 或托管真人）的座位与动作；没有则 null。
   *  策略：能胡自动胡，碰/杠自动过；自己回合打刚摸的牌，
   *  若打摸牌会破坏听牌而有其它打法能保持听口，则打保持听口的那张。 */
  autoNextAction(aiOnly = false): { seat: number; act: any } | null {
    if (!this.engine || this.engine.finished()) return null;
    if (this.gameKey === "guandan") return this.guandanAutoAction(aiOnly);
    for (let seat = 0; seat < SEAT_COUNT; seat++) {
      const isAi = this.aiSeats[seat];
      if ((!isAi && (aiOnly || !this.autoSeats[seat])) || this.seats[seat] === null) continue;
      const v: any = this.engine.view(seat);
      if (v.phase !== "playing") continue;
      // 响应阶段：能胡自动胡，否则过（不碰不杠）
      if (v.pending && Array.isArray(v.pending.myOptions) && v.pending.myOptions.length > 0) {
        return {
          seat,
          act: { type: "claim", choice: v.pending.myOptions.includes("hu") ? "hu" : null },
        };
      }
      // 自己回合：能自摸自动胡，否则拿什么打什么（打出刚摸的牌；无摸牌则打手牌第一张）
      if (!v.pending && v.turn === seat) {
        if (v.selfOptions?.canHu) return { seat, act: { type: "hu" } };
        const keepTing: string[] = v.selfOptions?.canLiangTiles ?? [];
        const tile = (v.drawnTile && (keepTing.length === 0 || keepTing.includes(v.drawnTile))
          ? v.drawnTile
          : keepTing[0]) || v.drawnTile || (Array.isArray(v.hand) ? v.hand[0] : null);
        if (tile) return { seat, act: { type: "discard", tile } };
      }
    }
    return null;
  }

  /** 掼蛋简单 AI/托管：跟牌用引擎 hint（最小合法，压不过 hint=null 则过），
   *  领出 hint 为最小单张/整手成型；进贡取 eligibleCards 最大牌（引擎已限定），
   *  还贡取 eligibleCards 中最小的一张。结算 over 不自动开下一副
   *  （房主点 next 或 20s 超时自动开，见引擎 onTimeout）。 */
  guandanAutoAction(aiOnly = false): { seat: number; act: any } | null {
    if (!this.engine) return null;
    for (let seat = 0; seat < SEAT_COUNT; seat++) {
      const isAi = this.aiSeats[seat];
      if ((!isAi && (aiOnly || !this.autoSeats[seat])) || this.seats[seat] === null) continue;
      const v: any = this.engine.view(seat);
      if (v.phase === "tribute" || v.phase === "return") {
        const cands: string[] = Array.isArray(v.eligibleCards) ? v.eligibleCards : [];
        if (cands.length === 0) continue;
        const card = v.phase === "tribute"
          ? cands[0]
          : [...cands].sort((a, b) => gdStrength(a, v.level) - gdStrength(b, v.level))[0];
        return { seat, act: { type: v.phase, cards: [card] } };
      }
      if (v.phase === "playing" && v.myTurn) {
        if (v.hint && Array.isArray(v.hint.cards) && v.hint.cards.length > 0) {
          return { seat, act: { type: "play", cards: v.hint.cards, choice: v.hint.choice ?? null } };
        }
        if (v.canPass) return { seat, act: { type: "pass" } };
      }
    }
    return null;
  }

  /** 行动前全状态快照（RL 训练用，含所有手牌；导出只给已结束的局） */
  snapshot(): any {
    const st: any = (this.engine?.save() as any)?.st;
    if (!st) return null;
    return {
      phase: st.phase, dealer: st.dealer, active: st.active, turn: st.turn,
      hands: st.hands, melds: st.melds, discards: st.discards,
      // 掼蛋字段（卡五星存档无此键，JSON 导出时自动省略）
      level: st.level, levelsIdx: st.levelsIdx, dealerTeam: st.dealerTeam,
      lastPlay: st.lastPlay, trick: st.trick, tribute: st.tribute,
      ranks: st.ranks, finishOrder: st.finishOrder, played: st.played,
      liang: Array.isArray(st.liang) ? st.liang : [false, false, false, false],
      wallCount: Array.isArray(st.wall) ? st.wall.length : 0,
      points: st.points,
      pending: st.pending
        ? { tile: st.pending.tile, from: st.pending.from, kind: st.pending.kind,
            awaiting: st.pending.awaiting, claimed: st.pending.claimed }
        : null,
    };
  }

  recordAction(seat: number, action: any, before: any) {
    const st: any = (this.engine?.save() as any)?.st;
    // 深拷贝：快照引用引擎内部数组，后续摸打会把记录改掉
    action = structuredClone(action);
    before = before ? structuredClone(before) : null;
    this.records.push({
      v: 1, ts: Date.now(), game: this.gameKey,
      round: st?.round ?? st?.deal ?? this.round,
      seat, name: seat >= 0 ? this.seats[seat] : null,
      ai: seat >= 0 ? !!this.aiSeats[seat] : false,
      auto: seat >= 0 ? !!this.autoSeats[seat] : false,
      action, before,
      after: st ? structuredClone({ phase: st.phase, turn: st.turn, points: st.points,
                    lastWins: st.lastWins ?? [], nextSittingOut: st.nextSittingOut ?? -1,
                    ...(st.level !== undefined
                      ? { level: st.level, levelsIdx: st.levelsIdx, lastResult: st.lastResult ?? null }
                      : {}) }) : null,
    });
    // 上限约 4000 步（几十局），超限按整局丢弃最旧记录
    while (this.records.length > 4000) {
      const oldestRound = this.records[0].round;
      const idx = this.records.findIndex((r) => r.round !== oldestRound);
      this.records.splice(0, idx > 0 ? idx : this.records.length - 4000);
    }
  }

  async afterChange() {
    await this.persist();
    // AI 有待办动作时稍等片刻再动，给真人看清牌局的时间
    this.aiDueAt = this.autoNextAction() ? Date.now() + 800 : 0;
    await this.scheduleAlarm();
    this.broadcast();
  }

  async scheduleAlarm() {
    if (this.engine && !this.engine.finished()) {
      const v: any = this.engine.view(null);
      const deadline = v.pendingDeadline || v.turnDeadline || 0;
      const times = [deadline, this.aiDueAt].filter((t) => t > 0);
      if (times.length > 0) {
        await this.state.storage.setAlarm(Math.max(Date.now() + 200, Math.min(...times)));
        return;
      }
    }
    await this.state.storage.deleteAlarm();
  }

  async alarm() {
    return this.enqueue(async () => {
      await this.ensureLoaded();
      if (!this.engine || this.engine.finished()) return;
      const ai = this.autoNextAction();
      if (ai && Date.now() >= this.aiDueAt) {
        const before = this.snapshot();
        const r = this.engine.action(ai.seat, ai.act);
        if (r.ok) {
          this.recordAction(ai.seat, ai.act, before);
          await this.afterChange();
        } else {
          // AI 动作意外失败：停掉 AI 重试，只留回合超时兜底，避免 800ms 死循环饿死 onTimeout
          console.error("auto action failed", ai, r.error);
          this.aiDueAt = 0;
          await this.persist();
          await this.scheduleAlarm();
          this.broadcast();
        }
        return;
      }
      const beforeTimeout = this.snapshot();
      if (this.engine.onTimeout()) {
        this.recordAction(-1, { type: "timeout" }, beforeTimeout);
        await this.afterChange();
      } else {
        // 闹钟提前触发：按真实期限重设
        await this.scheduleAlarm();
      }
    });
  }

  // ---------- 广播 ----------

  roomInfoFor(seat: number) {
    const info = this.startInfo();
    return {
      game: this.gameKey,
      seats: this.seats, aiSeats: this.aiSeats, autoSeats: this.autoSeats, points: this.points,
      nextDealer: info.dealer, nextSittingOut: info.sittingOut,
      activeNext: info.activeNext, dealerOnline: info.dealerOnline,
      canStart: info.canStart,
      hostSeat: this.hostSeat, hostPresent: this.isHost(this.hostSeat),
      hostOnline: this.hostOnline(), youAreHost: this.isHost(seat),
    };
  }

  sendStateTo(ws: WebSocket) {
    const seat = this.attOf(ws).seat;
    if (seat < 0) return;
    const room = this.roomInfoFor(seat);
    try {
      ws.send(JSON.stringify(this.engine
        ? { t: "state", s: this.engine.view(seat), room }
        : { t: "lobby", game: this.gameKey, seats: this.seats,
            round: this.round, points: this.points, yourSeat: seat, room }));
    } catch {}
  }

  broadcast() {
    for (const ws of this.state.getWebSockets()) {
      const seat = this.attOf(ws).seat;
      if (seat < 0) continue; // 未入座连接不收牌局状态
      const room = this.roomInfoFor(seat);
      try {
        if (this.engine) {
          ws.send(
            JSON.stringify({ t: "state", s: this.engine.view(seat), room })
          );
        } else {
          ws.send(
            JSON.stringify({
              t: "lobby",
              game: this.gameKey,
              seats: this.seats,
              round: this.round,
              points: this.points,
              yourSeat: seat,
              room,
            })
          );
        }
      } catch {
        try {
          ws.close(1011, "send failed");
        } catch {}
      }
    }
  }

  sendErr(ws: WebSocket, msg: string, fatal = false) {
    try {
      ws.send(JSON.stringify({ t: "err", msg, fatal }));
    } catch {}
  }
}

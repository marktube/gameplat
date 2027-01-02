/**
 * 卡五星 RL 环境服务 v8（stdio JSON-RPC，行协议）
 *
 * 修复历史（见审查报告 P0）：
 * - P0-1 动作映射：学习方只发离散动作 id，claim 窗口/discard 回合的语义
 *   由本侧根据引擎状态正确转换（ hu/杠/碰 -> claim/choice，摸牌回合 -> 自摸/暗杠/补杠 ）
 * - P0-4 种子：同时接管 Math.random 与 crypto.getRandomValues（引擎洗牌用 crypto）
 * - P0-5 庄家轮换：reset 接受 round/dealerSeat/learnerSeat
 * - P0-6 路径（仓库布局 ../src）、ESM import、TSX 路径交由启动方、实例 LRU 防泄漏
 *
 * 协议：
 *   → {"cmd":"reset","seed":123,"round":0,"learnerSeat":0}
 *   ← {"ok":true,"gameId":N,"obs":view(learnerSeat),"legalMask":[38],"reward":0,"done":false,"info":{}}
 *   → {"cmd":"step","gameId":N,"action":17}
 *   ← 同上（done 时 info 含 game_result/all_points/win_fans）
 *   → {"cmd":"ping"}
 *
 * 动作空间（46）：0-20 打牌(t)，21 胡，22 暗杠，23 补杠，24 过，25-45 明牌(t)
 *   合法性由 legalMask 给出；claim 窗口内 21/22/23 自动转为 claim/choice
 */
import { kawuxingFactory } from "../src/engine/kawuxing/engine.ts";
import { buildFlatObs, OBS_DIM } from "./env-runner-obs.ts";

// side-channel：buildFlatObs 计算向听后写入（避免二次计算）
let lastShanten = 0;
// @ts-ignore node 内置模块类型未安装（运行时由 tsx/node 提供）
import readline from "node:readline";

const TILE_IDS: string[] = [];
for (let n = 1; n <= 9; n++) TILE_IDS.push(`d${n}`);
for (let n = 1; n <= 9; n++) TILE_IDS.push(`b${n}`);
TILE_IDS.push("z1", "z2", "z3"); // 18-20
const TILE_INDEX: Record<string, number> = {};
TILE_IDS.forEach((t, i) => (TILE_INDEX[t] = i));

const A_HU = 21, A_ANGANG = 22, A_BUGANG = 23, A_PASS = 24, A_LIANG0 = 25;
const ACTION_DIM = 46;

// ---------- 可注入随机源（种子同时接管 Math.random 与 crypto） ----------
let rngState = 1;
function srand(seed: number) { rngState = (seed >>> 0) || 1; }
function rand(): number {
  rngState ^= rngState << 13; rngState >>>= 0;
  rngState ^= rngState >>> 17;
  rngState ^= rngState << 5; rngState >>>= 0;
  return rngState / 4294967296;
}
const origRandom = Math.random;
// @ts-ignore
const origCryptoGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
function installSeededRng() {
  Math.random = rand;
  const fakeCrypto: any = {
    getRandomValues(buf: Uint32Array | Uint8Array) {
      // 复用同一 xorshift 流，按 buffer 元素个数填充
      const bytesPer = buf instanceof Uint32Array ? 4 : 1;
      for (let i = 0; i < buf.length; i++) {
        if (bytesPer === 4) (buf as Uint32Array)[i] = Math.floor(rand() * 4294967296) >>> 0;
        else (buf as Uint8Array)[i] = Math.floor(rand() * 256);
      }
      return buf;
    },
  } as Crypto;
  try {
    // @ts-ignore Node22 globalThis.crypto 为只读 getter，运行时可 defineProperty 覆写
    Object.defineProperty(globalThis, "crypto", { value: fakeCrypto, configurable: true });
  } catch { /* 某些运行时不允许覆写，退化为仅 Math.random 接管 */ }
}
function restoreRng() {
  Math.random = origRandom;
  try {
    // @ts-ignore 同上
    Object.defineProperty(globalThis, "crypto", { value: {
      getRandomValues: origCryptoGetRandomValues,
    }, configurable: true });
  } catch { /* ignore */ }
}


// base64 二进制帧（Float32 obs / Uint8 mask），替代 JSON 数组（解析提速 1.2-1.5x）
// @ts-ignore node Buffer 运行时可用（types 未装）
function f32ToB64(arr: number[] | Float32Array): string {
  const f = arr instanceof Float32Array ? arr : Float32Array.from(arr);
  // @ts-ignore
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength).toString("base64");
}
// @ts-ignore
function u8ToB64(arr: number[]): string {
  // @ts-ignore
  return Buffer.from(Uint8Array.from(arr)).toString("base64");
}

// ---------- 简单 AI（与 RoomDO autoNextAction 卡五星分支同款） ----------
function botAction(engine: any, seat: number): any | null {
  const v: any = (engine as any).__kw_getView
    ? (engine as any).__kw_getView(seat) : engine.view(seat);
  if (v.phase !== "playing") return null;
  if (v.pending && Array.isArray(v.pending.myOptions) && v.pending.myOptions.length > 0) {
    return { type: "claim", choice: v.pending.myOptions.includes("hu") ? "hu" : null };
  }
  if (!v.pending && v.turn === seat) {
    if (v.selfOptions?.canHu) return { type: "hu" };
    if (v.selfOptions?.angang?.length) return { type: "angang", tile: v.selfOptions.angang[0] };
    if (v.selfOptions?.bugang?.length) return { type: "bugang", tile: v.selfOptions.bugang[0] };
    const keepTing: string[] = v.selfOptions?.canLiangTiles ?? [];
    const tile =
      (v.drawnTile && (keepTing.length === 0 || keepTing.includes(v.drawnTile))
        ? v.drawnTile
        : keepTing[0]) || v.drawnTile || (Array.isArray(v.hand) ? v.hand[0] : null);
    if (tile) return { type: "discard", tile };
  }
  return null;
}

// ---------- 合法动作掩码（引擎状态 -> 46 维） ----------
function legalMaskOf(engine: any, seat: number): number[] {
  const mask = new Array(ACTION_DIM).fill(0);
  const v: any = (engine as any).__kw_getView
    ? (engine as any).__kw_getView(seat) : engine.view(seat);
  if (v.pending && Array.isArray(v.pending.myOptions)) {
    const opts: string[] = v.pending.myOptions;
    if (opts.includes("hu")) mask[A_HU] = 1;
    if (opts.includes("gang")) mask[A_ANGANG] = 1;
    if (opts.includes("peng")) mask[A_BUGANG] = 1;
    mask[A_PASS] = 1; // 响应窗口可过
    return mask;
  }
  if (v.phase === "playing" && v.turn === seat) {
    const isLiang = !!v.selfOptions?.liang;
    if (isLiang) {
      // 明牌（亮倒）后：只能打刚摸的牌，不能暗杠/补杠/再明牌；自摸胡仍可达
      if (v.selfOptions?.canHu) mask[A_HU] = 1;
      if (v.drawnTile) {
        const idx = TILE_INDEX[v.drawnTile];
        if (idx !== undefined) mask[idx] = 1;
      }
      return mask;
    }
    const hand: string[] = [...(v.hand ?? []), ...(v.drawnTile ? [v.drawnTile] : [])];
    for (const t of new Set(hand)) {
      const idx = TILE_INDEX[t];
      if (idx !== undefined) mask[idx] = 1;
    }
    if (v.selfOptions?.canHu) mask[A_HU] = 1;
    for (const t of v.selfOptions?.angang ?? []) {
      const idx = TILE_INDEX[t]; if (idx !== undefined) mask[A_ANGANG] = 1;
    }
    for (const t of v.selfOptions?.bugang ?? []) {
      const idx = TILE_INDEX[t]; if (idx !== undefined) mask[A_BUGANG] = 1;
    }
    // 明牌：canLiangTiles 非空时可选（打出该牌并亮倒）
    for (const t of v.selfOptions?.canLiangTiles ?? []) {
      const idx = TILE_INDEX[t];
      if (idx !== undefined) mask[A_LIANG0 + idx] = 1;
    }
  }
  return mask;
}

// ---------- 离散动作 -> EngineAction（按当前状态正确转换，修 P0-1） ----------
function toEngineAction(engine: any, seat: number, a: number): { act: any; error?: string } {
  const v: any = (engine as any).__kw_getView
    ? (engine as any).__kw_getView(seat) : engine.view(seat);
  // 响应窗口：21/22/23 -> claim/choice
  if (v.pending) {
    const opts: string[] = v.pending.myOptions ?? [];
    if (a === A_HU && opts.includes("hu")) return { act: { type: "claim", choice: "hu" } };
    if (a === A_ANGANG && opts.includes("gang")) return { act: { type: "claim", choice: "gang" } };
    if (a === A_BUGANG && opts.includes("peng")) return { act: { type: "claim", choice: "peng" } };
    if (a === A_PASS) return { act: { type: "claim", choice: null } };
    return { act: { type: "claim", choice: null }, error: "action not in claim options" };
  }
  // 自己回合
  if (a === A_HU) return { act: { type: "hu" } };
  if (a === A_ANGANG) {
    const t = (v.selfOptions?.angang ?? [])[0];
    return t ? { act: { type: "angang", tile: t } } : { act: { type: "pass" }, error: "no angang tile" };
  }
  if (a === A_BUGANG) {
    const t = (v.selfOptions?.bugang ?? [])[0];
    return t ? { act: { type: "bugang", tile: t } } : { act: { type: "pass" }, error: "no bugang tile" };
  }
  if (a >= A_LIANG0 && a < A_LIANG0 + 21) {
    const t = TILE_IDS[a - A_LIANG0];
    const can: string[] = v.selfOptions?.canLiangTiles ?? [];
    if (can.includes(t)) return { act: { type: "liang", tile: t } };
    return { act: { type: "pass" }, error: "liang not allowed" };
  }
  if (a >= 0 && a <= 20) {
    return { act: { type: "discard", tile: TILE_IDS[a] } };
  }
  return { act: { type: "pass" }, error: "unknown action id" };
}

// ---------- 牌局实例 ----------
class GameInstance {
  engine: any;
  over: boolean = false;
  actionSeq = 0;
  viewCache = new Map<number, { seq: number; v: any }>();

  /** view 缓存：同一次行动计数内复用（engine.view 每次重算 ting/canLiang，昂贵） */
  getView(seat: number): any {
    const hit = this.viewCache.get(seat);
    if (hit && hit.seq === this.actionSeq) return hit.v;
    const v = this.engine.view(seat);
    this.viewCache.set(seat, { seq: this.actionSeq, v });
    return v;
  }

  bump() { this.actionSeq++; this.viewCache.clear(); }
  learnerSeat: number;
  round: number;

  constructor(seed: number, round: number, learnerSeat: number) {
    this.learnerSeat = learnerSeat;
    this.round = round;
    srand(seed);
    installSeededRng();
    try {
      this.engine = kawuxingFactory.create({
        names: ["LEARNER", "AI-1", "AI-2"],
        points: [0, 0, 0],
        round,
        dealer: ((round % 3) + 3) % 3,
      });
      // 接通 view 缓存：botAction/legalMaskOf/toEngineAction 经此复用同帧 view
      (this.engine as any).__kw_getView = (seat: number) => this.getView(seat);
      (this.engine as any).__kw_bump = () => this.bump();
    } finally {
      restoreRng();
    }
  }

  isDecisionPoint(): boolean {
    if (this.over || this.engine.finished()) return false;
    const v: any = this.getView(this.learnerSeat);
    // TS 引擎只有 playing/over 两个 phase；响应窗口 = pending 非空
    if (v.phase === "playing" && v.turn === this.learnerSeat) return true;
    if (v.pending && Array.isArray(v.pending.myOptions) && v.pending.myOptions.length > 0) return true;
    return false;
  }

  autoPlay(): void {
    let guard = 0;
    while (!this.over && guard < 1000) {
      guard++;
      if (this.engine.finished()) { this.over = true; break; }
      let acted = false;
      for (let seat = 0; seat < 3; seat++) {
        if (seat === this.learnerSeat) continue;
        const act = botAction(this.engine, seat);
        if (act) {
          this.bump();
          this.engine.action(seat, act);
          acted = true;
          if (this.engine.finished()) { this.over = true; break; }
        }
      }
      if (this.over) break;
      if (acted) continue;
      this.bump(); // onTimeout 可能推进状态
      if (this.engine.onTimeout()) continue;
      break; // 座位0决策点
    }
    if (this.engine.finished()) this.over = true;
  }
}

// 实例上限：超过即淘汰最旧（防长跑内存泄漏，P0-6）
const MAX_INSTANCES = 512;
const instances = new Map<number, GameInstance>();
let nextId = 0;

function handle(msg: any): any {
  switch (msg.cmd) {
    case "ping":
      return { ok: true, pong: true };
    case "reset": {
      const id = nextId++;
      if (instances.size >= MAX_INSTANCES) {
        const oldest = instances.keys().next().value as number | undefined;
        if (oldest !== undefined) instances.delete(oldest);
      }
      if (typeof msg.seed !== "number") {
        return { ok: false, error: "reset requires numeric seed" };
      }
      const seed = msg.seed;
      const round = msg.round ?? 0;
      const learnerSeat = msg.learnerSeat ?? 0;
      const g = new GameInstance(seed, round, learnerSeat);
      instances.set(id, g);
      g.autoPlay();
      const v = g.getView(learnerSeat);
      const flat = Array.from(buildFlatObs(v, learnerSeat));
      const sh = (globalThis as any).__kw_last_shanten ?? 0;
      return {
        ok: true, gameId: id,
        obsDim: OBS_DIM,
        flatObsB64: f32ToB64(flat),
        shanten: sh,
        view: v,  // 跨语言逐位对照测试用（仅 reset 一次性开销）
        legalMaskB64: u8ToB64(legalMaskOf(g.engine, learnerSeat)),
        reward: 0, done: g.over, info: g.over ? summary(g) : {},
      };
    }
    case "step": {
      const g = instances.get(msg.gameId);
      if (!g) return { ok: false, error: "unknown gameId" };
      if (g.over) return { ok: false, error: "game over, reset first" };
      const learner = g.learnerSeat;
      const v0: any = g.getView(learner);
      const beforePoints = (v0.players ?? []).map((p: any) => p.points);

      const { act, error } = toEngineAction(g.engine, learner, msg.action | 0);
      g.bump();
      const r = g.engine.action(learner, act);
      if (!r.ok) {
        g.bump();
        const flatBad = Array.from(buildFlatObs(g.getView(learner), learner));
        return {
          ok: true, flatObsB64: f32ToB64(flatBad),
          shanten: (globalThis as any).__kw_last_shanten ?? 0,
          legalMaskB64: u8ToB64(legalMaskOf(g.engine, learner)),
          reward: -0.05, done: false, info: { illegal: true, error: r.error ?? error },
        };
      }
      g.autoPlay();

      const v: any = g.getView(learner);
      const afterPoints = (v.players ?? []).map((p: any) => p.points);
      let done: boolean = g.over;
      let reward = 0.0;
      let info: any = {};
      // 奖励单源（修杠分双计）：每步 (分差)/20，整局望远镜求和 = 终局分/20
      const diff = (afterPoints[learner] ?? 0) - (beforePoints[learner] ?? 0);
      reward += Math.max(-10, Math.min(10, diff / 20.0));
      if (done) {
        info.game_result = (afterPoints[learner] ?? 0) > 0 ? "win"
          : (afterPoints[learner] ?? 0) < 0 ? "loss" : "draw";
        info.all_points = afterPoints;
        info.win_fans = (g.engine as any).st?.lastWin?.fans ?? [];
        info.my_points = afterPoints[learner] ?? 0;
      } else {
        reward -= 0.001; // 步数惩罚（仅非终局）
        if (!g.isDecisionPoint()) {
          // 理论不出现：autoPlay 后应停在座位0决策点；防御性终局
          done = true;
          info.abnormal = true;
          info.game_result = "abnormal";
        }
      }
      // done 时跳过 flatObs 白算（Python auto-reset 会拿到新一局的 flat）
      const flat: any = done ? null : buildFlatObs(v, learner);
      return {
        ok: true,
        flatObsB64: done ? null : f32ToB64(flat),
        shanten: done ? null : ((globalThis as any).__kw_last_shanten ?? 0),
        legalMaskB64: u8ToB64(legalMaskOf(g.engine, learner)),
        reward, done, info,
      };
    }
    default:
      return { ok: false, error: `unknown cmd ${msg.cmd}` };
  }
}

function summary(g: GameInstance) {
  const v: any = g.getView(g.learnerSeat);
  const pts = (v.players ?? []).map((p: any) => p.points);
  const my = pts[g.learnerSeat] ?? 0;
  return {
    game_result: my > 0 ? "win" : my < 0 ? "loss" : "draw",
    all_points: pts,
    my_points: my,
    win_fans: (g.engine as any).st?.lastWin?.fans ?? [],
  };
}

// @ts-ignore node 全局
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const s = line.trim();
  if (!s) return;
  let msg: any;
  try { msg = JSON.parse(s); } catch { return; }
  let resp: any;
  try { resp = handle(msg); } catch (e: any) { resp = { ok: false, error: e?.message ?? "error" }; }
  // @ts-ignore node 全局
  process.stdout.write(JSON.stringify(resp) + "\n");
});
// @ts-ignore node 全局
rl.on("close", () => process.exit(0));

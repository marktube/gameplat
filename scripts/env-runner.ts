/**
 * 卡五星 RL 环境服务（stdio JSON-RPC）
 *
 * 协议（每行一个 JSON）：
 *   → {"cmd":"reset","seed":42}                     初始化新牌局
 *   → {"cmd":"step","gameId":N,"action":{...}}      座位0决策
 *   → {"cmd":"ping"}
 *   ← {"ok":true,"obs":{...view(0)...},"reward":0.0,"done":false,"info":{...}}
 *
 * 座位 0 是学习方；座位 1/2 由内置简单 AI（与 RoomDO autoNextAction 同款逻辑）填充。
 * 一次 step = 座位0一个决策 + 自动跑完 AI 回合，直到座位0的下一个决策点或终局。
 */
import { kawuxingFactory } from "../engine/src/engine/kawuxing/engine.ts";

// ---------- 简单 AI（与 RoomDO autoNextAction 卡五星分支同款策略） ----------
function botAction(engine: any, seat: number): any | null {
  const v: any = engine.view(seat);
  if (v.phase !== "playing") return null;
  // 响应：能胡自动胡，否则过
  if (v.pending && Array.isArray(v.pending.myOptions) && v.pending.myOptions.length > 0) {
    return { type: "claim", choice: v.pending.myOptions.includes("hu") ? "hu" : null };
  }
  if (!v.pending && v.turn === seat) {
    if (v.selfOptions?.canHu) return { type: "hu" };
    // 暗杠/补杠即时分：有就做
    if (v.selfOptions?.angang?.length) return { type: "angang", tile: v.selfOptions.angang[0] };
    if (v.selfOptions?.bugang?.length) return { type: "bugang", tile: v.selfOptions.bugang[0] };
    // 打刚摸的牌；保听口逻辑：摸牌破坏听口时打能保持听口的牌
    const keepTing: string[] = v.selfOptions?.canLiangTiles ?? [];
    const tile =
      (v.drawnTile && (keepTing.length === 0 || keepTing.includes(v.drawnTile))
        ? v.drawnTile
        : keepTing[0]) || v.drawnTile || (Array.isArray(v.hand) ? v.hand[0] : null);
    if (tile) return { type: "discard", tile };
  }
  return null;
}

// ---------- 确定性随机（可注入种子） ----------
let rngState = 42;
function srand(seed: number) { rngState = seed >>> 0; }
function rand(): number {
  rngState ^= rngState << 13; rngState >>>= 0;
  rngState ^= rngState >>> 17;
  rngState ^= rngState << 5; rngState >>>= 0;
  return rngState / 4294967296;
}

const origRandom = Math.random;

class GameInstance {
  engine: any;
  over = false;

  constructor(seed: number) {
    this.reset(seed);
  }

  reset(seed: number) {
    srand(seed);
    Math.random = rand;
    this.engine = kawuxingFactory.create({
      names: ["LEARNER", "AI-1", "AI-2"],
      points: [0, 0, 0],
      round: 0,
    });
    Math.random = origRandom;
    this.over = false;
  }

  isDecisionPoint(): boolean {
    if (this.over || this.engine.finished()) return false;
    const v: any = this.engine.view(0);
    // TS 引擎只有 playing/over 两个 phase；响应窗口靠 pending 非空表达
    if (v.phase === "playing" && v.turn === 0) return true;
    if (v.pending && Array.isArray(v.pending.myOptions) && v.pending.myOptions.length > 0) return true;
    return false;
  }

  /** 自动跑 AI 回合直到座位0决策点/终局 */
  autoPlay(): void {
    let guard = 0;
    while (!this.over && guard < 500) {
      guard++;
      if (this.engine.finished()) { this.over = true; break; }
      let acted = false;
      for (const seat of [1, 2]) {
        const act = botAction(this.engine, seat);
        if (act) {
          this.engine.action(seat, act);
          acted = true;
          if (this.engine.finished()) { this.over = true; break; }
        }
      }
      if (this.over) break;
      if (acted) continue;
      // 无 AI 行动：座位0回合（决策点）或等待响应（onTimeout 兜底）
      if (this.engine.onTimeout()) continue;
      break;
    }
    if (this.engine.finished()) this.over = true;
  }
}

const instances = new Map<number, GameInstance>();
let nextId = 0;

function handle(msg: any): any {
  switch (msg.cmd) {
    case "ping":
      return { ok: true, pong: true };
    case "reset": {
      const id = nextId++;
      const seed = msg.seed ?? (Date.now() & 0x7fffffff);
      instances.set(id, new GameInstance(seed));
      const g = instances.get(id)!;
      g.autoPlay();
      return { ok: true, gameId: id, obs: g.engine.view(0), done: g.over, info: {} };
    }
    case "step": {
      const g = instances.get(msg.gameId);
      if (!g) return { ok: false, error: "unknown gameId" };
      if (g.over) return { ok: false, error: "game over, reset first" };
      const v0: any = g.engine.view(0);
      const beforePoints = (v0.players ?? []).map((p: any) => p.points);
      const r = g.engine.action(0, msg.action);
      if (!r.ok) {
        return { ok: true, obs: g.engine.view(0), reward: -0.05, done: false,
                 info: { illegal: true, error: r.error } };
      }
      g.autoPlay();
      const v: any = g.engine.view(0);
      const afterPoints = (v.players ?? []).map((p: any) => p.points);
      let done = g.over;
      let reward = 0.0;
      const info: any = {};
      if (done) {
        const my = afterPoints[0] ?? 0;
        reward = Math.max(-10, Math.min(10, my / 20.0));
        info.game_result = my > 0 ? "win" : my < 0 ? "loss" : "draw";
        info.all_points = afterPoints;
        info.win_fans = (g.engine as any).st?.lastWin?.fans ?? [];
      } else {
        const diff = (afterPoints[0] ?? 0) - (beforePoints[0] ?? 0);
        reward = 0.05 * diff;
        reward -= 0.001;
        if (!g.isDecisionPoint()) {
          done = true;
          info.abnormal = true;
        }
      }
      return { ok: true, obs: v, reward, done, info };
    }
    default:
      return { ok: false, error: `unknown cmd ${msg.cmd}` };
  }
}

// stdio 行协议
const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line: string) => {
  const s = line.trim();
  if (!s) return;
  let msg: any;
  try { msg = JSON.parse(s); } catch { return; }
  let resp: any;
  try { resp = handle(msg); } catch (e: any) { resp = { ok: false, error: e?.message ?? "error" }; }
  process.stdout.write(JSON.stringify(resp) + "\n");
});
rl.on("close", () => process.exit(0));

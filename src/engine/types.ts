// 通用游戏引擎契约：所有牌类游戏实现 GameFactory 并注册进 registry 即可接入平台。
// 预留：玩家类型 human | heuristic | rl-endpoint —— AI 陪玩（如 DouZero / 规则 bot）后续以
// "座位上的玩家类型" 形式接入，引擎通过同一个 action() 入口与 bot 交互，无需改动 RoomDO。

export type PlayerKind = "human" | "heuristic" | "rl-endpoint";

export interface EngineAction {
  type: string;
  tile?: string;
  choice?: string | null;
}

export interface ActionResult {
  ok: boolean;
  error?: string;
}

export interface EngineInit {
  names: (string | null)[];
  points: number[];
  round: number;
  /** 本局上场的座位（房间座位号）；缺省为全部座位。卡五星四人房间三人上场时由 RoomDO 给出 */
  active?: number[];
  /** 本局庄家座位；缺省由引擎按局数轮换 */
  dealer?: number;
}

export interface GameEngine {
  readonly game: string;
  /** 玩家动作入口（出牌/碰/杠/胡/过等，由具体游戏定义） */
  action(seat: number, act: EngineAction): ActionResult;
  /** 按座位生成个人视角（null = 观战） */
  view(seat: number | null): unknown;
  save(): unknown;
  load(data: unknown): void;
  finished(): boolean;
  /** 声明超时（RoomDO alarm 触发），返回是否有状态变化 */
  onTimeout(): boolean;
}

export interface GameFactory {
  key: string;
  name: string;
  minPlayers: number;
  maxPlayers: number;
  create(init: EngineInit): GameEngine;
}

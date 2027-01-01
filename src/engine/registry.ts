import type { GameFactory } from "./types.ts";
import { kawuxingFactory } from "./kawuxing/engine.ts";
import { guandanFactory } from "./guandan/engine.ts";

// 游戏注册表：新游戏实现 GameFactory 后在此注册即可接入（RoomDO 完全复用）
export const GAMES: Record<string, GameFactory> = {
  kawuxing: kawuxingFactory,
  guandan: guandanFactory,
  // 双钩（升级变种）/ 斗地主 —— 预留位
};

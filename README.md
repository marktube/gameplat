# 家庭牌桌（family-games）

用 Cloudflare Workers + Durable Objects 搭的家庭线上牌桌。**卡五星**先行（原版规则），
架构上预留多游戏接入与 AI 陪玩接口。目标场景：过年期间家人朋友手机浏览器开局，无需装 App。

## 本地开发

```bash
npm install
npm run dev          # wrangler dev，默认 http://localhost:8787
npm run typecheck    # tsc --noEmit
npm test             # 胡牌判定 + 引擎冒烟测试（node 原生跑 TS）
npm run deploy       # 部署到 Cloudflare（需要 wrangler login）
```

三个浏览器窗口（或手机）打开同一地址：第一个点"创建房间"，其余输房间号"加入"，齐三人点"开始牌局"。

## 架构

```
浏览器 ──WebSocket──> Worker(/api/ws) ──> RoomDO（一个房间一个实例）
                         │                  ├─ 座位管理 / join 重连
                         │                  ├─ 消息路由 → GameEngine.action()
                         │                  ├─ 超时闹钟（碰/杠/胡 20s 自动过）
                         │                  └─ 状态持久化（DO storage，休眠/重启恢复）
                         └─ public/ 静态前端（原生 JS，无框架）
```

- **RoomDO 是通用壳子**，不含任何具体规则；游戏逻辑全部在 `GameEngine` 实现里
- 牌类游戏对延迟不敏感（回合制），CF 海外节点的 150-250ms 延迟无感知
- 免费版额度对家庭场景（3-4 个房间、十几人）绰绰有余

## 卡五星规则实现（原版）

- 3 人；筒/条/中发白共 84 张；起手 13 张，庄家 14 张先出
- 可碰、可杠（明杠/暗杠/补杠），**不能吃**
- 胡牌 = 4 面子 + 1 将，**将必须为五筒或五条**（"卡五星"得名）
- 抢杠胡、杠上开花、自摸、点炮；荒庄流局
- 碰/杠/胡响应窗口 20s（大按钮弹窗提示，超时自动过）；出牌思考上限 20s（超时自动打出，优先打刚摸的那张）
- 刚摸的牌在手牌最右侧单独高亮显示（带间隔）
- 开局权限：首局与"再来一局"仅庄家可触发（服务端校验），牌局进行中不显示开局按钮
- 番型（连乘，见 `KW_CONFIG.fans`）：平胡×1 / 碰碰胡×2 / 清一色×2 / 大三元×4 / 杠上开花×2 / 抢杠胡×2
- 计分（见 `KW_CONFIG.scoring`）：自摸两家各付 unit；点炮/抢杠放铳者付 2×unit；
  明杠每家 1 分、暗杠每家 2 分、补杠每家 1 分（即时结算）
- 未实现（预留）：口口爽等地方加番、赖子玩法、一炮多响多家胡、语音

## 预留接口（后续接入点）

| 接口 | 位置 | 说明 |
|---|---|---|
| 多游戏接入 | `src/engine/registry.ts` | 实现 `GameFactory`（`create/action/view/save/load`）后注册一行即可，RoomDO 复用 |
| AI 陪玩 | `src/engine/types.ts` 的 `PlayerKind` | 座位玩家类型 `human / heuristic / rl-endpoint`；bot 与人走同一个 `action()` 入口 |
| RL 模型 | `rl-endpoint` 玩家类型 | 预留外部推理端点（如 DouZero 跑在 RK3588 上），引擎只管喂状态收动作 |
| 规则变体 | `src/engine/kawuxing/engine.ts` 的 `KW_CONFIG` | 番型表、计分参数、响应窗口均可配 |

## 路线图

1. ✅ 卡五星 MVP（本仓库当前状态）
2. 双钩（升级变种）—— 复用"牌型识别/跟牌/抠底计分"通用引擎，规则按家庭口诀定制
3. 斗地主 —— 可接 DouZero 做规则 bot / RL 陪玩
4. 掼蛋 —— 两副牌 + 升级 + 进贡还贡
5. 体验增强：牌局动画、战绩统计（D1）、语音（Cloudflare Calls TURN）

## 已知限制（MVP）

- 房间码即身份，无鉴权（知道 4 位码即可加入）
- 一炮多响时取最先响应者
- 断线重连按昵称匹配；牌局中断线保留座位，大厅中断线释放座位
- 国内访问需自定义域名（workers.dev 被墙），延迟实测 150-250ms，回合制无感

## License

Apache-2.0，见 [LICENSE](LICENSE)。

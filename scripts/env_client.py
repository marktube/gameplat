"""
Node env-runner 的 Python 适配层
- EnvClient: 单进程持久连接（subprocess stdio）
- 观测: TS view(0) JSON -> 317 维向量（与旧 kawuxing_env 兼容的接口）
- 动作: 离散 0-37 -> TS EngineAction
"""
import json
import subprocess
import numpy as np
from typing import Dict, List, Optional, Tuple

TILE_TO_ID = {}
for i in range(9):
    TILE_TO_ID[f"d{i+1}"] = i
for i in range(9):
    TILE_TO_ID[f"b{i+1}"] = 9 + i
TILE_TO_ID["z1"] = 18  # 红中
TILE_TO_ID["z2"] = 19  # 发财
TILE_TO_ID["z3"] = 20  # 白板

OBS_DIM = 317  # 与旧环境一致
TSX_PATH = '/home/yanchaoliu/.local/npm/bin/tsx'
ACTION_DIM = 38  # 0-33 出牌, 34=hu, 35=angang, 36=bugang, 37=pass

ID_TO_TILE = {v: k for k, v in TILE_TO_ID.items()}


def _tile_vec(tiles: List[str]) -> np.ndarray:
    vec = np.zeros(34, dtype=np.float32)
    for t in tiles:
        idx = TILE_TO_ID.get(t)
        if idx is not None:
            vec[idx] += 1
    return vec / 4.0


def view_to_obs(v: dict, seat: int = 0) -> np.ndarray:
    """TS view JSON -> 317 维观测向量"""
    parts = []
    # 手牌 34（hand + drawnTile 分离，训练用合并计数）
    hand = list(v.get("hand") or [])
    drawn = v.get("drawnTile")
    if drawn:
        hand = hand + [drawn]
    parts.append(_tile_vec(hand))
    # 副露 4*34（自己视角无脱敏）
    melds_vec = np.zeros(4 * 34, dtype=np.float32)
    for i, m in enumerate(v.get("meldsAll") or []):
        if i >= 4:
            break
        tiles = m.get("tiles") or []
        if tiles:
            idx = TILE_TO_ID.get(tiles[0])
            if idx is not None:
                melds_vec[i * 34 + idx] = 1.0
    parts.append(melds_vec)
    # 弃牌河 3*34
    disc_vec = np.zeros(3 * 34, dtype=np.float32)
    for s, pile in enumerate(v.get("discards") or []):
        for t in pile:
            idx = TILE_TO_ID.get(t)
            if idx is not None:
                disc_vec[s * 34 + idx] += 1
    parts.append(disc_vec / 4.0)
    # 明牌标记 3
    liang = [0.0, 0.0, 0.0]
    for p in v.get("players") or []:
        s = p.get("seat")
        if s is not None and s < 3 and p.get("liang"):
            liang[s] = 1.0
    parts.append(np.array(liang, dtype=np.float32))
    # 当前轮到谁 3
    turn_vec = np.zeros(3, dtype=np.float32)
    turn = v.get("turn")
    if turn is not None and 0 <= turn < 3:
        turn_vec[turn] = 1.0
    parts.append(turn_vec)
    # 最后弃牌 34
    last_vec = np.zeros(34, dtype=np.float32)
    ld = v.get("lastDiscard")
    if ld:
        idx = TILE_TO_ID.get(ld.get("tile"))
        if idx is not None:
            last_vec[idx] = 1.0
    parts.append(last_vec)
    # 剩余牌墙 1
    parts.append(np.array([min(1.0, (v.get("wallRemaining") or 0) / 84.0)], dtype=np.float32))
    # 可用响应 4（hu/gang/peng/pass）
    resp = np.zeros(4, dtype=np.float32)
    pending = v.get("pending")
    if pending:
        opts = pending.get("myOptions") or []
        if "hu" in opts: resp[0] = 1.0
        if "gang" in opts: resp[1] = 1.0
        if "peng" in opts: resp[2] = 1.0
        resp[3] = 1.0
    parts.append(resp)
    return np.concatenate(parts).astype(np.float32)


def legal_mask(v: dict) -> np.ndarray:
    """TS view -> 38 维合法动作掩码"""
    mask = np.zeros(ACTION_DIM, dtype=np.float32)
    so = v.get("selfOptions") or {}
    pending = v.get("pending")
    if pending and pending.get("myOptions"):
        opts = pending.get("myOptions") or []
        if "hu" in opts: mask[34] = 1.0
        if "gang" in opts: mask[35] = 1.0
        if "peng" in opts: mask[36] = 1.0
        mask[37] = 1.0  # 过
        return mask
    # 出牌回合
    hand = list(v.get("hand") or [])
    drawn = v.get("drawnTile")
    if drawn:
        hand = hand + [drawn]
    for t in set(hand):
        idx = TILE_TO_ID.get(t)
        if idx is not None:
            mask[idx] = 1.0
    if so.get("canHu"): mask[34] = 1.0
    for t in so.get("angang") or []:
        idx = TILE_TO_ID.get(t)
        if idx is not None: mask[35] = 1.0
    for t in so.get("bugang") or []:
        idx = TILE_TO_ID.get(t)
        if idx is not None: mask[36] = 1.0
    mask[37] = 1.0
    return mask


def action_to_engine(a: int) -> dict:
    """离散动作 -> TS EngineAction"""
    if a < 34:
        return {"type": "discard", "tile": ID_TO_TILE.get(a, "d1")}
    return {34: {"type": "hu"}, 35: {"type": "angang", "tile": ""}, 36: {"type": "bugang", "tile": ""}, 37: {"type": "claim", "choice": None}}[a]


class EnvClient:
    """单环境客户端（一个 Node 进程跑一个牌局）"""

    def __init__(self, runner_path: str = "scripts/env-runner.ts", cwd: str = ".", tsx_path: str = None):
        tsx = tsx_path or TSX_PATH
        self.proc = subprocess.Popen(
            [tsx, runner_path], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, bufsize=1, cwd=cwd)
        self.game_id = None
        self._last_view = None
        self._prev_shanten = None

    def _rpc(self, msg: dict) -> dict:
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("env-runner died")
        return json.loads(line)

    def reset(self, seed: int = None) -> Tuple[np.ndarray, dict]:
        msg = {"cmd": "reset"}
        if seed is not None:
            msg["seed"] = seed
        r = self._rpc(msg)
        self.game_id = r["gameId"]
        self._last_view = r["obs"]
        self._prev_shanten = None
        return view_to_obs(r["obs"]), {"raw": r["obs"]}

    def step(self, action: int) -> Tuple[np.ndarray, float, bool, bool, dict]:
        act = action_to_engine(action)
        # 暗杠/补杠需要具体牌名：从上一次 view 的 selfOptions 取
        if act["type"] == "angang":
            ang = (self._last_view.get("selfOptions") or {}).get("angang") or ["d1"]
            act["tile"] = ang[0]
        elif act["type"] == "bugang":
            bug = (self._last_view.get("selfOptions") or {}).get("bugang") or ["d1"]
            act["tile"] = bug[0]
        # 行动前向听数
        prev_sh = self._prev_shanten
        prev_pts = None
        for p in (self._last_view.get("players") or []):
            if p.get("seat") == 0:
                prev_pts = p.get("points")
                break
        r = self._rpc({"cmd": "step", "gameId": self.game_id, "action": act})
        if not r.get("ok"):
            raise RuntimeError(r.get("error"))
        self._last_view = r["obs"]
        obs = view_to_obs(r["obs"])
        info = r.get("info") or {}
        info["raw_view"] = r["obs"]

        reward = r["reward"]
        # ---- 稠密奖励：向听数改善 + 杠即时分 ----
        if not r["done"]:
            cur_sh = shanten_of_view(r["obs"], 0)
            if prev_sh is not None and cur_sh is not None:
                if cur_sh < prev_sh:
                    reward += 0.01 * (prev_sh - cur_sh)   # 向听下降
                elif cur_sh > prev_sh:
                    reward -= 0.008 * (cur_sh - prev_sh)  # 向听上升
            self._prev_shanten = cur_sh
            # 杠即时分（points 差）
            cur_pts = None
            for p in (r["obs"].get("players") or []):
                if p.get("seat") == 0:
                    cur_pts = p.get("points")
                    break
            if prev_pts is not None and cur_pts is not None and cur_pts != prev_pts:
                reward += 0.05 * (cur_pts - prev_pts)
        else:
            self._prev_shanten = None
        return obs, reward, r["done"], False, info

    def legal_mask(self) -> np.ndarray:
        if self._last_view is None:
            return np.ones(ACTION_DIM, dtype=np.float32)
        return legal_mask(self._last_view)

    def close(self):
        try:
            self.proc.kill()
        except Exception:
            pass


class ParallelEnvs:
    """并行多环境：每环境一个 Node 进程（进程级并行，绕开 GIL）"""

    def __init__(self, n: int, runner_path: str = "scripts/env-runner.ts", cwd: str = ".", base_seed: int = 0, tsx_path: str = None):
        self.envs = [EnvClient(runner_path, cwd, tsx_path) for _ in range(n)]
        self.n = n
        self.obs_list = []
        for i, e in enumerate(self.envs):
            o, _ = e.reset(base_seed + i)
            self.obs_list.append(o)

    def reset_all(self):
        self.obs_list = []
        for i, e in enumerate(self.envs):
            o, _ = e.reset()
            self.obs_list.append(o)
        return self.obs_list

    def step(self, actions: List[int]):
        results = []
        for e, a in zip(self.envs, actions):
            results.append(e.step(a))
        obs_list = [r[0] for r in results]
        rewards = [r[1] for r in results]
        dones = [r[2] for r in results]
        infos = [r[4] for r in results]
        # 终局环境自动重置（gym 风格 auto-reset）
        new_obs = []
        for i, (o, d) in enumerate(zip(obs_list, dones)):
            if d:
                o, _ = self.envs[i].reset()
            new_obs.append(o)
        self.obs_list = new_obs
        return new_obs, rewards, dones, infos

    def masks(self) -> np.ndarray:
        return np.stack([e.legal_mask() for e in self.envs])

    def close(self):
        for e in self.envs:
            e.close()


# ---------- 向听数计算（稠密奖励用，带缓存）----------
import itertools
_SHANTEN_CACHE = {}


def _hu_generic(tiles: List[int], melds_done: int) -> bool:
    """通用胡型（不要求将=五）：4面子+任意对，用于向听计算"""
    cnt = [0] * 21
    for t in tiles:
        cnt[t] += 1
    need = 4 - melds_done

    def decompose(c, m):
        total = sum(c)
        if total == 0:
            return m == 0
        if m <= 0:
            return False
        # 刻
        for t in range(21):
            if c[t] >= 3:
                c[t] -= 3
                if decompose(c, m - 1):
                    c[t] += 3
                    return True
                c[t] += 3
        # 顺（筒条）
        for t in range(18):
            if t % 9 <= 6 and c[t] > 0 and c[t+1] > 0 and c[t+2] > 0:
                c[t] -= 1; c[t+1] -= 1; c[t+2] -= 1
                if decompose(c, m - 1):
                    c[t] += 1; c[t+1] += 1; c[t+2] += 1
                    return True
                c[t] += 1; c[t+1] += 1; c[t+2] += 1
        return False

    # 任意对作将
    for p in range(21):
        if cnt[p] >= 2:
            cnt[p] -= 2
            if decompose(cnt, need):
                cnt[p] += 2
                return True
            cnt[p] += 2
    # 七对
    if melds_done == 0 and len(tiles) == 14 and all(v in (0, 2, 4) for v in cnt):
        return True
    return False


def _shanten_impl(hand: List[str], melds_done: int) -> int:
    """向听数：0=听牌，1=差一，2=更远（14张含摸牌时先弃一张再算）"""
    ids = [TILE_TO_ID[t] for t in hand if t in TILE_TO_ID]
    total = len(ids) + 3 * melds_done
    # 13张形态: 4面+将=14；14张：弃一张成 13
    if (len(ids) + 3 * melds_done - 2) % 3 == 0:
        # 14 张：枚举弃牌
        best = 99
        for d in set(ids):
            h2 = list(ids)
            h2.remove(d)
            best = min(best, _shanten_13(h2, melds_done))
        return best
    else:
        return _shanten_13(ids, melds_done)


def _shanten_13(ids: List[int], melds_done: int) -> int:
    """13 张（3n+1）：0=听牌，1=换一张可听，2=更远"""
    key = (tuple(sorted(ids)), melds_done)
    if key in _SHANTEN_CACHE:
        return _SHANTEN_CACHE[key]
    # 听牌判定：摸任一张能胡（通用胡，不限五将）
    for t in range(21):
        if _hu_generic(ids + [t], melds_done):
            _SHANTEN_CACHE[key] = 0
            return 0
    # 1 向听：换一张能听
    for d in set(ids):
        h2 = list(ids)
        h2.remove(d)
        for t in range(21):
            if _hu_generic(h2 + [t], melds_done):
                _SHANTEN_CACHE[key] = 1
                return 1
    _SHANTEN_CACHE[key] = 2
    return 2


def shanten_of_view(v: dict, seat: int = 0) -> int:
    players = v.get("players") or []
    hand_count = None
    for p in players:
        if p.get("seat") == seat:
            hand_count = p.get("handCount")
            break
    melds_done = sum(1 for m in (v.get("meldsAll") or []) if m.get("seat") == seat)
    hand = list(v.get("hand") or [])
    drawn = v.get("drawnTile")
    if drawn:
        hand = hand + [drawn]
    return _shanten_impl(hand, melds_done)

"""
Node env-runner 的 Python 适配层 v8
- EnvClient: 持久 stdio 连接（一个 Node 进程 = 一个牌局）
- 观测: TS view JSON -> 座位相对向量（21 牌种压缩，~500 维）
- 动作: 离散 id 直传（claim/discard 语义由 env-runner 按引擎状态转换，修 P0-1）
- legalMask: 由 runner 下发（引擎状态唯一真源）
- 奖励: runner 单源计算（杠分差 + 步数惩罚 + 终局）；
        Python 只叠加势函数向听塑形 γΦ(s')-Φ(s)，Φ = -shanten（修往返刷分）
"""
import base64
import json
import os
import subprocess
from typing import Dict, List, Optional, Tuple

import numpy as np

TSX_PATH = os.environ.get("KAWUXING_TSX", "tsx")


def _b64_f32(s: str) -> np.ndarray:
    return np.frombuffer(base64.b64decode(s), dtype=np.float32).copy()


def _b64_u8(s: str) -> np.ndarray:
    return np.frombuffer(base64.b64decode(s), dtype=np.uint8).astype(np.float32).copy()

# 21 牌种：d1-9=0-8, b1-9=9-17, z1/z2/z3=18-20
TILE_TO_ID: Dict[str, int] = {}
for _i in range(9):
    TILE_TO_ID[f"d{_i+1}"] = _i
for _i in range(9):
    TILE_TO_ID[f"b{_i+1}"] = 9 + _i
TILE_TO_ID["z1"] = 18
TILE_TO_ID["z2"] = 19
TILE_TO_ID["z3"] = 20
ID_TO_TILE = {v: k for k, v in TILE_TO_ID.items()}
N_TILES = 21

# 动作空间 46：0-20 打牌, 21胡, 22暗杠, 23补杠, 24过, 25-45 明牌(t)
A_HU, A_ANGANG, A_BUGANG, A_PASS, A_LIANG0 = 21, 22, 23, 24, 25
ACTION_DIM = 46

# 相对座位：rel = (s - learner + 3) % 3 -> 0=自己, 1=下家, 2=上家


def _rel(seat: int, learner: int) -> int:
    return (seat - learner + 3) % 3


def _tile21(tiles: List[str]) -> np.ndarray:
    vec = np.zeros(N_TILES, dtype=np.float32)
    for t in tiles:
        idx = TILE_TO_ID.get(t)
        if idx is not None:
            vec[idx] += 1.0
    return vec


def _tile21_binary(tiles: List[str]) -> np.ndarray:
    vec = np.zeros(N_TILES, dtype=np.float32)
    for t in tiles:
        idx = TILE_TO_ID.get(t)
        if idx is not None:
            vec[idx] = 1.0
    return vec


# ---------- 向听数（自己手牌，带缓存；通用胡型用于进度度量） ----------
_SHANTEN_CACHE: Dict[Tuple, int] = {}
_SHANTEN_CACHE_CAP = 1_500_000


def _put_shanten(key: Tuple, val: int) -> int:
    if len(_SHANTEN_CACHE) < _SHANTEN_CACHE_CAP:
        _SHANTEN_CACHE[key] = val
    return val


def _hu_generic(cnt: List[int], melds_done: int) -> bool:
    """4面子+任意对 或 七对（不限将=五），用于向听进度度量"""
    need = 4 - melds_done
    if need < 0:
        return False
    total = sum(cnt)
    if total != 3 * need + 2:
        return False

    def decompose(c: List[int], m: int) -> bool:
        total = sum(c)
        if total == 0:
            return m == 0
        if m <= 0:
            return False
        for t in range(N_TILES):
            if c[t] >= 3:
                c[t] -= 3
                if decompose(c, m - 1):
                    c[t] += 3
                    return True
                c[t] += 3
        for t in range(18):
            if t % 9 <= 6 and c[t] > 0 and c[t + 1] > 0 and c[t + 2] > 0:
                c[t] -= 1; c[t + 1] -= 1; c[t + 2] -= 1
                if decompose(c, m - 1):
                    c[t] += 1; c[t + 1] += 1; c[t + 2] += 1
                    return True
                c[t] += 1; c[t + 1] += 1; c[t + 2] += 1
        return False

    for p in range(N_TILES):
        if cnt[p] >= 2:
            cnt[p] -= 2
            if decompose(cnt, need):
                cnt[p] += 2
                return True
            cnt[p] += 2
    if melds_done == 0 and sum(cnt) == 14 and all(v in (0, 2, 4) for v in cnt):
        return True
    return False


def _shanten_13(ids: Tuple[int, ...], melds_done: int, visible: List[int] = None) -> int:
    """输入为 ≡1 形态（len(ids) + 3*melds ≡ 1 mod 3，如 13 张无副露）"""
    if visible is not None:
        vis_mask_bits = 0
        for t in range(N_TILES):
            if visible[t] >= 4:
                vis_mask_bits |= (1 << t)
        vis_key = vis_mask_bits  # 绝张位掩码：与完整计数对探针数学等价，缓存命中率更高
    else:
        vis_key = -1
    key = (ids, melds_done, vis_key)
    hit = _SHANTEN_CACHE.get(key)
    if hit is not None:
        return hit
    # 形态校验：len + 3*melds ≡ 1 (mod 3)
    if (len(ids) + 3 * melds_done - 1) % 3 != 0:
        _put_shanten(key, 2)
        return 2
    ids_list = list(ids)
    vis = visible if visible is not None else [0] * N_TILES

    def as_counts(tile_ids: List[int]) -> List[int]:
        c = [0] * N_TILES
        for x in tile_ids:
            c[x] += 1
        return c

    # 听牌：摸任一张可见数 <4 的牌能胡（通用胡）
    for t in range(N_TILES):
        if vis[t] >= 4:
            continue
        if _hu_generic(as_counts(ids_list + [t]), melds_done):
            _put_shanten(key, 0)
            return 0
    # 1 向听：换一张能听
    for d in set(ids_list):
        h2 = list(ids_list)
        h2.remove(d)
        for t in range(N_TILES):
            if vis[t] >= 4:
                continue
            if _hu_generic(as_counts(h2 + [t]), melds_done):
                _put_shanten(key, 1)
                return 1
    _put_shanten(key, 2)
    return 2


def _visible_counts(v: dict) -> List[int]:
    """learner 视角统计每张牌可见张数（手含摸牌+副+河+明牌对手公开牌）"""
    vis = [0] * N_TILES
    hand = list(v.get("hand") or [])
    drawn = v.get("drawnTile")
    if drawn:
        hand = hand + [drawn]
    for t in hand:
        idx = TILE_TO_ID.get(t)
        if idx is not None:
            vis[idx] += 1
    for m in v.get("meldsAll") or []:
        for t in m.get("tiles") or []:
            idx = TILE_TO_ID.get(t)
            if idx is not None:
                vis[idx] += 1
    for pile in v.get("discards") or []:
        for t in pile or []:
            idx = TILE_TO_ID.get(t)
            if idx is not None:
                vis[idx] += 1
    learner = v.get("yourSeat", 0)
    for p in v.get("players") or []:
        if p.get("seat") == learner:
            continue  # 自己的 revealedHand 与 hand 重复，跳过防双扣
        for t in p.get("revealedHand") or []:
            idx = TILE_TO_ID.get(t)
            if idx is not None:
                vis[idx] += 1
    return vis


def shanten_of_view(v: dict, seat: int) -> int:
    """[DEPRECATED v8.2] 向听已下沉 Node；保留供跨语言一致性测试"""
    """座位向听数（0=听, 1=差一, 2=远）；只用于自己的稠密塑形
    形态按 hand_count + 3*melds 分：≡2（含摸牌）枚举弃牌；≡1 直接判听
    探针修复：只考虑可见数 <4 的摸牌（不会用第 5 张同牌）"""
    hand = list(v.get("hand") or [])
    drawn = v.get("drawnTile")
    if drawn:
        hand = hand + [drawn]
    melds_done = sum(1 for m in (v.get("meldsAll") or []) if m.get("seat") == seat)
    ids = tuple(sorted(TILE_TO_ID[t] for t in hand if t in TILE_TO_ID))
    vis = _visible_counts(v)
    total = len(ids) + 3 * melds_done
    if (total - 2) % 3 == 0:  # ≡2 形态（含摸牌）：枚举弃牌 -> ≡1 形态
        best = 99
        for d in set(ids):
            h2 = list(ids)
            h2.remove(d)
            best = min(best, _shanten_13(tuple(sorted(h2)), melds_done, visible=vis))
        return best
    elif (total - 1) % 3 == 0:  # ≡1 形态（待摸）
        return _shanten_13(ids, melds_done, visible=vis)
    return 2


# ---------- 观测构建（座位相对） ----------
K_LAST_DISCARDS = 8
OBS_DIM = (
    21          # 手牌计数（不含 drawnTile）
    + 21        # drawnTile 分离（身份保留）
    + 129       # 副露 3 相对座位 × (peng 21 + gang 21 + 隐藏暗杠旗 1)
    + 63        # 弃牌河 3 相对座位 × 21 计数
    + K_LAST_DISCARDS * (21 + 3)   # 最近 8 张弃牌（全局时序）：牌 + 相对座位
    + 21        # 可见剩余牌计数（扣明牌对手 revealedHand）
    + 21        # 自己听牌集合（view.ting）
    + 1         # 自己向听数（/2 归一）
    + 3         # 明牌标记（相对）
    + 84        # 明牌对手 2 × (revealedHand 21 + revealedTing 21)（相对槽位固定）
    + 25        # pending：来源相对 one-hot 3 + kind 1 + 牌 21
    + 3         # 庄家相对 one-hot
    + 3         # 三家分数（相对顺序，/20）
    + 1         # afterGang
    + 1         # wallRemaining /84
)


def view_to_obs(v: dict, learner_seat: int, shanten: Optional[int] = None) -> np.ndarray:
    """[DEPRECATED v8.2] obs 构建已下沉 Node（flatObs）；保留供跨语言一致性测试"""
    parts: List[np.ndarray] = []
    rel = lambda s: _rel(s, learner_seat)

    hand = list(v.get("hand") or [])
    drawn = v.get("drawnTile")
    # 规范（TS 定版）：手牌计数 ×0.25
    parts.append(_tile21(hand) / 4.0)
    parts.append(_tile21_binary([drawn] if drawn else []))

    # 副露 3 相对座位 × (peng 21 + gang 21 + 隐藏暗杠旗 1)：分类型编码
    melds_vec = np.zeros(3 * (N_TILES * 2 + 1), dtype=np.float32)
    for m in v.get("meldsAll") or []:
        s = m.get("seat")
        if s is None:
            continue
        base_idx = rel(s) * (N_TILES * 2 + 1)
        tiles = m.get("tiles") or []
        is_hidden_an = m.get("kind") == "an" and any(t == "back" for t in tiles)
        if is_hidden_an:
            melds_vec[base_idx + N_TILES * 2] = 1.0
        else:
            sub = 0 if m.get("type") == "peng" else N_TILES  # peng/gang 分区
            kind = m.get("kind")
            if kind in ("ming", "bu", "an"):
                sub = N_TILES  # 明杠/补杠/自己的暗杠都入 gang 区
            for t in tiles:
                idx = TILE_TO_ID.get(t)
                if idx is not None:
                    melds_vec[base_idx + sub + idx] = 1.0
    parts.append(melds_vec)

    # 弃牌河 3×21 计数（view.discards = Tile[][]，下标即座位）
    disc_vec = np.zeros(3 * N_TILES, dtype=np.float32)
    for seat, tiles in enumerate(v.get("discards") or []):
        for t in tiles or []:
            idx = TILE_TO_ID.get(t)
            if idx is not None:
                disc_vec[rel(seat) * N_TILES + idx] += 1.0
    parts.append(disc_vec / 4.0)

    # 最近 K 张弃牌（真全局时序，来自引擎 discardLog）
    log = v.get("discardLog") or []
    last_k = log[-K_LAST_DISCARDS:]
    seq_vec = np.zeros(K_LAST_DISCARDS * (N_TILES + 3), dtype=np.float32)
    for i, entry in enumerate(last_k):
        s, t = entry.get("seat"), entry.get("tile")
        idx = TILE_TO_ID.get(t)
        if idx is not None:
            seq_vec[i * (N_TILES + 3) + idx] = 1.0
        seq_vec[i * (N_TILES + 3) + N_TILES + rel(s)] = 1.0
    parts.append(seq_vec)

    # 可见剩余：4 - 手 - 副 - 河 - 明牌对手公开牌
    visible = np.zeros(N_TILES, dtype=np.float32)
    hand_all = hand + ([drawn] if drawn else [])
    for t in hand_all:
        idx = TILE_TO_ID.get(t)
        if idx is not None:
            visible[idx] += 1
    for m in v.get("meldsAll") or []:
        for t in m.get("tiles") or []:
            idx = TILE_TO_ID.get(t)
            if idx is not None:
                visible[idx] += 1
    for seat, tiles in enumerate(v.get("discards") or []):
        for t in tiles or []:
            idx = TILE_TO_ID.get(t)
            if idx is not None:
                visible[idx] += 1
    for p in v.get("players") or []:
        if p.get("seat") == learner_seat:
            continue  # 自己 revealedHand 与 hand 重复
        for t in p.get("revealedHand") or []:
            idx = TILE_TO_ID.get(t)
            if idx is not None:
                visible[idx] += 1
    remain = np.maximum(0.0, 4.0 - visible)
    parts.append(remain / 4.0)

    # 自己听牌集合 + 向听数
    ting = v.get("ting") or []
    parts.append(_tile21_binary(ting))
    if shanten is None:
        shanten = shanten_of_view(v, learner_seat)
    parts.append(np.array([shanten / 2.0], dtype=np.float32))

    # 明牌标记（相对）+ 明牌对手 revealedHand/revealedTing（相对槽位固定：
    # rel1 -> 槽 0，rel2 -> 槽 1）
    liang_vec = np.zeros(3, dtype=np.float32)
    opp_vec = np.zeros(2 * (N_TILES * 2), dtype=np.float32)
    for p in v.get("players") or []:
        s = p.get("seat")
        if s is None or s == learner_seat:
            continue
        if p.get("liang"):
            liang_vec[rel(s)] = 1.0
            slot = rel(s) - 1  # rel1->0, rel2->1
            if 0 <= slot < 2:
                rh = p.get("revealedHand") or []
                rt = p.get("revealedTing") or []
                opp_vec[slot * (N_TILES * 2):slot * (N_TILES * 2) + N_TILES] = _tile21(rh) * 0.5  # 计数 ×0.5（TS 规范）
                opp_vec[slot * (N_TILES * 2) + N_TILES:slot * (N_TILES * 2) + 2 * N_TILES] = _tile21_binary(rt)
    parts.append(liang_vec)
    parts.append(opp_vec)

    # pending：来源相对 one-hot + kind + 牌
    pd_vec = np.zeros(25, dtype=np.float32)
    pending = v.get("pending")
    if pending:
        pd_vec[rel(pending.get("from", 0))] = 1.0
        pd_vec[3] = 1.0 if pending.get("kind") == "bugang" else 0.0
        idx = TILE_TO_ID.get(pending.get("tile", ""))
        if idx is not None:
            pd_vec[4 + idx] = 1.0
    parts.append(pd_vec)

    # 庄家相对 one-hot
    dealer_vec = np.zeros(3, dtype=np.float32)
    dealer = v.get("dealer")
    if dealer is not None:
        dealer_vec[rel(dealer)] = 1.0
    parts.append(dealer_vec)

    # 三家分数（相对顺序）/20
    pts_vec = np.zeros(3, dtype=np.float32)
    for p in v.get("players") or []:
        s = p.get("seat")
        if s is not None:
            pts_vec[rel(s)] = (p.get("points") or 0) / 20.0
    parts.append(pts_vec)

    parts.append(np.array([1.0 if v.get("afterGang") else 0.0], dtype=np.float32))
    parts.append(np.array([min(1.0, (v.get("wallRemaining") or 0) / 84.0)], dtype=np.float32))

    return np.concatenate(parts).astype(np.float32)


def mask_from_view(v: dict, legal_mask: Optional[List[int]] = None) -> np.ndarray:
    """优先用 runner 下发的 legalMask；缺失时从 view 推导（兼容）"""
    if legal_mask is not None and len(legal_mask) == ACTION_DIM:
        return np.array(legal_mask, dtype=np.float32)
    mask = np.zeros(ACTION_DIM, dtype=np.float32)
    pending = v.get("pending")
    if pending:
        opts = pending.get("myOptions") or []
        if "hu" in opts: mask[A_HU] = 1.0
        if "gang" in opts: mask[A_ANGANG] = 1.0
        if "peng" in opts: mask[A_BUGANG] = 1.0
        mask[A_PASS] = 1.0
        return mask
    so = v.get("selfOptions") or {}
    hand = list(v.get("hand") or []) + ([v["drawnTile"]] if v.get("drawnTile") else [])
    for t in set(hand):
        idx = TILE_TO_ID.get(t)
        if idx is not None:
            mask[idx] = 1.0
    if so.get("canHu"): mask[A_HU] = 1.0
    for t in so.get("angang") or []:
        idx = TILE_TO_ID.get(t)
        if idx is not None: mask[A_ANGANG] = 1.0
    for t in so.get("bugang") or []:
        idx = TILE_TO_ID.get(t)
        if idx is not None: mask[A_BUGANG] = 1.0
    return mask


class EnvClient:
    """单环境客户端：一个 Node env-runner 进程 = 一个牌局槽位"""

    def __init__(self, runner_path: str = "scripts/env-runner.ts", cwd: str = ".",
                 tsx_path: str = None, shaping: bool = True):
        tsx = tsx_path or TSX_PATH
        self.shaping = shaping
        self.proc = subprocess.Popen(
            [tsx, runner_path], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, bufsize=1, cwd=cwd)
        self.game_id: Optional[int] = None
        self._last_view: Optional[dict] = None
        self._last_mask: Optional[np.ndarray] = None
        self.round = 0
        self.learner_seat = 0
        self._seed_seq = None  # 外部设定；自增兜底
        self._games_played = 0
        self._gamma = 0.995

    def _rpc(self, msg: dict) -> dict:
        self.proc.stdin.write(json.dumps(msg) + "\n")
        self.proc.stdin.flush()
        return self._readline_json()

    def _readline_json(self) -> dict:
        line = self.proc.stdout.readline()
        if not line:
            raise RuntimeError("env-runner died")
        return json.loads(line)

    def reset(self, seed: int = None, round: int = None, learner_seat: int = 0):
        if round is not None:
            self.round = round
        if learner_seat != self.learner_seat:
            self.learner_seat = learner_seat
        if seed is None:
            # 禁止回落 runner 的 seed=1：自增确定性序列
            self._games_played += 1
            seed = (self._seed_seq if self._seed_seq is not None else 1) \
                + self._games_played * 104729  # 局数增量（与环境偏移互质，不撞种）
        msg = {"cmd": "reset", "round": self.round, "learnerSeat": self.learner_seat,
               "seed": int(seed)}
        r = self._rpc(msg)
        self.game_id = r["gameId"]
        self._last_mask = _b64_u8(r["legalMaskB64"])
        # 初态势初始化：runner 侧算好回传（无塑形丢失）
        self._prev_shanten = r.get("shanten", 0)
        obs = _b64_f32(r["flatObsB64"])
        self._last_view = r.get("view")  # 仅 reset 带 view（跨语言对照用）
        info = {}
        if r.get("done"):
            info.update(r.get("info") or {})
        return obs, info

    def send_step(self, action: int):
        """只发不读（批量并行基础）：调用方随后必须 read_step_response"""
        self.proc.stdin.write(json.dumps(
            {"cmd": "step", "gameId": self.game_id, "action": int(action)}) + "\n")

    def read_step_response(self):
        r = self._readline_json()
        if not r.get("ok"):
            raise RuntimeError(r.get("error"))
        self._last_mask = _b64_u8(r["legalMaskB64"])
        # 向听由 Node 侧单次计算回传（Python 零解析，吞吐关键）
        # done 时 runner 不发 flatObs（省一次白算），obs 由调用方 auto-reset 提供
        if r["done"]:
            obs = None
        else:
            obs = _b64_f32(r["flatObsB64"])
        reward = r["reward"]
        info = r.get("info") or {}

        # ---- 势函数向听塑形（γΦ(s')-Φ(s)，Φ = -0.02 * shanten；终局 Φ=0）----
        gamma = self._gamma
        if not r["done"]:
            # illegal 步状态不变：runner 回传当前 shanten，γΦ-Φ 自然为 0
            cur_sh = r.get("shanten", 0)
            prev_sh = self._prev_shanten if self._prev_shanten is not None else cur_sh
            if self.shaping:
                phi_prev = -0.02 * prev_sh
                phi_cur = -0.02 * cur_sh
                reward += gamma * phi_cur - phi_prev
            self._prev_shanten = cur_sh
        else:
            if self.shaping and self._prev_shanten is not None:
                # 终局 Φ=0：本转移补 +0.02*shanten_last
                reward += 0.02 * self._prev_shanten
            self._prev_shanten = None
        return obs, reward, r["done"], False, info

    def step(self, action: int):
        self.send_step(action)
        return self.read_step_response()

    def legal_mask(self) -> np.ndarray:
        if self._last_mask is not None and self._last_mask.size:
            return self._last_mask
        if self._last_view is not None:
            return mask_from_view(self._last_view)
        return np.ones(ACTION_DIM, dtype=np.float32)

    def close(self):
        try:
            self.proc.kill()
            self.proc.wait(timeout=5)
        except Exception:
            try:
                self.proc.kill()
            except Exception:
                pass


class ParallelEnvs:
    """并行多环境；终局自动轮换庄家重置（gym auto-reset 语义）"""

    def __init__(self, n: int, runner_path: str = "scripts/env-runner.ts", cwd: str = ".",
                 base_seed: int = 0, tsx_path: str = None, shaping: bool = True):
        self.envs = [EnvClient(runner_path, cwd, tsx_path, shaping) for _ in range(n)]
        self.n = n
        self.rounds = [0] * n
        for i, e in enumerate(self.envs):
            e._seed_seq = base_seed + i * 7919  # 环境偏移（质数，与局数增量 104729 互质）
        self.obs_list = self._batched_reset([(base_seed + i * 7919, 0) for i in range(n)])

    def _batched_reset(self, specs: List[Tuple[Optional[int], int]]):
        """批量 reset：先发后读（与 step 同样的同步屏障）"""
        for e, (seed, rnd) in zip(self.envs, specs):
            msg = {"cmd": "reset", "round": rnd, "learnerSeat": 0}
            if seed is not None:
                msg["seed"] = int(seed)
            e.proc.stdin.write(json.dumps(msg) + "\n")
        self.envs[0].proc.stdin.flush()
        # flush 全部
        for e in self.envs:
            e.proc.stdin.flush()
        obs_list = []
        for e in self.envs:
            r = e._readline_json()
            e.game_id = r["gameId"]
            e._last_mask = _b64_u8(r["legalMaskB64"])
            e._prev_shanten = r.get("shanten", 0)
            obs_list.append(_b64_f32(r["flatObsB64"]))
        return obs_list

    def reset_all(self):
        # 继续用各自的自增种子序列（_seed_seq + games_played）
        specs = [(None, self.rounds[i]) for i in range(self.n)]
        self.obs_list = self._batched_reset(specs)
        return self.obs_list

    def step(self, actions: List[int]):
        """批量 step：先向所有 Node 进程发请求（写阶段），再统一读响应。
        Node 侧计算在 32 个进程间重叠，消除串行等待（吞吐优化核心）。"""
        # 写阶段：全部发出（不读）
        for e, a in zip(self.envs, actions):
            e.send_step(int(a))
        # 读阶段：按槽位顺序回填
        obs_list, rewards, dones, infos = [], [], [], []
        for i, e in enumerate(self.envs):
            o, r, d, _, info = e.read_step_response()
            if d:
                # 轮换庄家（round+1），auto-reset（带自增种子）
                self.rounds[i] += 1
                o, reset_info = self.envs[i].reset(round=self.rounds[i])
                info["final_obs_reward"] = r
            obs_list.append(o)
            rewards.append(r)
            dones.append(d)
            infos.append(info)
        self.obs_list = obs_list
        return obs_list, rewards, dones, infos

    def masks(self) -> np.ndarray:
        out = np.stack([e.legal_mask() for e in self.envs])
        # 全零 mask = 状态机异常（不应出现）：fail-fast 定位根因，防非法动作污染样本
        for i in range(out.shape[0]):
            if out[i].sum() == 0:
                raise RuntimeError(
                    f"env {i}: empty legal mask (learner_seat={self.envs[i].learner_seat}, "
                    f"game_id={self.envs[i].game_id}) -- 状态机异常，请排查")
        return out

    def close(self):
        for e in self.envs:
            e.close()

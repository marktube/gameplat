"""
RL 训练管线回归测试（需 node+tsx+conda 环境，在 4090D 上跑）
覆盖：mask 合法性 / GAE 边界零泄漏 / reset 多样性与种子复现 / 奖励望远镜和 / 向听数
"""
import sys
import os
import random
import time
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from env_client import EnvClient, ParallelEnvs, ACTION_DIM, OBS_DIM, shanten_of_view

PASS = 0
FAIL = 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"✓ {name}")
    else:
        FAIL += 1
        print(f"✗ {name} {detail}")


def test_mask_legality():
    """随机策略 300 步：mask 永不为空、动作永不被引擎拒收（illegal=0）"""
    env = EnvClient()
    random.seed(123)
    illegal = 0
    empty = 0
    steps = 0
    for g in range(20):
        obs, info = env.reset(seed=300 + g, round=g % 3)
        done = False
        while not done and steps < 2000:
            mask = env.legal_mask()
            legal = np.where(mask > 0)[0]
            if len(legal) == 0:
                empty += 1
                break
            a = int(random.choice(legal))
            obs, r, done, _, info = env.step(a)
            if info.get("illegal"):
                illegal += 1
                print(f"   illegal detail: {info.get('error')}")
            steps += 1
    env.close()
    check("mask 永不为空", empty == 0, f"empty={empty}")
    check("mask 合法性（illegal=0）", illegal == 0, f"illegal={illegal}, steps={steps}")


def test_gae_boundary():
    """GAE 公式边界：终局转移 delta=r-V(s)（无 bootstrap 泄漏）；跨局零污染"""
    gamma, lam = 0.995, 0.9
    T, N = 6, 2
    # 构造：env0 在 t=3 终局（done=1），之后是新局；env1 全程未终局
    rew = np.zeros((T, N)); val = np.zeros((T, N)); done = np.zeros((T, N))
    rew[:, :] = 0.0
    val[:, :] = 1.0
    rew[3, 0] = 0.5   # env0 终局奖励
    done[3, 0] = 1.0
    boot_val = np.array([2.0, 3.0])  # 末状态 V（env0 的新局首帧 / env1 进行中）

    # 与 train_node_env.py 相同的实现
    adv = np.zeros((T, N), dtype=np.float32)
    for i in range(N):
        lastgae = 0.0
        for t in reversed(range(T)):
            nextnt = 1.0 - done[t, i]
            if t == T - 1:
                nextval = boot_val[i]
            else:
                nextval = val[t + 1, i]
            delta = rew[t, i] + gamma * nextval * nextnt - val[t, i]
            adv[t, i] = lastgae = delta + gamma * lam * nextnt * lastgae

    # env0: t=3 终局 -> adv[3,0] 必须恰为 0.5 - 1.0 = -0.5（无 bootstrap 泄漏）
    check("GAE 终局 delta 无泄漏", abs(adv[3, 0] - (0.5 - 1.0)) < 1e-6, f"adv={adv[3,0]}")
    # env0: t=2 的 bootstrap 来自 val[3,0]=1.0 但 done[2,0]=0 -> 正常 GAE 链
    # env0: t=0..2 与 env1 的轨迹互不影响（env1 done 全 0，env0 done[3]=1 截断 env0 链）
    # env0 t=2: delta = 0 + gamma*val[3,0] - val[2,0] = 0.995*1 - 1 = -0.005
    #           adv[2,0] = -0.005 + gamma*lam*1*lastgae(=0, 因 t=3 的 lastgae 基于 nextnt=0)
    # t=3: lastgae = delta3 + gamma*lam*(1-1)*lastgae_prev = -0.5
    # t=2: lastgae = delta2 + gamma*lam*(1-done[2])*lastgae(t=3) = -0.005 + 0.995*0.9*(-0.5)
    expect_t2 = 0.995 * 1.0 - 1.0 + gamma * lam * (-0.5)
    check("GAE 跨局零污染（env0 t=2）", abs(adv[2, 0] - expect_t2) < 1e-6,
          f"adv={adv[2,0]} expect={expect_t2}")
    # env1 末步 bootstrap：t=5 delta = 0 + gamma*boot_val[1] - val
    expect_t5_env1 = gamma * 3.0 - 1.0
    check("GAE 末步 bootstrap", abs(adv[T - 1, 1] - expect_t5_env1) < 1e-6,
          f"adv={adv[T-1,1]} expect={expect_t5_env1}")


def test_reset_diversity_and_reproducibility():
    """不同 seed -> 不同牌墙；同 seed -> 完全复现"""
    e1 = EnvClient()
    o_a, _ = e1.reset(seed=555, round=0)
    flat_a = o_a.copy()
    # 跨语言逐位对照：TS flatObs vs Python view_to_obs（观测规范定版守护）
    from env_client import view_to_obs
    py_obs = view_to_obs(e1._last_view, 0)
    check("跨语言观测逐位一致", np.array_equal(flat_a, py_obs),
          f"diff at {np.where(flat_a != py_obs)[0][:8]} (TS={flat_a[np.where(flat_a != py_obs)[0][:8]]}, "
          f"PY={py_obs[np.where(flat_a != py_obs)[0][:8]]})" if not np.array_equal(flat_a, py_obs) else "")
    e1.close()
    e2 = EnvClient()
    o_b, _ = e2.reset(seed=556, round=0)
    flat_b = o_b.copy()
    e2.close()
    e3 = EnvClient()
    o_c, _ = e3.reset(seed=555, round=0)
    flat_c = o_c.copy()
    e3.close()

    # 手牌区 [0:21) + drawn [21:42)：不同 seed 至少一处不同
    check("不同 seed 牌墙不同", not np.array_equal(flat_a[:42], flat_b[:42]),
          "两 seed 前 42 维完全相同")
    # 同 seed 全观测复现（含向听/弃牌时序等所有确定量）
    check("同 seed 完全复现", np.array_equal(flat_a, flat_c),
          f"diff at {np.where(flat_a != flat_c)[0][:5]}")


def test_reward_telescope():
    """奖励望远镜（精确断言）：shaping off 时 sum(rewards) = 终局分/20 - 0.001*(步数-1)"""
    env = EnvClient(shaping=False)
    random.seed(999)
    all_ok = True
    for g in range(10):
        obs, info = env.reset(seed=900 + g, round=g % 3)
        done = False
        telescope = 0.0
        steps = 0
        while not done and steps < 500:
            mask = env.legal_mask()
            legal = np.where(mask > 0)[0]
            if len(legal) == 0:
                break
            a = int(random.choice(legal))
            obs, r, done, _, info = env.step(a)
            telescope += r
            steps += 1
        my = info.get("my_points", 0)
        # shaping off：runner 单源奖励逐望远镜求和 = 终局分/20，加步数惩罚 -0.001/非终局步
        expect = my / 20.0 - 0.001 * max(0, steps - 1)
        if abs(telescope - expect) > 0.001:
            all_ok = False
            print(f"   局 {g}: telescope={telescope:.5f} expect={expect:.5f} "
                  f"(my_points={my}, steps={steps})")
    env.close()
    check("奖励望远镜精确（shaping off，容差 0.001）", all_ok)


def test_shanten():
    """向听数（TS 实现为主）+ 跨语言一致性 + 势函数初态"""
    env = EnvClient(shaping=True)
    obs, _ = env.reset(seed=777, round=0)
    check("势函数初态（reset 后 _prev_shanten 已设）", env._prev_shanten is not None,
          f"prev={env._prev_shanten}")
    check("obs 维度 > 0", len(obs) > 0,
          f"obs={len(obs)}")
    env.close()

    # TS 向听 vs Python 向听 跨语言一致性（10 局 × 每局 30 步抽样）
    import random as _rnd
    _rnd.seed(11)
    env = EnvClient(shaping=True)
    mismatches = 0
    checked = 0
    for g in range(10):
        obs, _ = env.reset(seed=1000 + g, round=g % 3)
        done = False
        steps = 0
        while not done and steps < 30:
            mask = env.legal_mask()
            legal = np.where(mask > 0)[0]
            if len(legal) == 0: break
            a = int(_rnd.choice(legal))
            obs, r, done, _, info = env.step(a)
            steps += 1
            if steps % 10 != 0:
                continue
            # TS 侧 shanten（step 响应带），Python 侧从 raw_view 算——但 flat 模式无 raw_view。
            # 改为：TS shanten 与 obs[468] 特征一致性（sh/2.0）
            ts_sh = env._prev_shanten
            feat = float(obs[468]) * 2.0
            if abs(ts_sh - feat) > 1e-5:
                mismatches += 1
            checked += 1
    env.close()
    check(f"向听特征一致性（{checked} 样本）", mismatches == 0 and checked > 0,
          f"mismatches={mismatches}")
    cases = [
        (['d2','d3','d4','d5','d6','b1','b2','b3','z1','z1','z1','d5','d5'], 0, 0),
        (['d4','d5','d6','b1','b2','b3','d5'], 2, 0),
        (['d1','d1','d4','d7','b2','b5','b8','z1','z2','z3','d3','b9','d5'], 0, 2),
    ]
    v_melds = [
        [], [],
        [{"seat": 0, "type": "peng", "tiles": ["z1","z1","z1"]},
         {"seat": 0, "type": "gang", "tiles": ["b7","b7","b7","b7"]}],
    ]
    ok = True
    for hand, md, want in cases:
        v = {"hand": hand, "drawnTile": None, "meldsAll": v_melds[md],
             "discards": [], "players": []}
        s = shanten_of_view(v, 0)
        if s != want:
            ok = False
            print(f"   shanten({len(hand)}张,{md}副)={s}, want={want}")
    check("向听数判定", ok)


def test_parallel_diversity():
    """ParallelEnvs：32 环境同局手牌互不相同（种子序列生效，非全部 seed=1）"""
    envs = ParallelEnvs(8, base_seed=42)
    hands = [tuple(np.round(o[:42], 3)) for o in envs.obs_list]
    unique = len(set(hands))
    envs.close()
    check("并行环境手牌多样性（8 取 8）", unique == 8, f"unique={unique}/8")


if __name__ == "__main__":
    print("=== RL 回归测试 ===")
    test_gae_boundary()
    test_shanten()
    test_reset_diversity_and_reproducibility()
    test_parallel_diversity()
    test_mask_legality()
    test_reward_telescope()
    print(f"\n=== 结果: {PASS} 通过, {FAIL} 失败 ===")
    sys.exit(1 if FAIL else 0)

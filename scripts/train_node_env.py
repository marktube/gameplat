"""
Self-Play PPO v8 —— 卡五星（Node env-runner + 分轨 GAE）
修复（对应审查 P0）：
- P0-2 存当前 obs（动作实际所处状态），非 next_obs
- P0-3 [T, N] 分轨 GAE + 末步 bootstrap V(s_T)
- P0-5 eval: argmax + 固定种子配对复赛（同一牌墙三座位轮换）+ EV 主指标
- 奖励单源（runner），Python 只加势函数向听塑形（env_client 内）
- 熵系数退火 0.03 -> 0.005；滚动窗口统计
"""
import argparse
import os
import random
import sys
import time

import numpy as np
import torch
import torch.nn as nn
import torch.optim as optim
from torch.distributions import Categorical
from torch.utils.tensorboard import SummaryWriter

sys.path.append(os.path.dirname(os.path.abspath(__file__)))
from env_client import ParallelEnvs, ACTION_DIM, TSX_PATH




def compute_gae(rew_buf, val_buf, done_buf, boot_val, gamma, gae_lambda):
    """分轨 GAE（[T, N]），done_buf[t]=1 表示转移 t 终局（禁 bootstrap）。
    独立函数便于回归测试直接 import 验证边界。"""
    T, N = rew_buf.shape
    adv = np.zeros((T, N), dtype=np.float32)
    for i in range(N):
        lastgae = 0.0
        for t in reversed(range(T)):
            nextnt = 1.0 - done_buf[t, i]
            if t == T - 1:
                nextval = boot_val[i]
            else:
                nextval = val_buf[t + 1, i]
            delta = rew_buf[t, i] + gamma * nextval * nextnt - val_buf[t, i]
            adv[t, i] = lastgae = delta + gamma * gae_lambda * nextnt * lastgae
    return adv


def layer_init(layer, std=np.sqrt(2), bias_const=0.0):
    torch.nn.init.orthogonal_(layer.weight, std)
    torch.nn.init.constant_(layer.bias, bias_const)
    return layer


class Agent(nn.Module):
    def __init__(self, obs_dim, action_dim, hidden=256):
        super().__init__()
        self.body = nn.Sequential(
            layer_init(nn.Linear(obs_dim, 512)), nn.ReLU(),
            layer_init(nn.Linear(512, 512)), nn.ReLU(),
        )
        self.actor = nn.Sequential(
            layer_init(nn.Linear(512, hidden)), nn.ReLU(),
            layer_init(nn.Linear(hidden, action_dim), std=0.01),
        )
        self.critic = nn.Sequential(
            layer_init(nn.Linear(512, hidden)), nn.ReLU(),
            layer_init(nn.Linear(hidden, 1), std=1.0),
        )

    def evaluate(self, x, action, mask):
        f = self.body(x)
        logits = self.actor(f) + (mask - 1) * 1e9
        dist = Categorical(logits=logits)
        return dist.log_prob(action), dist.entropy(), self.critic(f).squeeze(-1)

    def act(self, x, mask):
        f = self.body(x)
        logits = self.actor(f) + (mask - 1) * 1e9
        dist = Categorical(logits=logits)
        a = dist.sample()
        return a, dist.log_prob(a), dist.entropy(), self.critic(f).squeeze(-1)

    def act_greedy(self, x, mask):
        f = self.body(x)
        logits = self.actor(f) + (mask - 1) * 1e9
        return int(torch.argmax(logits).item())


def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument("--exp-name", type=str, default="kawuxing_v8")
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--num-envs", type=int, default=32)
    p.add_argument("--rollout-steps", type=int, default=512)
    p.add_argument("--total-updates", type=int, default=2500)
    p.add_argument("--learning-rate", type=float, default=5e-5)
    p.add_argument("--gamma", type=float, default=0.995)
    p.add_argument("--gae-lambda", type=float, default=0.9)
    p.add_argument("--clip-coef", type=float, default=0.2)
    p.add_argument("--ent-coef-start", type=float, default=0.02)
    p.add_argument("--ent-coef-end", type=float, default=0.005)
    p.add_argument("--vf-coef", type=float, default=0.5)
    p.add_argument("--max-grad-norm", type=float, default=0.5)
    p.add_argument("--update-epochs", type=int, default=3)
    p.add_argument("--num-minibatches", type=int, default=8)
    p.add_argument("--target-kl", type=float, default=0.02)
    p.add_argument("--hidden", type=int, default=256)
    p.add_argument("--eval-interval", type=int, default=50)
    p.add_argument("--eval-episodes", type=int, default=99)
    p.add_argument("--save-interval", type=int, default=50)
    p.add_argument("--model-dir", type=str, default="./models_v8")
    p.add_argument("--runner", type=str, default="scripts/env-runner.ts")
    p.add_argument("--resume", type=str, default="",
                   help="断点续训：载入 ckpt（含 optimizer/update/global_step/best_ev）")
    p.add_argument("--tsx-path", type=str, default=TSX_PATH)
    return p.parse_args()


def evaluate_paired(agent, device, episodes, runner, tsx_path, seed0=900000):
    """配对复赛：固定种子序列，同一牌墙以 learner 坐标 0/1/2 各打一次，
    庄家也随座位轮换，消除先手偏差。主指标 EV（平均得分），辅助胜率。"""
    from env_client import EnvClient
    agent.eval()
    evs, wins, losses, draws = [], 0, 0, 0
    # 真配对复赛：同一 seed（牌墙）被三座位各打一次，组内对比消除牌运
    # 进程复用：整个 eval 用一个 EnvClient（reset 换局，不再每局冷启动 tsx）
    env = EnvClient(runner, tsx_path=tsx_path, shaping=False)
    n_groups = max(1, episodes // 3)
    try:
        for group in range(n_groups):
            seed = seed0 + group
            for learner_seat in range(3):
                # dealer 与 learner 独立轮换：round 随 group 转而不随 learner
                obs, _ = env.reset(seed=seed, round=group % 3,
                                   learner_seat=learner_seat)
                done = False
                info = {}
                while not done:
                    mask = env.legal_mask()
                    legal = np.where(mask > 0)[0]
                    if len(legal) == 0:
                        break
                    x = torch.tensor(obs, device=device, dtype=torch.float32).unsqueeze(0)
                    m = torch.tensor(mask, device=device).unsqueeze(0)
                    with torch.no_grad():
                        action = agent.act_greedy(x, m)
                    obs, r, done, _, info = env.step(action)
                pts = info.get("my_points", 0)
                evs.append(pts)
                res = info.get("game_result", "draw")
                if res == "win": wins += 1
                elif res == "loss": losses += 1
                else: draws += 1
    finally:
        env.close()
    agent.train()
    ev = float(np.mean(evs)) if evs else 0.0
    wr = wins / (wins + losses) if wins + losses else 0.0
    return ev, wr, wins, losses, draws


def main():
    args = parse_args()
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"Device: {device}")
    random.seed(args.seed); np.random.seed(args.seed); torch.manual_seed(args.seed)
    os.makedirs(args.model_dir, exist_ok=True)
    writer = SummaryWriter(f"runs/{args.exp_name}_{int(time.time())}")

    # 每 update 转移数恒定校验：num_envs × rollout_steps = 16384
    # （防只调 num-envs 致 PPO batch 膨胀、等效训练量漂移）
    EXPECTED_BATCH = 16384
    if args.num_envs * args.rollout_steps != EXPECTED_BATCH:
        auto_steps = EXPECTED_BATCH // args.num_envs
        if EXPECTED_BATCH % args.num_envs == 0:
            print(f"[warn] rollout_steps 自动调整 {args.rollout_steps} -> {auto_steps} "
                  f"（保持每 update {EXPECTED_BATCH} 转移）")
            args.rollout_steps = auto_steps
        else:
            raise ValueError(f"num_envs({args.num_envs}) 无法整除 {EXPECTED_BATCH}，"
                             f"请调整 num_envs 或 rollout_steps")
    envs = ParallelEnvs(args.num_envs, args.runner, tsx_path=args.tsx_path,
                         base_seed=args.seed)
    for e in envs.envs:
        e._gamma = args.gamma
    obs_dim = len(envs.obs_list[0])
    print(f"Obs {obs_dim}, Actions {ACTION_DIM}, Envs {args.num_envs}")

    agent = Agent(obs_dim, ACTION_DIM, args.hidden).to(device)
    opt = optim.Adam(agent.parameters(), lr=args.learning_rate, eps=1e-5)

    best_ev = -1e9
    start_update = 1
    if args.resume:
        if not os.path.exists(args.resume):
            raise FileNotFoundError(f"--resume 路径不存在: {args.resume}")
        # map_location=cpu：rng ByteTensor 必须留 CPU（set_rng_state 要求），
        # 模型/优化器张量由 load_state_dict 自动搬运到参数设备
        ck = torch.load(args.resume, map_location="cpu", weights_only=False)
        agent.load_state_dict(ck["model_state_dict"])
        if "optimizer_state_dict" in ck:
            opt.load_state_dict(ck["optimizer_state_dict"])
        start_update = ck.get("update", 0) + 1
        best_ev = ck.get("best_ev", -1e9)
        # 恢复 RNG（python/numpy/torch/cuda）
        rng = ck.get("rng")
        if rng:
            random.setstate(rng["python"])
            np.random.set_state(rng["numpy"])
            torch.set_rng_state(rng["torch"])
            if torch.cuda.is_available() and rng.get("cuda"):
                torch.cuda.set_rng_state_all(rng["cuda"])
        # 恢复环境种子序列：games_played 前移并立即重发牌（首局即新牌墙，
        # 不重放 base_seed 牌墙）。每 env 每 update 约 128 决策 / ~85 决策每局 ≈ 1.5 局
        for e in envs.envs:
            e._games_played = max(1, int(start_update * 1.5))
            e.reset(round=(start_update * 3) % 3)  # 立即用前移后的种子重发牌
        print(f"Resumed from {args.resume}: update {ck.get('update')}, "
              f"step {ck.get('global_step')}, best_ev {best_ev}")

    N = args.num_envs
    # 分轨存储：obs[T][N] 等
    obs_buf = np.zeros((args.rollout_steps, N, obs_dim), dtype=np.float32)
    act_buf = np.zeros((args.rollout_steps, N), dtype=np.int64)
    lp_buf = np.zeros((args.rollout_steps, N), dtype=np.float32)
    val_buf = np.zeros((args.rollout_steps, N), dtype=np.float32)
    rew_buf = np.zeros((args.rollout_steps, N), dtype=np.float32)
    done_buf = np.zeros((args.rollout_steps, N), dtype=np.float32)
    mask_buf = np.zeros((args.rollout_steps, N, ACTION_DIM), dtype=np.float32)
    # 每环境末状态（bootstrap 用）
    last_obs = [o for o in envs.obs_list]

    global_step = (start_update - 1) * args.num_envs * args.rollout_steps
    t0 = time.time()
    # 滚动窗口统计
    win_hist, loss_hist, draw_hist = [], [], []
    abnormal_count = 0

    for update in range(start_update, args.total_updates + 1):
        frac = 1.0 - (update - 1) / args.total_updates
        opt.param_groups[0]["lr"] = frac * args.learning_rate
        ent_coef = args.ent_coef_end + (args.ent_coef_start - args.ent_coef_end) * frac

        for t in range(args.rollout_steps):
            # P0-2：step 之前快照当前 obs（动作所真实处的状态）
            cur_obs_snapshot = [o.copy() for o in envs.obs_list]
            masks = envs.masks()
            x = torch.tensor(np.stack(envs.obs_list), device=device, dtype=torch.float32)
            m = torch.tensor(masks, device=device)
            with torch.no_grad():
                a, lp, ent, v = agent.act(x, m)
            actions = a.cpu().numpy()

            obs_list, rewards, dones, infos = envs.step(actions)

            for i in range(N):
                obs_buf[t, i] = cur_obs_snapshot[i]
                act_buf[t, i] = int(actions[i])
                lp_buf[t, i] = lp[i].item()
                val_buf[t, i] = v[i].item()
                rew_buf[t, i] = rewards[i]
                done_buf[t, i] = 1.0 if dones[i] else 0.0
                mask_buf[t, i] = masks[i]
                inf = infos[i]
                res = inf.get("game_result")
                if res == "win": win_hist.append(1)
                elif res == "loss": loss_hist.append(1)
                elif res == "draw": draw_hist.append(1)
                if inf.get("abnormal"): abnormal_count += 1
                if inf.get("final_obs_reward") is not None:
                    # done 转移的 reward 是终局分，auto-reset 的 next obs 不影响本条
                    pass
                last_obs[i] = envs.obs_list[i]
            global_step += N

        # ---- 分轨 GAE（P0-3）：每 env 独立列，末步 bootstrap ----
        with torch.no_grad():
            x_last = torch.tensor(np.stack(last_obs), device=device, dtype=torch.float32)
            m_last = torch.tensor(envs.masks(), device=device)
            f = agent.body(x_last)
            boot_val = agent.critic(f).squeeze(-1).cpu().numpy()  # [N]

        adv_buf = compute_gae(rew_buf, val_buf, done_buf, boot_val,
                              args.gamma, args.gae_lambda)

        # flatten（分轨后 flatten 保序：env 内连续）
        b_obs = torch.tensor(obs_buf.reshape(-1, obs_dim), device=device, dtype=torch.float32)
        b_act = torch.tensor(act_buf.reshape(-1), device=device, dtype=torch.long)
        b_lp = torch.tensor(lp_buf.reshape(-1), device=device, dtype=torch.float32)
        b_ret = torch.tensor((adv_buf + val_buf).reshape(-1), device=device, dtype=torch.float32)
        b_val = torch.tensor(val_buf.reshape(-1), device=device, dtype=torch.float32)
        b_adv = torch.tensor(adv_buf.reshape(-1), device=device, dtype=torch.float32)
        b_mask = torch.tensor(mask_buf.reshape(-1, ACTION_DIM), device=device, dtype=torch.float32)
        b_adv = (b_adv - b_adv.mean()) / (b_adv.std() + 1e-8)

        # ---- PPO（KL 跨 epoch 持久熔断）----
        n = b_obs.shape[0]
        b_inds = np.arange(n)
        kl_broken = False
        for epoch in range(args.update_epochs):
            if kl_broken:
                break
            np.random.shuffle(b_inds)
            mb_size = max(256, n // args.num_minibatches)
            for start in range(0, n, mb_size):
                mb = b_inds[start:start + mb_size]
                if len(mb) < 64:
                    continue
                newlp, entropy, newval = agent.evaluate(b_obs[mb], b_act[mb], b_mask[mb])
                ratio = (newlp - b_lp[mb]).exp()
                approx_kl = ((ratio - 1) - (newlp - b_lp[mb])).mean().item()
                pg1 = -b_adv[mb] * ratio
                pg2 = -b_adv[mb] * torch.clamp(ratio, 1 - args.clip_coef, 1 + args.clip_coef)
                pg_loss = torch.max(pg1, pg2).mean()
                v_loss = 0.5 * ((newval - b_ret[mb]) ** 2).mean()
                e_loss = entropy.mean()
                loss = pg_loss - ent_coef * e_loss + args.vf_coef * v_loss
                opt.zero_grad()
                loss.backward()
                nn.utils.clip_grad_norm_(agent.parameters(), args.max_grad_norm)
                opt.step()
                if args.target_kl and approx_kl > args.target_kl:
                    kl_broken = True
                    break

        # ---- 日志（滚动窗口）----
        if update % 5 == 0:
            el = time.time() - t0
            w, l, d = (len(win_hist), len(loss_hist), len(draw_hist))
            writer.add_scalar("losses/policy", pg_loss.item(), global_step)
            writer.add_scalar("losses/value", v_loss.item(), global_step)
            writer.add_scalar("losses/entropy", e_loss.item(), global_step)
            writer.add_scalar("losses/approx_kl", approx_kl, global_step)
            writer.add_scalar("charts/ent_coef", ent_coef, global_step)
            print(f"Update {update}/{args.total_updates} | step {global_step} | loss {loss.item():.3f} "
                  f"| kl {approx_kl:.4f} | w/l/d {w}/{l}/{d} | abnormal {abnormal_count} | {el:.0f}s")

        # ---- 评估（配对复赛 + EV 主指标）----
        if update % args.eval_interval == 0:
            ev, wr, w, l, d = evaluate_paired(agent, device, args.eval_episodes,
                                              args.runner, args.tsx_path)
            writer.add_scalar("eval/ev", ev, global_step)
            writer.add_scalar("eval/win_rate", wr, global_step)
            print(f"== Eval @{global_step}: EV={ev:+.3f} win_rate={wr:.2%} (w{l and w} l{l} d{d}) ==")
            if ev > best_ev:
                best_ev = ev
                torch.save({"model_state_dict": agent.state_dict(),
                            "optimizer_state_dict": opt.state_dict(),
                            "ev": ev, "global_step": global_step, "update": update,
                            "best_ev": best_ev,
                            "rng": {"python": random.getstate(),
                                    "numpy": np.random.get_state(),
                                    "torch": torch.get_rng_state(),
                                    "cuda": torch.cuda.get_rng_state_all() if torch.cuda.is_available() else None}},
                           f"{args.model_dir}/best.pt")
                print(f"   saved best (EV={ev:+.3f})")
            # 滚动窗口清空：只看近期
            win_hist.clear(); loss_hist.clear(); draw_hist.clear()

        if update % args.save_interval == 0:
            torch.save({"model_state_dict": agent.state_dict(),
                        "optimizer_state_dict": opt.state_dict(),
                        "global_step": global_step, "update": update,
                        "best_ev": best_ev,
                        "rng": {"python": random.getstate(),
                                "numpy": np.random.get_state(),
                                "torch": torch.get_rng_state(),
                                "cuda": torch.cuda.get_rng_state_all() if torch.cuda.is_available() else None}},
                       f"{args.model_dir}/ckpt_{update}.pt")

    torch.save({"model_state_dict": agent.state_dict()}, f"{args.model_dir}/final.pt")
    envs.close()
    writer.close()
    print(f"Done. Best EV: {best_ev:+.3f}")


if __name__ == "__main__":
    main()

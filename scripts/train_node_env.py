"""
Self-Play PPO v6 —— Node env-runner 环境版
- ParallelEnvs（每环境一个 Node 进程，进程级并行）
- 座位 0 学习，座位 1/2 启发式 AI（env-runner 内置）
- 稠密奖励（杠分差）+ 终局大奖励
- eval 每 N update 对阵 AI（argmax 策略）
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
from env_client import ParallelEnvs, ACTION_DIM, OBS_DIM, action_to_engine, ID_TO_TILE, TSX_PATH


def layer_init(layer, std=np.sqrt(2), bias_const=0.0):
    torch.nn.init.orthogonal_(layer.weight, std)
    torch.nn.init.constant_(layer.bias, bias_const)
    return layer


class Agent2(nn.Module):
    """简化：无 LSTM（观察序列短，MLP 足够 v6 起步）"""
    def __init__(self, obs_dim, action_dim, hidden=256):
        super().__init__()
        self.body = nn.Sequential(
            layer_init(nn.Linear(obs_dim, 512)), nn.ReLU(),
            layer_init(nn.Linear(512, 512)), nn.ReLU(),
        )
        self.actor = nn.Sequential(
            layer_init(nn.Linear(512, 256)), nn.ReLU(),
            layer_init(nn.Linear(256, action_dim), std=0.01),
        )
        self.critic = nn.Sequential(
            layer_init(nn.Linear(512, 256)), nn.ReLU(),
            layer_init(nn.Linear(256, 1), std=1.0),
        )

    def evaluate(self, x, action, mask):
        f = self.body(x)
        logits = self.actor(f) + (mask - 1) * 1e9
        dist = Categorical(logits=logits)
        logp = dist.log_prob(action)
        ent = dist.entropy()
        val = self.critic(f).squeeze(-1)
        return logp, ent, val

    def act(self, x, mask):
        f = self.body(x)
        logits = self.actor(f) + (mask - 1) * 1e9
        dist = Categorical(logits=logits)
        a = dist.sample()
        return a, dist.log_prob(a), dist.entropy(), self.critic(f).squeeze(-1)


def evaluate_vs_bot(agent, device, episodes=100):
    agent.eval()
    wins = losses = draws = 0
    from env_client import EnvClient
    env = EnvClient(tsx_path=TSX_PATH)
    for ep in range(episodes):
        obs, _ = env.reset()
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
                a, _, _, _ = agent.act(x, m)
            obs, r, done, trunc, info = env.step(int(a.item()))
        res = info.get("game_result", "unknown")
        if res == "win": wins += 1
        elif res == "loss": losses += 1
        else: draws += 1
    env.close()
    agent.train()
    wr = wins / (wins + losses) if wins + losses else 0.0
    return wr, wins, losses, draws


def parse_args():
    p = argparse.ArgumentParser()
    p.add_argument("--exp-name", type=str, default="kawuxing_node_v6")
    p.add_argument("--seed", type=int, default=42)
    p.add_argument("--num-envs", type=int, default=32)
    p.add_argument("--rollout-steps", type=int, default=512)  # 总转移数/rollout
    p.add_argument("--total-updates", type=int, default=3000)
    p.add_argument("--learning-rate", type=float, default=5e-5)
    p.add_argument("--gamma", type=float, default=0.995)
    p.add_argument("--gae-lambda", type=float, default=0.9)
    p.add_argument("--clip-coef", type=float, default=0.2)
    p.add_argument("--ent-coef", type=float, default=0.03)
    p.add_argument("--vf-coef", type=float, default=0.5)
    p.add_argument("--max-grad-norm", type=float, default=0.5)
    p.add_argument("--update-epochs", type=int, default=3)
    p.add_argument("--num-minibatches", type=int, default=8)
    p.add_argument("--target-kl", type=float, default=0.02)
    p.add_argument("--hidden", type=int, default=256)
    p.add_argument("--eval-interval", type=int, default=20)
    p.add_argument("--eval-episodes", type=int, default=100)
    p.add_argument("--save-interval", type=int, default=50)
    p.add_argument("--model-dir", type=str, default="./models_v6")
    p.add_argument("--runner", type=str, default="scripts/env-runner.ts")
    p.add_argument("--tsx-path", type=str, default="/home/yanchaoliu/.local/npm/bin/tsx")
    return p.parse_args()


def main():
    args = parse_args()
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print(f"Device: {device}")
    random.seed(args.seed); np.random.seed(args.seed); torch.manual_seed(args.seed)
    os.makedirs(args.model_dir, exist_ok=True)
    writer = SummaryWriter(f"runs/{args.exp_name}_{int(time.time())}")

    envs = ParallelEnvs(args.num_envs, args.runner, tsx_path=args.tsx_path)
    obs_dim = OBS_DIM
    action_dim = ACTION_DIM
    print(f"Obs {obs_dim}, Actions {action_dim}, Envs {args.num_envs}")

    agent = Agent2(obs_dim, action_dim, args.hidden).to(device)
    opt = optim.Adam(agent.parameters(), lr=args.learning_rate, eps=1e-5)

    global_step = 0
    best_wr = -1.0
    t0 = time.time()
    results_hist = {"win": 0, "loss": 0, "draw": 0}

    for update in range(1, args.total_updates + 1):
        # frac anneal
        frac = 1.0 - (update - 1) / args.total_updates
        opt.param_groups[0]["lr"] = frac * args.learning_rate

        # ---- Rollout（并行环境推进到收集够 rollout-steps 个转移）----
        obs_b, act_b, lp_b, val_b, rew_b, done_b, mask_b = [], [], [], [], [], [], []
        collected = 0
        while collected < args.rollout_steps:
            masks = envs.masks()
            x = torch.tensor(np.stack(envs.obs_list), device=device, dtype=torch.float32)
            m = torch.tensor(masks, device=device)
            with torch.no_grad():
                a, lp, ent, v = agent.act(x, m)
            actions = a.cpu().numpy()
            obs_list, rewards, dones, infos = envs.step(actions)
            for i in range(args.num_envs):
                obs_b.append(envs.obs_list[i])  # next obs（简化：存 next）
                act_b.append(int(actions[i]))
                lp_b.append(lp[i].item())
                val_b.append(v[i].item())
                rew_b.append(rewards[i])
                done_b.append(1.0 if dones[i] else 0.0)
                mask_b.append(masks[i])
            collected += args.num_envs
            global_step += args.num_envs
            for inf in infos:
                res = inf.get("game_result")
                if res:
                    results_hist[res] = results_hist.get(res, 0) + 1

        n = len(obs_b)
        # ---- GAE（简化：跨环境顺序近似 + 终局 bootstrap 0）----
        adv = np.zeros(n, dtype=np.float32)
        lastgae = 0.0
        for t in reversed(range(n)):
            if t == n - 1:
                nextnt, nextval = 1.0 - done_b[t], 0.0
            else:
                nextnt = 1.0 - done_b[t]
                nextval = val_b[t + 1] if not done_b[t] else 0.0
            delta = rew_b[t] + args.gamma * nextval * nextnt - val_b[t]
            adv[t] = lastgae = delta + args.gamma * args.gae_lambda * nextnt * lastgae
        ret = adv + np.array(val_b)

        b_obs = torch.tensor(np.array(obs_b), device=device, dtype=torch.float32)
        b_act = torch.tensor(act_b, device=device, dtype=torch.long)
        b_lp = torch.tensor(lp_b, device=device, dtype=torch.float32)
        b_ret = torch.tensor(ret, device=device, dtype=torch.float32)
        b_val = torch.tensor(val_b, device=device, dtype=torch.float32)
        b_adv = torch.tensor(adv, device=device, dtype=torch.float32)
        b_mask = torch.tensor(np.array(mask_b), device=device, dtype=torch.float32)
        b_adv = (b_adv - b_adv.mean()) / (b_adv.std() + 1e-8)

        # ---- PPO epochs（KL 超标跨 epoch 持久终止）----
        b_inds = np.arange(n)
        kl_broken = False
        for epoch in range(args.update_epochs):
            if kl_broken:
                break
            np.random.shuffle(b_inds)
            mb_size = max(128, n // args.num_minibatches)
            for start in range(0, n, mb_size):
                mb = b_inds[start:start + mb_size]
                if len(mb) < 32:
                    continue
                newlp, entropy, newval = agent.evaluate(b_obs[mb], b_act[mb], b_mask[mb])
                ratio = (newlp - b_lp[mb]).exp()
                approx_kl = ((ratio - 1) - (newlp - b_lp[mb])).mean().item()
                pg1 = -b_adv[mb] * ratio
                pg2 = -b_adv[mb] * torch.clamp(ratio, 1 - args.clip_coef, 1 + args.clip_coef)
                pg_loss = torch.max(pg1, pg2).mean()
                v_loss = 0.5 * ((newval - b_ret[mb]) ** 2).mean()
                e_loss = entropy.mean()
                loss = pg_loss - args.ent_coef * e_loss + args.vf_coef * v_loss
                opt.zero_grad()
                loss.backward()
                nn.utils.clip_grad_norm_(agent.parameters(), args.max_grad_norm)
                opt.step()
                if args.target_kl and approx_kl > args.target_kl:
                    kl_broken = True
                    break

        if update % 5 == 0:
            el = time.time() - t0
            writer.add_scalar("losses/policy", pg_loss.item(), global_step)
            writer.add_scalar("losses/value", v_loss.item(), global_step)
            writer.add_scalar("losses/entropy", e_loss.item(), global_step)
            writer.add_scalar("losses/approx_kl", approx_kl, global_step)
            total = sum(results_hist.values())
            wr = results_hist.get("win", 0) / max(1, results_hist.get("win", 0) + results_hist.get("loss", 0))
            writer.add_scalar("rollout/win_rate", wr, global_step)
            print(f"Update {update}/{args.total_updates} | step {global_step} | loss {loss.item():.3f} | "
                  f"kl {approx_kl:.4f} | win/loss {results_hist.get('win',0)}/{results_hist.get('loss',0)} | {el:.0f}s")

        if update % args.eval_interval == 0:
            wr, w, l, d = evaluate_vs_bot(agent, device, args.eval_episodes)
            writer.add_scalar("eval/win_rate", wr, global_step)
            print(f"== Eval @{global_step}: win_rate={wr:.2%} (win {w} loss {l} draw {d}) ==")
            if wr > best_wr:
                best_wr = wr
                torch.save({"model_state_dict": agent.state_dict(), "win_rate": wr,
                            "global_step": global_step}, f"{args.model_dir}/best.pt")
                print(f"   saved best (wr={wr:.2%})")

        if update % args.save_interval == 0:
            torch.save({"model_state_dict": agent.state_dict(), "global_step": global_step,
                        "update": update}, f"{args.model_dir}/ckpt_{update}.pt")

    torch.save({"model_state_dict": agent.state_dict()}, f"{args.model_dir}/final.pt")
    envs.close()
    writer.close()
    print(f"Done. Best win rate: {best_wr:.2%}")


if __name__ == "__main__":
    main()

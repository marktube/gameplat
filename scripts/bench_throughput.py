"""吞吐基准：测并行环境转移/秒，用于定 num_envs 与总 updates"""
import argparse
import time
import numpy as np
import sys, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from env_client import ParallelEnvs

p = argparse.ArgumentParser()
p.add_argument("--num-envs", type=int, default=32)
p.add_argument("--rollout-steps", type=int, default=512)
p.add_argument("--seconds", type=float, default=120)
p.add_argument("--runner", type=str, default="scripts/env-runner.ts")
args = p.parse_args()

envs = ParallelEnvs(args.num_envs, args.runner)
print(f"Envs: {args.num_envs}, warmup 30s...")

t0 = time.time()
n = 0
deadline = t0 + 30  # warmup
while time.time() < deadline:
    masks = envs.masks()
    actions = [int(np.random.choice(np.where(m > 0)[0])) for m in masks]
    envs.step(actions)

t0 = time.time()
n = 0
deadline = t0 + args.seconds
games = 0
while time.time() < deadline:
    masks = envs.masks()
    actions = [int(np.random.choice(np.where(m > 0)[0])) for m in masks]
    _, _, dones, _ = envs.step(actions)
    n += args.num_envs
    games += sum(dones)
t1 = time.time()

tps = n / (t1 - t0)
update_time = tps and (args.num_envs * args.rollout_steps_default if False else 0)
# 每 update 转移 = num_envs × rollout_steps（默认 512）
per_update = args.num_envs * args.rollout_steps
print(f"吞吐: {tps:.0f} 转移/秒（{args.num_envs} envs, {args.seconds}s, 完成局数 {games}）")
print(f"每 update ({per_update} 转移) 耗时: {per_update / tps:.1f} 秒")
try:
    import torch
    if torch.cuda.is_available():
        print(f"GPU 显存峰值: {torch.cuda.max_memory_allocated() // (1024*1024)} MB")
except ImportError:
    pass
print(f"2000 updates 预计: {2000 * per_update / tps / 3600:.1f} 小时")
envs.close()

#!/usr/bin/env python3
"""
Q-2 验证：`tokenMeter` 的启发式估算与模型上报 usage 的偏差。

判据（07-ACCEPTANCE Q-2）：usage 缺失时，估算与上报偏差 ≤ 10%。

方法：
  1. 解压全部会话日志，取 assistant/message 携带的 usage 作为真值。
  2. 对同一条消息的可见内容，按 dsh-token-meter 的固定启发式复算估算值
     （CHARS_PER_TOKEN=4，每块 BLOCK_OVERHEAD=4，role framing 4）。
  3. 统计估算/上报的比值分布。

为什么复算而不是调用 API：`estimateMessage` 是纯函数，规则常量可读，
复算保证可复现且不依赖宿主运行。算法与 lib/index.js 的 estimateContent /
estimateMessage 逐行对应。

注意口径：模型上报的 prompt_tokens 含完整请求（系统提示词 + 全部历史 +
工具 schema），而单条 assistant/message 的可见内容只是其中一部分。
因此本脚本**不比较绝对值**，只比较两条可比的量：
  - 消息内容字符数 → 估算 token 数
  - 同一条消息的 completion_tokens（输出侧）
两者都只覆盖「这一条消息的产出」，口径一致。
"""
import json
import os
import statistics
import subprocess
import sys
from collections import defaultdict

# 数据源可覆盖：会话日志持续增长，固定快照才能复现文档里的数字。
# 用法：Q2_SESSIONS=<dir> python3 scripts/q2-estimate-accuracy.py
SESSIONS = os.environ.get("Q2_SESSIONS") or os.path.expanduser("~/.dsh/sessions")
CHARS_PER_TOKEN = 4
BLOCK_OVERHEAD = 4
ROLE_FRAMING = 4


def iter_events(path):
    """解压 zstd 并逐行解析 JSON。"""
    try:
        raw = subprocess.run(
            ["zstd", "-dc", path], capture_output=True, check=True, timeout=60
        ).stdout
    except Exception:
        return
    for line in raw.decode("utf-8", "ignore").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            yield json.loads(line)
        except Exception:
            continue


def estimate_blocks(blocks) -> int:
    """对应 lib/index.js 的 estimateContent。"""
    total = 0
    for block in blocks or []:
        t = block.get("type")
        if t in ("text", "reasoning"):
            total += -(-len(block.get("text", "")) // CHARS_PER_TOKEN) + BLOCK_OVERHEAD
        elif t == "tool-call":
            total += (
                -(-len(block.get("name", "")) // CHARS_PER_TOKEN)
                + -(-len(block.get("arguments", "")) // CHARS_PER_TOKEN)
                + BLOCK_OVERHEAD
            )
        else:
            ref = {k: v for k, v in block.items() if k != "offloaded"}
            total += BLOCK_OVERHEAD + -(-len(json.dumps(ref, ensure_ascii=False)) // CHARS_PER_TOKEN)
    return total


def estimate_message(message) -> int:
    """对应 estimateMessage；system 角色走 estimateSystemMessage。"""
    content = message.get("content") or []
    if message.get("role") == "system":
        if not content:
            return 0
        chars = 0
        for block in content:
            if block.get("type") == "text":
                chars += len(block.get("text", ""))
            else:
                chars += len(json.dumps(block, ensure_ascii=False))
        return -(-chars // CHARS_PER_TOKEN) + ROLE_FRAMING
    return estimate_blocks(content) + ROLE_FRAMING


def main() -> None:
    samples = []          # 每条 (route, est_out, reported_out)
    missing_usage = []    # 无 usage 的消息
    per_route = defaultdict(lambda: {"n": 0, "est": 0, "rep": 0})

    files = []
    for root, _dirs, names in os.walk(SESSIONS):
        for name in names:
            if name.endswith(".jsonl.zstd"):
                files.append(os.path.join(root, name))

    for path in files:
        for event in iter_events(path):
            if event.get("type") != "assistant/message":
                continue
            data = event.get("data") or {}
            message = data.get("message") or {}
            usage = data.get("usage")

            content = message.get("content") or []
            # 输出侧 = 模型生成的全部内容块：text / reasoning / tool-call
            # tool-call 的 arguments 也是模型产出的 token，必须计入
            est_out = estimate_blocks(content) if content else 0

            route = data.get("model") or (data.get("route") or {}).get("model") or "unknown"
            if isinstance(route, dict):
                route = f"{route.get('provider','?')}/{route.get('model','?')}"

            if not usage:
                missing_usage.append((str(route), len(content)))
                continue

            reported_out = usage.get("outputTokens") or usage.get("completion_tokens") or 0
            if reported_out <= 0 or est_out <= 0:
                continue

            samples.append((str(route), est_out, reported_out))
            r = per_route[str(route)]
            r["n"] += 1
            r["est"] += est_out
            r["rep"] += reported_out

    if not samples:
        print(json.dumps({"error": "no samples", "files": len(files)}, ensure_ascii=False))
        return

    ratios = sorted(e / r for _rt, e, r in samples)
    n = len(ratios)
    pct = lambda p: ratios[min(n - 1, int(n * p))]
    within_10 = sum(1 for x in ratios if 0.9 <= x <= 1.1)

    import datetime as _dt
    result = {
        "collectedAt": _dt.datetime.now(_dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": SESSIONS,
        "files": len(files),
        "samples": n,
        "missingUsage": len(missing_usage),
        "ratio": {
            "p05": round(pct(0.05), 3),
            "p50": round(pct(0.50), 3),
            "p95": round(pct(0.95), 3),
            "min": round(ratios[0], 3),
            "max": round(ratios[-1], 3),
            "mean": round(statistics.fmean(ratios), 3),
        },
        "within10pct": within_10,
        "within10pctRatio": round(within_10 / n, 4),
        "perRoute": {
            k: {
                "n": v["n"],
                "aggregateRatio": round(v["est"] / v["rep"], 3) if v["rep"] else None,
            }
            for k, v in sorted(per_route.items(), key=lambda x: -x[1]["n"])
        },
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()

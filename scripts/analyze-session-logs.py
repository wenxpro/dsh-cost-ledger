#!/usr/bin/env python3
"""从 DSH 会话日志取证：usage 覆盖、路线分布、失败码。只统计，不输出消息内容。

用途（对应 07 的 M0 项）：
  * Q-2  assistant/message.usage 的缺失率，按路线分解
  * Q-7  额度类失败在真实路径上映射成哪个错误码
  * 基线：真实 token 分布，用来校准账本压力与 KPI-1 的分母

用法
  python3 scripts/analyze-session-logs.py                     # 打印报告
  python3 scripts/analyze-session-logs.py --out docs/archive/evidence/M0-log-baseline.md
  python3 scripts/analyze-session-logs.py --json              # 机器可读

依赖系统 `zstd` CLI（会话日志是多帧 zstd，Node 的 zstdDecompressSync 只解第一帧）。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from collections import Counter, defaultdict
from pathlib import Path

DEFAULT_ROOT = Path(os.environ.get("DSH_HOME", Path.home() / ".dsh")) / "sessions"


def session_logs(root: Path) -> list[tuple[str, Path]]:
    """每个会话目录取版本号最高的日志文件。"""
    best: dict[Path, tuple[int, Path]] = {}
    for p in root.rglob("session.v*.jsonl.zstd"):
        m = re.search(r"session\.v(\d+)\.jsonl\.zstd$", p.name)
        if not m:
            continue
        v = int(m.group(1))
        if p.parent not in best or v > best[p.parent][0]:
            best[p.parent] = (v, p)
    return [(d.name, f) for d, (_, f) in sorted(best.items())]


def read_events(path: Path) -> tuple[list[dict], int]:
    proc = subprocess.run(["zstd", "-dc", str(path)], capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(f"zstd 读取失败 {path}: {proc.stderr.decode()[:200]}")
    events, bad = [], 0
    for line in proc.stdout.decode("utf-8", "replace").splitlines():
        if not line.strip():
            continue
        try:
            events.append(json.loads(line))
        except json.JSONDecodeError:
            bad += 1
    return events, bad


TOKEN_KEYS = ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens")


def analyze(root: Path) -> dict:
    per_session = []
    routes = defaultdict(lambda: {"calls": 0, "with_usage": 0, "without_usage": 0,
                                  "inputTokens": 0, "outputTokens": 0,
                                  "cacheReadTokens": 0, "cacheWriteTokens": 0})
    kinds = Counter()
    error_codes = Counter()
    totals = Counter()
    bad_lines = 0

    for sid, path in session_logs(root):
        events, bad = read_events(path)
        bad_lines += bad
        route = ("unknown", "unknown")
        s = Counter()
        models = set()
        for e in events:
            t = e.get("type")
            totals["events"] += 1
            if t == "request/header":
                cfg = ((e.get("data") or {}).get("header") or {}).get("config") or {}
                if cfg.get("provider") and cfg.get("model"):
                    route = (cfg["provider"], cfg["model"])
            elif t == "assistant/message":
                d = e.get("data") or {}
                usage = d.get("usage")
                key = f"{route[0]}/{route[1]}"
                models.add(key)
                totals["assistant_messages"] += 1
                r = routes[key]
                r["calls"] += 1
                if usage:
                    totals["with_usage"] += 1
                    r["with_usage"] += 1
                    for k in TOKEN_KEYS:
                        v = usage.get(k) or 0
                        r[k] += v
                        totals[k] += v
                else:
                    totals["without_usage"] += 1
                    r["without_usage"] += 1
            elif t == "turn/end":
                reason = ((e.get("data") or {}).get("reason") or {})
                kind = reason.get("kind", "unknown")
                kinds[kind] += 1
                totals["turns"] += 1
                err = reason.get("error")
                if err:
                    code = err.get("code", "UNKNOWN")
                    error_codes[code] += 1
                    totals["failed_turns"] += 1
            elif t == "model/selection":
                totals["model_selections"] += 1
            elif t == "assistant/attempt":
                totals["assistant_attempts"] += 1
            elif t == "tool/call":
                totals["tool_calls"] += 1
            s["events"] += 1
        per_session.append({"session": sid, "events": s["events"],
                            "messages": sum(1 for e in events if e.get("type") == "assistant/message"),
                            "models": sorted(models)})

    return {
        "root": str(root),
        "sessions": per_session,
        "totals": dict(totals),
        "routes": {k: dict(v) for k, v in sorted(routes.items())},
        "turn_end_kinds": dict(kinds),
        "error_codes": dict(error_codes),
        "bad_lines": bad_lines,
    }


def pct(n: int, d: int) -> str:
    return f"{n / d * 100:.2f}%" if d else "—"


def render(data: dict) -> str:
    t = data["totals"]
    msgs = t.get("assistant_messages", 0)
    with_u = t.get("with_usage", 0)
    out = []
    out.append("# 会话日志取证（I1）\n")
    out.append(f"- 数据源：`{data['root']}`（多帧 zstd，`zstd -dc` 解压）")
    out.append(f"- 会话数：{len(data['sessions'])}；事件数：{t.get('events', 0)}；解析失败行：{data['bad_lines']}")
    out.append(f"- 生成命令：`python3 scripts/analyze-session-logs.py --out <本案>`\n")

    out.append("## 1. usage 覆盖（Q-2）\n")
    out.append("| 指标 | 值 |")
    out.append("|---|---|")
    out.append(f"| `assistant/message` 总数 | {msgs} |")
    out.append(f"| 带 `usage` | {with_u} |")
    out.append(f"| 不带 `usage` | {t.get('without_usage', 0)} |")
    out.append(f"| 缺失率 | {pct(t.get('without_usage', 0), msgs)} |")
    out.append(f"| `assistant/attempt`（日志中**本就无 usage**） | {t.get('assistant_attempts', 0)} |")
    out.append(f"| `turn/end` | {t.get('turns', 0)}（失败 {t.get('failed_turns', 0)}） |")
    out.append(f"| `model/selection` | {t.get('model_selections', 0)} |\n")

    out.append("## 2. 按路线分解\n")
    out.append("| 路线 | 调用 | 带 usage | input | output | cacheRead | cacheWrite |")
    out.append("|---|---|---|---|---|---|---|")
    for r, v in data["routes"].items():
        out.append(f"| `{r}` | {v['calls']} | {v['with_usage']} | {v['inputTokens']} | "
                   f"{v['outputTokens']} | {v['cacheReadTokens']} | {v['cacheWriteTokens']} |")
    out.append("")

    out.append("## 3. 回合结束与失败码（Q-7）\n")
    out.append("| `turn/end.reason.kind` | 次数 |")
    out.append("|---|---|")
    for k, v in sorted(data["turn_end_kinds"].items(), key=lambda kv: -kv[1]):
        out.append(f"| `{k}` | {v} |")
    out.append("")
    if data["error_codes"]:
        out.append("| `reason.error.code` | 次数 |")
        out.append("|---|---|")
        for k, v in sorted(data["error_codes"].items(), key=lambda kv: -kv[1]):
            out.append(f"| `{k}` | {v} |")
    else:
        out.append("（本次样本没有失败码）")
    out.append("")

    out.append("## 4. 每会话\n")
    out.append("| 会话 | 事件 | 消息 | 出现过的路线 |")
    out.append("|---|---|---|---|")
    for s in data["sessions"]:
        sid = s["session"].replace("session-", "")[:8]
        out.append(f"| `{sid}` | {s['events']} | {s['messages']} | {', '.join(s['models']) or '—'} |")
    out.append("")
    return "\n".join(out)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", type=Path, default=DEFAULT_ROOT)
    ap.add_argument("--out", type=Path)
    ap.add_argument("--json", action="store_true")
    a = ap.parse_args()
    if not a.root.exists():
        print(f"找不到会话目录：{a.root}", file=sys.stderr)
        return 1
    data = analyze(a.root)
    if a.json:
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0
    md = render(data)
    if a.out:
        a.out.parent.mkdir(parents=True, exist_ok=True)
        a.out.write_text(md, encoding="utf-8")
        print(f"已写入 {a.out}")
    else:
        print(md)
    return 0


if __name__ == "__main__":
    sys.exit(main())

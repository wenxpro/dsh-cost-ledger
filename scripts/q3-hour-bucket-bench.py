#!/usr/bin/env python3
"""
Q-3 独立验证：per-record 小时桶的写入成本与桶体积。

为什么不用 dsh 插件探针：`dsh --profile spike "task"` 跑完任务就退出进程，
异步探针在 10000 行写完之前被卸载。Q-3 只关心存储层的机械性能，
与宿主生命周期无关，因此直接用等价的数据布局做基准。

等价性说明：真实实现用 dsh-storage-json 的 per-record 布局，一条记录一个文件。
本脚本用同样的文件布局（每个小时桶一个 JSON 文件）测量写入成本与体积。
"""
import json
import os
import shutil
import statistics
import time
from datetime import datetime, timedelta, timezone

WORK = "/workspace/dsh-cost-ledger/.spike/q3-buckets"
ROWS = 10000
SESSIONS = 50


def make_row(i: int) -> dict:
    """合成一行账本数据，字段与形状贴近真实记录。"""
    base = datetime(2026, 12, 1, tzinfo=timezone.utc) - timedelta(minutes=(ROWS - i))
    inp = 1200 + (i % 800)
    out = 300 + (i % 200)
    return {
        "sessionId": f"session-q3-{i % SESSIONS:03d}",
        "seq": i,
        "at": base.isoformat().replace("+00:00", "Z"),
        "provider": "commandcode",
        "model": "tencent/hy4-flash",
        "inputTokens": inp,
        "outputTokens": out,
        "usd": round(inp * 0.07 / 1e6 + out * 0.28 / 1e6, 8),
        "estimated": i % 97 == 0,
    }


def hour_key(iso: str) -> str:
    return iso[:13].replace("T", "-")


def main() -> None:
    if os.path.exists(WORK):
        shutil.rmtree(WORK)
    os.makedirs(WORK, exist_ok=True)

    durations = []
    counts = {}
    started = time.perf_counter()

    for i in range(ROWS):
        row = make_row(i)
        key = hour_key(row["at"])
        path = os.path.join(WORK, f"{key}.json")

        # 读-改-写：与 per-record 布局的真实追加一致
        t0 = time.perf_counter()
        if os.path.exists(path):
            with open(path, encoding="utf-8") as fh:
                bucket = json.load(fh)
        else:
            bucket = {"hour": key, "rows": []}
        bucket["rows"].append(row)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(bucket, fh, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, path)
        durations.append((time.perf_counter() - t0) * 1000)
        counts[key] = counts.get(key, 0) + 1

    elapsed = time.perf_counter() - started

    sizes = []
    total_rows = 0
    for name in sorted(os.listdir(WORK)):
        if not name.endswith(".json"):
            continue
        p = os.path.join(WORK, name)
        sizes.append((name[:-5], os.path.getsize(p)))
        with open(p, encoding="utf-8") as fh:
            total_rows += len(json.load(fh)["rows"])

    s = sorted(durations)
    pct = lambda p: s[min(len(s) - 1, int(len(s) * p))]

    result = {
        "rows": ROWS,
        "buckets": len(counts),
        "elapsedSec": round(elapsed, 3),
        "writeMs": {
            "p50": round(pct(0.50), 3),
            "p95": round(pct(0.95), 3),
            "p99": round(pct(0.99), 3),
            "max": round(s[-1], 3),
            "mean": round(statistics.fmean(durations), 3),
        },
        "bucketSize": {
            "maxBytes": max(x[1] for x in sizes),
            "maxKiB": round(max(x[1] for x in sizes) / 1024, 1),
            "meanKiB": round(statistics.fmean([x[1] for x in sizes]) / 1024, 1),
        },
        "verify": {
            "bucketFiles": len(sizes),
            "totalRows": total_rows,
            "matches": total_rows == ROWS and len(sizes) == len(counts),
        },
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()

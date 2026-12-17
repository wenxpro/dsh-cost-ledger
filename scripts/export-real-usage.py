#!/usr/bin/env python3
"""导出真实 usage 行，供 real-data.test.js 做端到端校验。

输出一个 JSON 数组，每条含 model / input / output / cacheRead / cacheWrite。

用法：
    python3 scripts/export-real-usage.py --out /tmp/real-usage.json
    REAL_USAGE_JSON=/tmp/real-usage.json node --test packages/cost-ledger/test/

默认写到 ./.real-usage.json（已被 .gitignore 忽略的话，用完可删）。
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

SESSIONS = Path.home() / '.dsh' / 'sessions'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default='.real-usage.json')
    ap.add_argument('--root', default=str(SESSIONS))
    a = ap.parse_args()

    root = Path(a.root)
    rows = []
    for f in sorted(root.rglob('session.v4.jsonl.zstd')):
        try:
            raw = subprocess.run(['zstd', '-dc', str(f)], capture_output=True, check=True).stdout
        except (subprocess.CalledProcessError, FileNotFoundError):
            continue
        for line in raw.decode('utf-8', 'replace').splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except json.JSONDecodeError:
                continue
            d = ev.get('data') or {}
            usage = d.get('usage')
            if usage is None:
                continue
            src = (d.get('message') or {}).get('source') or {}
            rows.append({
                'session': f.parent.name.replace('session-', ''),
                'seq': ev.get('seq'),
                # provider 是价的必要作用域：同一模型名在不同 provider 下单价不同
                'provider': src.get('provider'),
                'model': src.get('model'),
                'input': usage.get('inputTokens') or 0,
                'output': usage.get('outputTokens') or 0,
                'cacheRead': usage.get('cacheReadTokens') or 0,
                'cacheWrite': usage.get('cacheWriteTokens') or 0,
            })

    if not rows:
        print(f'no usage rows under {root}', file=sys.stderr)
        return 1

    Path(a.out).write_text(json.dumps(rows, ensure_ascii=False), encoding='utf-8')
    print(f'{len(rows)} 条 -> {a.out}')
    print(f'用于测试: REAL_USAGE_JSON={a.out} node --test packages/cost-ledger/test/')
    return 0


if __name__ == '__main__':
    sys.exit(main())

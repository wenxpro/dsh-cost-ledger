#!/usr/bin/env python3
"""M1 schema 计算方式的取证脚本。

复现 docs/archive/evidence/M1-schema-computation.md 里的全部数字：
解压 ~/.dsh/sessions 下全部会话日志，统计 usage 不变量、cacheWrite 语义、
以及按厂商/模型的分布。

用法：
    python3 scripts/probe-schema-computation.py            # 打印报告
    python3 scripts/probe-schema-computation.py --json     # 输出原始统计

无第三方依赖；需要系统里有 `zstd`。
"""
import argparse
import collections
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path.home() / '.dsh' / 'sessions'


def load_usage_rows(root=ROOT):
    """解压全部会话日志，抽出带 usage 的事件。"""
    rows = []
    files = sorted(root.rglob('session.v4.jsonl.zstd'))
    for f in files:
        session = f.parent.name.replace('session-', '')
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
            data = ev.get('data') or {}
            usage = data.get('usage')
            if usage is None and isinstance(data.get('stream'), list):
                for chunk in data['stream']:
                    c = chunk.get('chunk') if isinstance(chunk, dict) else None
                    if isinstance(c, dict) and c.get('type') == 'usage':
                        usage = c.get('usage')
            if usage is None:
                continue
            src = (data.get('message') or {}).get('source') or {}
            rows.append({
                'session': session,
                'seq': ev.get('seq'),
                'kind': ev.get('kind') or ev.get('type'),
                'provider': src.get('provider'),
                'model': src.get('model'),
                'input': usage.get('inputTokens'),
                'output': usage.get('outputTokens'),
                'cacheRead': usage.get('cacheReadTokens'),
                'cacheWrite': usage.get('cacheWriteTokens'),
                'total': usage.get('totalTokens'),
                'raw_keys': sorted(usage),
            })
    return files, rows


def z(v):
    return v or 0


def report(files, rows):
    out = {'files': len(files), 'rows': len(rows)}

    # 1. total 不变量
    eq = sum(1 for r in rows
             if z(r['input']) + z(r['output']) + z(r['cacheRead']) + z(r['cacheWrite']) == z(r['total']))
    out['total_invariant'] = {'equal': eq, 'total': len(rows)}

    # 2. 键组合
    out['key_combos'] = {
        ', '.join(k): n
        for k, n in collections.Counter(tuple(r['raw_keys']) for r in rows).most_common()
    }

    # 3. cacheWrite 分布
    out['cacheWrite_values'] = sorted(
        ((k, n) for k, n in collections.Counter(r['cacheWrite'] for r in rows).items()),
        key=lambda x: (x[0] is None, x[0]),
    )

    # 4. 按 provider/model 聚合
    agg = collections.defaultdict(lambda: {'n': 0, 'cw_absent': 0, 'cw_zero': 0, 'cw_nonzero': 0})
    for r in rows:
        a = agg[f"{r['provider']}/{r['model']}"]
        a['n'] += 1
        if r['cacheWrite'] is None:
            a['cw_absent'] += 1
        elif r['cacheWrite'] == 0:
            a['cw_zero'] += 1
        else:
            a['cw_nonzero'] += 1
    out['by_route'] = dict(sorted(agg.items(), key=lambda x: -x[1]['n']))

    # 5. Anthropic 链：cr(n+1) == cr(n) + cw(n)
    by_session = collections.defaultdict(list)
    for r in rows:
        by_session[r['session']].append(r)
    ok = miss = 0
    misses = []
    cw_drops = 0
    for s, rs in by_session.items():
        rs.sort(key=lambda r: r['seq'])
        anth = [r for r in rs if r['provider'] == 'commandcode-claude']
        for prev, nxt in zip(anth, anth[1:]):
            lhs = z(nxt['cacheRead'])
            rhs = z(prev['cacheRead']) + z(prev['cacheWrite'])
            if lhs == rhs:
                ok += 1
            else:
                miss += 1
                misses.append({'session': s[:8], 'from': prev['seq'], 'to': nxt['seq'], 'lhs': lhs, 'rhs': rhs})
        # 累计假设的反证：cw 是否下降过
        for prev, nxt in zip(anth, anth[1:]):
            if z(nxt['cacheWrite']) < z(prev['cacheWrite']):
                cw_drops += 1
    out['prefix_continuity'] = {'ok': ok, 'miss': miss, 'misses': misses}
    out['cacheWrite_drops'] = cw_drops

    # 6. 首次 Anthropic 请求：cr 缺省或为 0
    first = []
    for s, rs in by_session.items():
        anth = sorted([r for r in rs if r['provider'] == 'commandcode-claude'], key=lambda r: r['seq'])
        if not anth:
            continue
        first.append({'session': s[:8], 'seq': anth[0]['seq'], 'input': anth[0]['input'],
                      'cacheRead': anth[0]['cacheRead'], 'cacheWrite': anth[0]['cacheWrite']})
    out['first_anthropic_rows'] = first
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--root', default=str(ROOT))
    args = ap.parse_args()

    files, rows = load_usage_rows(Path(args.root))
    if not rows:
        print(f'no usage rows found under {args.root}', file=sys.stderr)
        return 1
    out = report(files, rows)

    if args.json:
        print(json.dumps(out, ensure_ascii=False, indent=2))
        return 0

    print(f"会话文件 {out['files']}，带 usage 的事件 {out['rows']}")
    inv = out['total_invariant']
    print(f"\n[1] total = in+out+cr+cw : {inv['equal']}/{inv['total']} 全等")
    print('\n[2] usage 键组合:')
    for k, n in out['key_combos'].items():
        print(f'    {n:>4}  {k}')
    print('\n[3] cacheWrite 取值分布:')
    for v, n in out['cacheWrite_values']:
        print(f'    {n:>4}  {v}')
    print('\n[4] 按路线:')
    for k, a in out['by_route'].items():
        print(f"    {a['n']:>4}  {k:<45} absent={a['cw_absent']:<4} zero={a['cw_zero']:<4} nonzero={a['cw_nonzero']}")
    pc = out['prefix_continuity']
    print(f"\n[5] cacheRead(n+1) == cacheRead(n)+cacheWrite(n): {pc['ok']} 命中 / {pc['miss']} 例外")
    for m in pc['misses']:
        print(f"    例外 {m['session']} seq {m['from']}->{m['to']}: {m['lhs']} vs {m['rhs']}")
    print(f"\n[6] cacheWrite 在链上下跌 {out['cacheWrite_drops']} 次（累计假设的判据：应恒为 0）")
    print('\n[7] 各会话首个 Anthropic 请求:')
    for r in out['first_anthropic_rows']:
        print(f"    {r['session']} seq={r['seq']:>4} in={r['input']} cr={r['cacheRead']} cw={r['cacheWrite']}")
    return 0


if __name__ == '__main__':
    sys.exit(main())

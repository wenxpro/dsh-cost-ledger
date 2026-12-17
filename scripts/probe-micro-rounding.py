#!/usr/bin/env python3
"""微单位舍入误差的实测脚本（ADR-0011 §3a 的数据来源）。

用真实会话日志里的 usage 行 + **按 (provider, model) 定位的真实官方单价**，
逐行精确计算成本，再与「逐行舍入到微单位后求和」比较：

  - 净偏差        Σ(精确) − Σ(舍入)       ← 对账关心的量
  - 绝对误差和    Σ|精确 − 舍入|            ← 误差不抵消时的上界
  - 单行归零行数  精确 > 0 却舍成 0 的行    ← 「次微单价会归零」的验证

单价表按 provider 分组：同一个模型名在不同 provider 下单价不同。实测 pi-ai 目录
1358 个模型 id 里有 281 个跨 provider 重名，其中 276 个单价不一致（最大差 5.9 倍），
因此只按模型名查价是歧义的。

全程用 Fraction 做有理数运算，不引入浮点误差。

用法：
    python3 scripts/probe-micro-rounding.py
    python3 scripts/probe-micro-rounding.py --json
"""
import argparse
import json
import subprocess
import sys
from fractions import Fraction as F
from pathlib import Path

SESSIONS = Path.home() / '.dsh' / 'sessions'

# 真实官方单价，USD / 1M tokens。微美元 = tokens × 单价。
#
# commandcode / commandcode-claude：Command Code 桌面版内置目录
#   @commandcode/harness/dist/index.js 的 pricing 块
# deepseek-account：pi-ai 目录
#   @earendil-works/pi-ai/dist/providers/data/deepseek.json
#
# 注意 deepseek-flash 的目录值是峰时价（0.3/1.2/0.006），谷时是它的一半
# （见 docs/archive/evidence/M1-pricing-shapes.md）。历史行没有记录窗口，
# 所以统一用目录值，结论里注明该限制。
RATES = {
    ('commandcode', 'deepseek/deepseek-v4.1-flash'): {
        'input': F('0.15'), 'output': F('0.6'), 'cacheRead': F('0.003'),
    },
    ('commandcode', 'z-ai/glm-5.3-flash'): {
        'input': F('0.15'), 'output': F('0.5'), 'cacheRead': F('0.03'),
    },
    ('commandcode', 'google/gemini-4-neon'): {
        'input': F('3'), 'output': F('15'), 'cacheRead': F('0.15'),
    },
    ('commandcode-claude', 'claude-sonnet-5-5'): {
        'input': F('2'), 'output': F('10'), 'cacheRead': F('0.1'), 'cacheWrite': F('2.5'),
    },
    ('commandcode-claude', 'claude-haiku-5-5'): {
        'input': F('0.1'), 'output': F('0.5'), 'cacheRead': F('0.01'), 'cacheWrite': F('0.125'),
    },
    ('deepseek-account', 'deepseek-flash'): {
        'input': F('0.3'), 'output': F('1.2'), 'cacheRead': F('0.006'),
    },
}


def load_rows(root=SESSIONS):
    """抽取全部会话里带 usage 的事件。"""
    rows = []
    for f in sorted(Path(root).rglob('session.v4.jsonl.zstd')):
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
                'provider': src.get('provider'),
                'model': src.get('model'),
                'input': usage.get('inputTokens') or 0,
                'output': usage.get('outputTokens') or 0,
                'cacheRead': usage.get('cacheReadTokens') or 0,
                'cacheWrite': usage.get('cacheWriteTokens') or 0,
            })
    return rows


def round_half_away(x: F) -> int:
    """四舍五入（半值远离零），与引擎的 roundDiv 同语义。"""
    n, d = x.numerator, x.denominator
    neg = n < 0
    n = abs(n)
    q, r = divmod(n, d)
    if 2 * r >= d:
        q += 1
    return -q if neg else q


def measure(rows):
    tot_exact = F(0)
    tot_rounded = 0
    abs_err = F(0)
    priced = 0
    zeroed = 0
    unpriced = 0
    no_rate = 0
    worst = []
    per_model = {}

    for r in rows:
        rates = RATES.get((r['provider'], r['model']))
        if not rates:
            # 区分「模型存在但用到未定价维度」与「模型不在表里」
            if any(k[1] == r['model'] for k in RATES):
                unpriced += 1
            else:
                no_rate += 1
            continue

        exact = F(0)
        counted = False
        missing = False
        for k in ('input', 'output', 'cacheRead', 'cacheWrite'):
            v = r[k]
            if v == 0:
                continue
            if k not in rates:
                missing = True
                break
            exact += v * rates[k]
            counted = True
        if missing or not counted:
            unpriced += 1
            continue

        rnd = round_half_away(exact)
        err = abs(exact - rnd)
        tot_exact += exact
        tot_rounded += rnd
        abs_err += err
        priced += 1
        if rnd == 0 and exact > 0:
            zeroed += 1
        worst.append((float(err), r['session'][:8], r['seq'], float(exact), rnd))

        key = f"{r['provider']}/{r['model']}"
        a = per_model.setdefault(key, {'rows': 0, 'exact': F(0), 'rounded': 0})
        a['rows'] += 1
        a['exact'] += exact
        a['rounded'] += rnd

    worst.sort(reverse=True)
    net = tot_exact - tot_rounded
    return {
        'total_rows': len(rows),
        'priced_rows': priced,
        'unpriced_rows': unpriced,
        'no_rate_rows': no_rate,
        'exact_micro': float(tot_exact),
        'exact_usd': float(tot_exact) / 1e6,
        'rounded_micro': tot_rounded,
        'net_error_micro': float(net),
        'net_error_usd': float(net) / 1e6,
        'abs_error_micro': float(abs_err),
        'abs_error_usd': float(abs_err) / 1e6,
        'zeroed_rows': zeroed,
        'per_model': {
            k: {
                'rows': v['rows'],
                'exact_usd': float(v['exact']) / 1e6,
                'rounded_usd': v['rounded'] / 1e6,
            }
            for k, v in sorted(per_model.items(), key=lambda x: -float(x[1]['exact']))
        },
        'worst': [
            {'session': s, 'seq': q, 'exact': ex, 'rounded': rd, 'err_micro': e}
            for e, s, q, ex, rd in worst[:5]
        ],
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--json', action='store_true')
    ap.add_argument('--root', default=str(SESSIONS))
    a = ap.parse_args()

    rows = load_rows(Path(a.root))
    if not rows:
        print(f'no usage rows under {a.root}', file=sys.stderr)
        return 1
    m = measure(rows)

    if a.json:
        print(json.dumps(m, ensure_ascii=False, indent=2))
        return 0

    print(f"带 usage 事件 {m['total_rows']}，可计价 {m['priced_rows']}，"
          f"有模型但缺单价 {m['unpriced_rows']}，无对应模型 {m['no_rate_rows']}")
    print()
    print(f"真实精确合计   : {m['exact_micro']:.6f} 微 = ${m['exact_usd']:.6f}")
    print(f"逐行舍入后合计 : {m['rounded_micro']} 微 = ${m['rounded_micro']/1e6:.6f}")
    print(f"净偏差         : {m['net_error_micro']:+.6f} 微 = ${m['net_error_usd']:+.3e}")
    print(f"绝对误差和     : {m['abs_error_micro']:.6f} 微 = ${m['abs_error_usd']:.3e}")
    print()
    print(f"单行归零（精确>0 却舍成 0）: {m['zeroed_rows']} 行")
    print()
    print('按 (provider, model):')
    for k, v in m['per_model'].items():
        print(f"  {k:<46} {v['rows']:>4} 行  精确 ${v['exact_usd']:>10.6f}  舍入 ${v['rounded_usd']:>10.6f}")
    print()
    print('最大单行误差:')
    for w in m['worst']:
        print(f"  {w['session']} seq{w['seq']}: 精确={w['exact']:.4f} 舍入={w['rounded']} 误差={w['err_micro']:.4f} 微")
    if m['exact_usd'] > 0:
        print()
        print(f"净偏差相对总额: {abs(m['net_error_usd'])/m['exact_usd']:.2e}")
    return 0


if __name__ == '__main__':
    sys.exit(main())

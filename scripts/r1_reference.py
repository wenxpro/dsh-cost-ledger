#!/usr/bin/env python3
"""R-1 时段判定的可执行规格：参考实现 + 黄金向量。

为什么有这个文件
  * 02-ARCHITECTURE 的 R-1 用文字描述，文字有歧义（上一版的示例配置就违反了它自己的规则）。
    规格以"例子"为准：07-ACCEPTANCE 附录 A 的向量表由本脚本生成。
  * scripts/check-docs.py 会重新生成该表并与文档比对，文档与规格漂移即报错。
  * M1 实现后，单元测试读取 `--json` 的输出作为夹具；届时本脚本可退役，向量保留。

语义（与 R-1 一致）
  * 每条窗口 × 每个起点日 → 周时间轴上左闭右开的分钟区间（周一 00:00 = 0，可回绕到下周）。
  * 所有区间取并集；重叠合法（重叠无害，只拒绝语法错误）。
  * 判定：instant → 配置时区墙钟（weekday, 分钟），不做墙钟 → instant 的反向换算；
    因此 DST 春季被跳过的本地时刻、秋季重复的本地时刻无需特殊规则；秒数向下取整到分钟。
  * 未命中任何窗口 → peak（保守）。

用法
  python3 scripts/r1_reference.py            # 打印两张 Markdown 表
  python3 scripts/r1_reference.py --json     # 输出 JSON 夹具
"""
from __future__ import annotations

import json
import re
import sys
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

DAYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"]
DAY_MIN = 1440
WEEK_MIN = 7 * DAY_MIN


class ConfigError(ValueError):
    pass


def _hm(text: str) -> int:
    m = re.fullmatch(r"([01]\d|2[0-3]):([0-5]\d)", text or "")
    if not m:
        raise ConfigError("bad-time")
    return int(m[1]) * 60 + int(m[2])


def validate(cfg: dict) -> list[str]:
    """返回错误码列表；空列表表示配置合法。"""
    errs: list[str] = []
    try:
        ZoneInfo(cfg["tz"])
    except Exception:  # noqa: BLE001 - 任何无法解析的时区都视为非法
        errs.append("unknown-timezone")
    for i, w in enumerate(cfg.get("offPeak", [])):
        days = w.get("days") or []
        if not days:
            errs.append(f"window[{i}]:empty-days")
        for d in days:
            if d not in DAYS:
                errs.append(f"window[{i}]:unknown-day")
        if w.get("allDay"):
            if "from" in w or "to" in w:
                errs.append(f"window[{i}]:allDay-with-times")
            continue
        try:
            a, b = _hm(w.get("from", "")), _hm(w.get("to", ""))
        except ConfigError:
            errs.append(f"window[{i}]:bad-time")
            continue
        if a == b:
            errs.append(f"window[{i}]:from-equals-to")
    return errs


def expand(cfg: dict) -> list[tuple[int, int]]:
    """窗口 → 周时间轴区间 [a, b)，b 可能超过一周（回绕到下周）。"""
    errs = validate(cfg)
    if errs:
        raise ConfigError(",".join(errs))
    out: list[tuple[int, int]] = []
    for w in cfg["offPeak"]:
        for d in w["days"]:
            base = DAYS.index(d) * DAY_MIN
            if w.get("allDay"):
                out.append((base, base + DAY_MIN))
                continue
            a, b = _hm(w["from"]), _hm(w["to"])
            end = base + b + (DAY_MIN if a > b else 0)  # from > to：跨午夜，终点落在次日
            out.append((base + a, end))
    return out


def classify(cfg: dict, instant: datetime) -> str:
    local = instant.astimezone(ZoneInfo(cfg["tz"]))  # instant → 墙钟；唯一的换算方向
    m = local.weekday() * DAY_MIN + local.hour * 60 + local.minute
    for a, b in expand(cfg):
        if a <= m < b or a <= m + WEEK_MIN < b:  # 第二项处理回绕到下周的区间
            return "offPeak"
    return "peak"


CONFIGS = {
    "E": {
        "tz": "Asia/Shanghai",
        "offPeak": [
            {"days": ["SU", "MO", "TU", "WE", "TH", "FR"], "from": "22:00", "to": "08:00"},
            {"days": ["SA", "SU"], "allDay": True},
        ],
        "desc": "上海：周日至周五夜 22:00–次日 08:00 + 周六周日全天",
    },
    "F": {
        "tz": "Europe/Berlin",
        "offPeak": [{"days": ["SA"], "from": "22:00", "to": "08:00"}],
        "desc": "柏林：仅周六夜 22:00–周日 08:00（用来触碰 DST 切换）",
    },
}

# (配置, 取值方式, 值, 说明)；"local" = 配置时区墙钟，"utc" = 直接给瞬时。
SPECS = [
    ("E", "local", "2026-12-04 21:59", "周五 22:00 之前"),
    ("E", "local", "2026-12-04 22:00", "窗口起点，含"),
    ("E", "local", "2026-12-05 00:00", "周五夜溢出与周六全天重叠：并集仍为 offPeak"),
    ("E", "local", "2026-12-05 07:59", "重叠区内"),
    ("E", "local", "2026-12-05 12:00", "仅被周六全天覆盖"),
    ("E", "local", "2026-12-06 23:59", "周日最后一分钟"),
    ("E", "local", "2026-12-07 00:00", "周日夜窗口延续（SU 在 days 内），无周一凌晨空洞"),
    ("E", "local", "2026-12-07 07:59", "窗口终点前一分钟"),
    ("E", "local", "2026-12-07 08:00", "窗口终点，右开"),
    ("E", "local", "2026-12-07 21:59", "白天"),
    ("E", "local", "2026-12-07 22:00", "周一夜窗口起点"),
    ("E", "local", "2026-12-08 07:59", "周一夜溢出到周二"),
    ("E", "local", "2026-12-08 08:00", "周二 08:00，右开"),
    ("F", "utc", "2027-03-27T20:59", "春季：周六 21:59 CET，窗口前"),
    ("F", "utc", "2027-03-27T21:00", "春季：周六 22:00 CET，窗口起点"),
    ("F", "utc", "2027-03-28T00:59", "春季：01:59 CET，切换前一分钟"),
    ("F", "utc", "2027-03-28T01:00", "春季：本地时刻 02:00–02:59 不存在，此刻为 03:00 CEST，仍在窗口内"),
    ("F", "utc", "2027-03-28T05:59", "春季：07:59 CEST"),
    ("F", "utc", "2027-03-28T06:00", "春季：08:00 CEST，右开"),
    ("F", "utc", "2027-10-30T19:59", "秋季：周六 21:59 CEST，窗口前"),
    ("F", "utc", "2027-10-30T20:00", "秋季：周六 22:00 CEST，窗口起点"),
    ("F", "utc", "2027-10-31T00:30", "秋季：02:30 CEST（本地时刻第一次出现）"),
    ("F", "utc", "2027-10-31T01:30", "秋季：02:30 CET（本地时刻第二次出现，按瞬时各自判定）"),
    ("F", "utc", "2027-10-31T06:59", "秋季：07:59 CET"),
    ("F", "utc", "2027-10-31T07:00", "秋季：08:00 CET，右开"),
]

INVALID = [
    ({"tz": "Asia/Shanghai", "offPeak": [{"days": [], "from": "22:00", "to": "08:00"}]}, "days 为空"),
    ({"tz": "Asia/Shanghai", "offPeak": [{"days": ["XX"], "from": "22:00", "to": "08:00"}]}, "未知日名"),
    ({"tz": "Asia/Shanghai", "offPeak": [{"days": ["MO"], "from": "22:00", "to": "22:00"}]}, "from 等于 to（全天请用 allDay）"),
    ({"tz": "Asia/Shanghai", "offPeak": [{"days": ["MO"], "from": "24:00", "to": "08:00"}]}, "时间格式错误（24:00 非法）"),
    ({"tz": "Asia/Shanghai", "offPeak": [{"days": ["MO"], "allDay": True, "from": "22:00"}]}, "allDay 与 from/to 并用"),
    ({"tz": "Mars/Olympus", "offPeak": [{"days": ["MO"], "allDay": True}]}, "未知时区"),
]


def _instant(cfg: dict, kind: str, value: str) -> datetime:
    if kind == "utc":
        return datetime.fromisoformat(value).replace(tzinfo=timezone.utc)
    return datetime.fromisoformat(value).replace(tzinfo=ZoneInfo(cfg["tz"]))


def vectors() -> list[dict]:
    rows = []
    for n, (cid, kind, value, note) in enumerate(SPECS, 1):
        cfg = CONFIGS[cid]
        inst = _instant(cfg, kind, value)
        local = inst.astimezone(ZoneInfo(cfg["tz"]))
        rows.append(
            {
                "n": n,
                "config": cid,
                "utc": inst.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%MZ"),
                "local": local.strftime("%Y-%m-%d %a %H:%M %Z"),
                "expected": classify(cfg, inst),
                "note": note,
            }
        )
    return rows


def render_vector_table() -> str:
    head = "| # | 配置 | 瞬时（UTC） | 本地墙钟 | 判定 | 说明 |\n|---|---|---|---|---|---|\n"
    body = "\n".join(
        f"| {r['n']} | {r['config']} | `{r['utc']}` | `{r['local']}` | `{r['expected']}` | {r['note']} |"
        for r in vectors()
    )
    return head + body


def render_config_table() -> str:
    head = "| 配置 | 时区 | 窗口 |\n|---|---|---|\n"
    body = "\n".join(
        f"| {cid} | `{c['tz']}` | {c['desc']} |" for cid, c in CONFIGS.items()
    )
    return head + body


def render_invalid_table() -> str:
    head = "| # | 非法原因 | 校验错误码 |\n|---|---|---|\n"
    body = "\n".join(
        f"| {i} | {why} | `{','.join(validate(cfg))}` |" for i, (cfg, why) in enumerate(INVALID, 1)
    )
    return head + body


if __name__ == "__main__":
    assert all(validate(c) == [] for c in CONFIGS.values()), "示例配置必须合法"
    assert all(validate(c) for c, _ in INVALID), "非法示例必须被拒绝"
    if "--json" in sys.argv:
        print(json.dumps({"configs": CONFIGS, "vectors": vectors()}, ensure_ascii=False, indent=2))
    else:
        print(render_config_table(), "\n", render_vector_table(), "\n", render_invalid_table(), sep="\n")

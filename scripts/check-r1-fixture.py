#!/usr/bin/env python3
"""R-1 夹具漂移检查：test/fixtures/r1-golden.json 必须与参考实现一致。

为什么单独有这个脚本
  附录 A/B 的表格由 check-docs.py 守着，但单元测试读的是 JSON 夹具。
  只在改文档时重新生成表格的话，夹具会悄悄落后于 r1_reference.py，
  于是测试对着**过期的期望值**通过——比没有测试更危险。

用法
  python3 scripts/check-r1-fixture.py           # 只检查，漂移时退出码 1
  python3 scripts/check-r1-fixture.py --update  # 重新生成夹具
"""
from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
FIXTURE = ROOT / "packages" / "cost-ledger" / "test" / "fixtures" / "r1-golden.json"


def load_r1():
    spec = importlib.util.spec_from_file_location("r1", ROOT / "scripts" / "r1_reference.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod


def build() -> dict:
    r1 = load_r1()
    return {
        "note": "由 scripts/r1_reference.py 生成，勿手改。R-1 黄金向量与非法配置。",
        "configs": r1.CONFIGS,
        "vectors": r1.vectors(),
        "invalid": [
            {"n": i, "why": why, "errors": r1.validate(cfg), "cfg": cfg}
            for i, (cfg, why) in enumerate(r1.INVALID, 1)
        ],
    }


def main() -> int:
    expected = build()
    body = json.dumps(expected, ensure_ascii=False, indent=2) + "\n"

    if "--update" in sys.argv:
        FIXTURE.parent.mkdir(parents=True, exist_ok=True)
        FIXTURE.write_text(body, encoding="utf-8")
        print(f"已更新 {FIXTURE.relative_to(ROOT)}")
        return 0

    if not FIXTURE.exists():
        print(f"ERROR 缺夹具 {FIXTURE.relative_to(ROOT)}（跑 --update）")
        return 1

    actual = FIXTURE.read_text(encoding="utf-8")
    if actual != body:
        print("ERROR 夹具与 r1_reference.py 不一致（跑 --update 重新生成）")
        return 1

    print(f"通过：{len(expected['vectors'])} 条向量、{len(expected['invalid'])} 条非法配置与参考实现一致")
    return 0


if __name__ == "__main__":
    sys.exit(main())

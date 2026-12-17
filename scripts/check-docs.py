#!/usr/bin/env python3
"""文档一致性检查：把「靠人眼守」的规则变成可执行的。

用法
  python3 scripts/check-docs.py --update   # 重新生成 07 附录 A/B 的表格（唯一允许的写入）
  python3 scripts/check-docs.py            # 只检查；有错误时退出码 1

检查项
  1. front-matter：docs/ 下规范文档必含 status/owner/based-on/last-verified/review-by
  2. 链接与锚点：所有相对链接可解析，`#anchor` 命中目标标题
  3. ID 定义与引用：R-n、AC-n、KPI-n、T-n、Q-n、P-nn、ADR-nnnn 都有定义处
  4. 覆盖：R-/KPI-/T- 每条至少在 07 的「来源」列出现一次
  5. 参数单点：PARAMS 的「扫描字面量」不得出现在其他文档正文（代码块除外）
  5b. 参数落地：PARAMS 里每个未废弃的参数必须在 packages/ 下能 grep 到同名标识
  6. ADR 索引 ⇄ 文件：双向一致，且每个 ADR 文件有「状态：」行
  7. 接缝注册表：03 §1 每行都有核对日期
  8. 生成块：07 附录 A/B 与 r1_reference.py 的输出一致
"""
from __future__ import annotations

import importlib.util
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DOCS = ROOT / "docs"
# handoff 是短期工作记忆（会话交接），不是规范文档，因此不要求
# status/owner/based-on 那套 front-matter——它的生命周期由新会话接管，
# 完成后归档或丢弃，与版本化的长期记忆不同（见 session-handoff skill）。
SKIP_FRONT_MATTER = ("08-adr/", "archive/")
FRONT_FIELDS = ("status", "owner", "based-on", "last-verified", "review-by")

errors: list[str] = []
warnings: list[str] = []


def rel(p: Path) -> str:
    return str(p.relative_to(ROOT))


def load_r1():
    spec = importlib.util.spec_from_file_location("r1", ROOT / "scripts" / "r1_reference.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)  # type: ignore[union-attr]
    return mod


def md_files() -> list[Path]:
    return sorted(p for p in DOCS.rglob("*.md"))


def strip_code(text: str) -> str:
    return re.sub(r"```.*?```", "", text, flags=re.S)


def check_front_matter() -> None:
    for p in md_files():
        r = rel(p)
        if any(r.startswith("docs/" + s) for s in SKIP_FRONT_MATTER):
            continue
        text = p.read_text(encoding="utf-8")
        if not text.startswith("---\n"):
            errors.append(f"{r}: 缺 front-matter")
            continue
        head = text.split("---", 2)[1]
        for f in FRONT_FIELDS:
            if not re.search(rf"^{f}:\s*\S", head, re.M):
                errors.append(f"{r}: front-matter 缺 {f}")


def anchors_of(path: Path) -> set[str]:
    out = set()
    for line in path.read_text(encoding="utf-8").splitlines():
        m = re.match(r"^#{1,6} (.+)$", line)
        if not m:
            continue
        s = m.group(1).strip().lower()
        s = re.sub(r"[^\w\u4e00-\u9fff\- ]", "", s)
        out.add(s.replace(" ", "-"))
    return out


def check_links() -> None:
    for p in md_files():
        text = p.read_text(encoding="utf-8")
        for m in re.finditer(r"\]\(([^)\s]+)\)", text):
            url = m.group(1)
            if url.startswith(("http", "mailto", "#")):
                continue
            path, _, frag = url.partition("#")
            target = (p.parent / path).resolve()
            if not target.exists():
                errors.append(f"{rel(p)}: 链接目标不存在 {url}")
            elif frag and target.suffix == ".md" and frag not in anchors_of(target):
                errors.append(f"{rel(p)}: 锚点不存在 {url}")


def ids_defined() -> dict[str, set[str]]:
    defs: dict[str, set[str]] = {"R": set(), "AC": set(), "KPI": set(), "T": set(), "Q": set(), "ADR": set(), "P": set()}
    arch = (DOCS / "02-ARCHITECTURE.md").read_text(encoding="utf-8")
    defs["R"] = set(re.findall(r"^### (R-\d+)\b", arch, re.M))
    for line in (DOCS / "07-ACCEPTANCE.md").read_text(encoding="utf-8").splitlines():
        m = re.match(r"\|\s*(AC-[A-Z]+-\d{2})\s*\|", line)
        if m:
            defs["AC"].add(m.group(1))
        q = re.match(r"\|\s*(Q-\d+)\s*\|", line)
        if q:
            defs["Q"].add(q.group(1))
    for line in (DOCS / "01-PRD.md").read_text(encoding="utf-8").splitlines():
        m = re.match(r"\|\s*(KPI-\d+)\s*\|", line)
        if m:
            defs["KPI"].add(m.group(1))
    for line in (DOCS / "05-SECURITY.md").read_text(encoding="utf-8").splitlines():
        m = re.match(r"\|\s*(T-\d+)\s*\|", line)
        if m:
            defs["T"].add(m.group(1))
    for line in (DOCS / "PARAMS.md").read_text(encoding="utf-8").splitlines():
        m = re.match(r"\|\s*(P-\d+)\s*\|", line)
        if m:
            defs["P"].add(m.group(1))
    for p in sorted((DOCS / "08-adr").glob("[0-9][0-9][0-9][0-9]-*.md")):
        defs["ADR"].add("ADR-" + p.name[:4])
    allowed = {"FUNC", "UI", "A11Y", "SEC", "PERF", "REL", "DATA", "COMPAT", "COMPLIANCE", "OPS"}
    for ident in sorted(defs["AC"]):
        if ident.split("-")[1] not in allowed:
            errors.append(f"07: {ident} 的类别不在 acceptance-taxonomy 里")
    return defs


def check_ids(defs: dict[str, set[str]]) -> None:
    patterns = {
        "R": re.compile(r"(?<![\w-])R-(\d+)(?![\d-])"),
        "KPI": re.compile(r"(?<![\w-])KPI-(\d+)(?![\d-])"),
        "T": re.compile(r"(?<![\w-])T-(\d+)(?![\d-])"),
        "Q": re.compile(r"(?<![\w-])Q-(\d+)(?![\d-])"),
        "P": re.compile(r"(?<![\w-])P-(\d+)(?![\d-])"),
        "ADR": re.compile(r"(?<![\w-])ADR-(\d{4})"),
    }
    for p in md_files():
        r = rel(p)
        if r.endswith("PARAMS.md") or "archive/reviews/" in r:
            continue  # 参数表自身定义 P-nn；评审记录是历史快照，允许引用已废弃编号
        text = strip_code(p.read_text(encoding="utf-8"))
        for kind, pat in patterns.items():
            for m in pat.finditer(text):
                ident = f"ADR-{m.group(1)}" if kind == "ADR" else f"{kind}-{m.group(1)}"
                if ident not in defs[kind]:
                    errors.append(f"{r}: 引用了未定义的 {ident}")
        for m in re.finditer(r"(?<![\w-])AC-([A-Z]+)-(\d{2})", text):
            ident = f"AC-{m.group(1)}-{m.group(2)}"
            if ident not in defs["AC"]:
                errors.append(f"{r}: 引用了未定义的 {ident}")


def check_coverage(defs: dict[str, set[str]]) -> None:
    acc = (DOCS / "07-ACCEPTANCE.md").read_text(encoding="utf-8")
    rows = [l for l in acc.splitlines() if re.match(r"\|\s*AC-[A-Z]+-\d{2}\s*\|", l)]
    source_col = "\n".join(rows)
    for kind in ("R", "KPI", "T"):
        for ident in sorted(defs[kind]):
            if not re.search(rf"(?<![\w-]){ident}(?![\d-])", source_col):
                errors.append(f"07: {ident} 没有对应的 AC")
    for q in sorted(defs["Q"]):
        if not re.search(rf"(?<![\w-]){q}(?![\d-])", (DOCS / "02-ARCHITECTURE.md").read_text(encoding="utf-8") + acc):
            warnings.append(f"{q} 只在 M0 表出现，未被引用")


def check_params_single_source() -> None:
    params = (DOCS / "PARAMS.md").read_text(encoding="utf-8")
    literals: list[tuple[str, str]] = []
    for line in params.splitlines():
        if not re.match(r"\|\s*P-\d+\s*\|", line):
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        literal_cell = cells[-1]
        for lit in re.findall(r"`([^`]+)`", literal_cell):
            literals.append((cells[0], lit))
    targets = [p for p in md_files() if "archive/reviews/" not in rel(p) and not rel(p).endswith(("PARAMS.md", "archive/evidence/README.md"))]
    for ident, lit in literals:
        for p in targets:
            if rel(p).startswith("docs/08-adr/"):
                continue  # ADR 是历史决策记录，不追改
            body = strip_code(p.read_text(encoding="utf-8"))
            if lit in body:
                errors.append(f"{rel(p)}: 出现 {ident} 的字面量「{lit}」，应写参数 ID")


def check_params_implemented() -> None:
    """PARAMS 表里每个未废弃的参数，必须在 src 里被 `P-xx` 引用到。

    PARAMS §使用规则 3：「代码里用同名常量，注释写 `P-xx`」。常量名允许漂移
    （实测 `fetchTimeoutSeconds` 落地成 `FETCH_TIMEOUT_SECONDS`、
    `routeCooldownMinutes` 落地成 `DEFAULT_ROUTE_COOLDOWN_MS`），所以**不能按
    参数名 grep**——那会报一堆误报。按 ID 引用才是这条约定真正可执行的部分。

    防的是「文档承诺了代码没做的事」：P-01/P-02 在表里有定义、src 里零实现，
    03-INTERFACE.md 承诺过状态条、代码里零注册。人眼守不住。

    废弃参数（P-03/P-04）跳过——它们的定义就是「已移除」。
    """
    params = (DOCS / "PARAMS.md").read_text(encoding="utf-8")
    blob = []
    for f in (ROOT / "packages").rglob("*.js"):
        if "node_modules" in f.parts or f.name.endswith(".min.js"):
            continue
        blob.append(f.read_text(encoding="utf-8", errors="ignore"))
    src = "\n".join(blob)

    for line in params.splitlines():
        if not re.match(r"\|\s*P-\d+\s*\|", line):
            continue
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        ident, name = cells[0], cells[1]
        # 标记可能出现在参数名列，也可能出现在含义列——整行找。
        if "Deprecated" in line or "未实现" in line:
            continue
        if not re.search(rf"\b{re.escape(ident)}\b", src):
            errors.append(f"docs/PARAMS.md: {ident}（{name}）在 packages/ 下零引用——文档承诺了代码没做的事")


def check_adr_index(defs: dict[str, set[str]]) -> None:
    idx = (DOCS / "08-adr" / "README.md").read_text(encoding="utf-8")
    listed = set(re.findall(r"\[(\d{4})\]\(\d{4}-", idx))
    defined = {i.split("-")[1] for i in defs["ADR"]}
    for n in sorted(defined - listed):
        errors.append(f"08-adr/README.md: 索引缺 ADR-{n}")
    for n in sorted(listed - defined):
        errors.append(f"08-adr/README.md: 索引里有不存在的 ADR-{n}")
    for p in sorted((DOCS / "08-adr").glob("[0-9][0-9][0-9][0-9]-*.md")):
        if not re.search(r"^> 状态：\S", p.read_text(encoding="utf-8"), re.M):
            errors.append(f"{rel(p)}: 缺「> 状态：」行")


def check_seam_dates() -> None:
    text = (DOCS / "03-INTERFACE.md").read_text(encoding="utf-8")
    block = text.split("## 1. 宿主接缝注册表", 1)[-1].split("## 2.", 1)[0]
    rows = [l for l in block.splitlines() if l.startswith("| `")]
    if len(rows) < 5:
        errors.append("03: 接缝注册表行数异常")
    for l in rows:
        cells = [c.strip() for c in l.strip().strip("|").split("|")]
        if len(cells) < 6 or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", cells[4]):
            errors.append(f"03: 接缝行缺核对日期 → {l[:60]}")


def render_blocks() -> dict[str, str]:
    r1 = load_r1()
    return {
        "CONFIGS": r1.render_config_table(),
        "GOLDEN": r1.render_vector_table(),
        "INVALID": r1.render_invalid_table(),
    }


def apply_update() -> None:
    p = DOCS / "07-ACCEPTANCE.md"
    text = p.read_text(encoding="utf-8")
    for name, body in render_blocks().items():
        pat = re.compile(rf"(<!-- BEGIN:{name} -->)(.*?)(<!-- END:{name} -->)", re.S)
        if not pat.search(text):
            errors.append(f"07: 缺生成块标记 {name}")
            continue
        text = pat.sub(lambda m: m.group(1) + "\n" + body + "\n" + m.group(3), text)
    p.write_text(text, encoding="utf-8")


def check_checklists(defs: dict[str, set[str]]) -> None:
    """每篇规则文档结尾要有验证清单；每个 AC 至少被一处清单引用。"""
    text = ""
    for name in ("02-ARCHITECTURE", "03-INTERFACE", "04-DATA", "05-SECURITY", "06-RUNBOOK"):
        body = (DOCS / f"{name}.md").read_text(encoding="utf-8")
        if "## 验证清单" not in body:
            errors.append(f"{name}.md: 缺「## 验证清单」")
        else:
            text += body.split("## 验证清单", 1)[1]
    for ident in sorted(defs["AC"]):
        if ident not in text:
            warnings.append(f"{ident} 未被任何验证清单引用")


def check_generated() -> None:
    text = (DOCS / "07-ACCEPTANCE.md").read_text(encoding="utf-8")
    for name, body in render_blocks().items():
        m = re.search(rf"<!-- BEGIN:{name} -->\n(.*?)\n<!-- END:{name} -->", text, re.S)
        if not m:
            errors.append(f"07: 缺生成块 {name}")
        elif m.group(1).strip() != body.strip():
            errors.append(f"07: 生成块 {name} 与脚本输出不一致（跑 --update）")


def main() -> int:
    if "--update" in sys.argv:
        apply_update()
        for e in errors:
            print(f"ERROR {e}")
        print("已更新 07 的生成块" if not errors else "更新未完成")
        return 1 if errors else 0

    check_front_matter()
    check_links()
    defs = ids_defined()
    check_ids(defs)
    check_coverage(defs)
    check_params_single_source()
    check_params_implemented()
    check_adr_index(defs)
    check_seam_dates()
    check_checklists(defs)
    check_generated()

    for w in warnings:
        print(f"WARN  {w}")
    for e in errors:
        print(f"ERROR {e}")
    print(f"\n结果：{len(errors)} 个错误，{len(warnings)} 个警告")
    if not errors:
        print("定义：R-%d AC-%d KPI-%d T-%d Q-%d P-%d ADR-%d" % tuple(len(defs[k]) for k in ("R", "AC", "KPI", "T", "Q", "P", "ADR")))
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())

#!/bin/sh
# 提交前的完整校验。与 CI 的 verify.yml 一一对应。
#
#   sh scripts/precommit.sh           # 用现有 node_modules
#   sh scripts/precommit.sh --clean   # 先删 node_modules 重装，验证干净环境
#
# 五层：文档结构 → 代码规范 → 单元测试 → 端到端 → 数字一致性。
# 任何一层失败即退出，不继续后面的检查。
set -eu

cd "$(dirname "$0")/.."

CLEAN=0
for arg in "$@"; do
  case "$arg" in
    --clean) CLEAN=1 ;;
    *) echo "未知参数：$arg" >&2; exit 2 ;;
  esac
done

step() { printf '\n=== %s ===\n' "$1"; }

if [ "$CLEAN" = "1" ]; then
  step "0/5 干净安装"
  # 这一层专门验「只在干净环境暴露的问题」：依赖是否来自 registry、
  # lockfile 是否可用、有没有本地符号链接。本地跑一遍就不用等 CI 发现。
  rm -rf packages/cost-ledger/node_modules
  (cd packages/cost-ledger && npm ci --no-audit --no-fund)
  echo "通过"
fi

step "1/5 文档结构"
python3 scripts/check-docs.py
python3 scripts/r1_reference.py > /dev/null
python3 scripts/check-r1-fixture.py
echo "通过"

step "1b/5 代码规范（ESLint）"
(cd packages/cost-ledger && npm run lint --silent)
echo "通过"

step "2/5 单元测试"
TAP=$(mktemp)
trap 'rm -f "$TAP"' EXIT
(cd packages/cost-ledger && node --test --test-reporter=tap) | tee "$TAP" > /dev/null
COUNT=$(grep -m1 '^# tests ' "$TAP" | awk '{print $3}')
FAIL=$(grep -m1 '^# fail ' "$TAP" | awk '{print $3}')
echo "通过：$COUNT 项，失败 $FAIL"

if [ "$FAIL" != "0" ]; then
  echo "有失败项，终止" >&2
  exit 1
fi

# 客户端 bundle 是 lazy-CJS 脚本，不在 node --test 的扫描范围里，单独跑。
# 契约测试只验形状；取数行为（会话候选排序 + 逐个重试）单独一个文件。
# 真机踩过：只取 updatedAt 最新的一条会话，撞上宿主拒绝执行命令的会话
# （`is owned by subagent routing`）整个设置页就显示「读取失败」。
step "2b/5 客户端 bundle（契约 + 取数行为）"
node packages/cost-ledger-client/test/contract.test.mjs
node packages/cost-ledger-client/test/session-retry.test.mjs
node packages/cost-ledger-client/test/config-form.test.mjs
node packages/cost-ledger-client/test/render-shape.test.mjs

step "3/5 端到端（固定 fixture）"
node scripts/e2e-fixed.mjs

step "4/5 功能验证（真实宿主目录 + 事件流）"
node scripts/verify-functional.mjs | tail -2

# AC-FUNC-04 的 20 轮不变量：每轮至多一次切换、新会话才切、上下文不参与准入。
# 不花 API 额度——它验的是「事件序列下的选择行为」，与模型是否回话无关；
# 端到端链路另由 `verify-m2-live.mjs` 用真实 API 跑 1 轮覆盖。
step "4b/5 路由不变量（20 轮观测）"
node scripts/verify-20-rounds.mjs | tail -3

step "5/5 数字一致性"
TEST_COUNT="$COUNT" node scripts/check-facts.mjs

step "5b/5 发布包烟测（npm pack + 解包运行）"
node scripts/smoke-clean-install.mjs

# 部署配置自检（可选层）：只在 profile 存在时跑。
# 专门防「手抄配置和部署文件不等价」——`to: '24:00'` 就是这么漏掉的，
# 表现为真机上时段恒为 peak，而本地测试全绿。
if [ -f "$HOME/.dsh/profiles/desktop/cordis.patch.yml" ]; then
  step "附加：部署配置自检"
  node scripts/check-profile-config.mjs desktop
fi

printf '\n全部通过。可以提交。\n'

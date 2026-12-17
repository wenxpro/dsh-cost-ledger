#!/usr/bin/env sh
# M1 单元测试入口：node --test，无额外依赖。
cd "$(dirname "$0")/.." || exit 1
exec node --test test/

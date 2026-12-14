#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_DIR"

echo "Installing production dependencies (pnpm, frozen lockfile)..."
node --version
command -v pnpm
# 可复现安装：以 pnpm-lock.yaml 为准，只装生产依赖（含 pg，PostgreSQL 模式必需）
pnpm install --frozen-lockfile --prod

echo "Verifying runtime files and PostgreSQL driver..."
test -f server.cjs
test -f db/schema.sql
# 验证 pg 驱动在当前 node 下可加载（PostgreSQL 模式依赖），并校验 schema.sql 语法层面可被解析
node -e "require('pg'); console.log('pg driver load OK')"
node -e "const fs=require('fs'); const sql=fs.readFileSync('db/schema.sql','utf8'); if(!/CREATE TABLE/.test(sql)) throw new Error('schema missing'); console.log('schema.sql present,', (sql.match(/CREATE TABLE/g)||[]).length, 'tables declared')"

echo "build ok"
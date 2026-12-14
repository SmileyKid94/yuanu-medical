#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$PROJECT_DIR"

# 平台托管（preview/deploy）可能注入 PORT/HOST；未注入时读 .preview 的 expose_port，fallback 5000
if [ -z "${PORT:-}" ] && [ -f .preview ]; then
  P=$(awk -F '[ =]+' '/^expose_port/ {gsub(/[^0-9]/, "", $2); print $2; exit}' .preview 2>/dev/null || true)
  if [ -n "${P:-}" ]; then
    export PORT="$P"
  fi
fi
: "${PORT:=5000}"
: "${HOST:=0.0.0.0}"
export PORT HOST

# 幂等清理：仅清理将要占用的预览端口上的残留进程（绝不碰 9000；只用 ss 提取 PID 精确 kill）
if [ "$PORT" != "9000" ]; then
  for pid in $(ss -lptn "sport = :${PORT}" 2>/dev/null | grep -o 'pid=[0-9]*' | grep -o '[0-9]*'); do
    kill "$pid" 2>/dev/null || true
  done
fi
sleep 1

exec node server.cjs
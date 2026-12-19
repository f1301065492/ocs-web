#!/bin/sh
set -e

# OCS 主容器不再负责 Xvfb/VNC/Chrome：它们都在独立的 ocs-chrome 容器里。
# 这里只准备数据目录并启动 OCS 服务。
DATA_DIR="${OCS_DATA_DIR:-/data}"
export OCS_DATA_DIR="$DATA_DIR"
export OCS_NO_OPEN_URL=1
export OCS_INNER_PORT="${OCS_INNER_PORT:-15319}"
export HOME="${HOME:-$DATA_DIR}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$DATA_DIR/.config}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$DATA_DIR/.cache}"
export LANG="${LANG:-C.UTF-8}"
export LC_ALL="${LC_ALL:-C.UTF-8}"

mkdir -p "$DATA_DIR" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$DATA_DIR/logs"

echo "[entrypoint] starting OCS Web (web=${OCS_WEB_PORT:-8080}, api=${OCS_API_PORT:-15320}, data=$DATA_DIR)"
exec node /app/packages/server/dist/index.js

#!/bin/sh
set -e

DATA_DIR="${OCS_DATA_DIR:-/data}"
export OCS_DATA_DIR="$DATA_DIR"
export OCS_NO_OPEN_URL=1
export HOME="${HOME:-$DATA_DIR}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$DATA_DIR/.config}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$DATA_DIR/.cache}"
export LANG="${LANG:-C.UTF-8}"
export LC_ALL="${LC_ALL:-C.UTF-8}"
export DISPLAY="${DISPLAY:-:99}"

mkdir -p "$DATA_DIR" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$DATA_DIR/logs" /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix 2>/dev/null || true

XVFB_SCREEN="${SCREEN:-1920x1080x24}"

clean_x_locks() {
	n="${DISPLAY#:}"
	rm -f "/tmp/.X${n}-lock" "/tmp/.X11-unix/X${n}" 2>/dev/null || true
}

start_xvfb() {
	echo "[chrome-entrypoint] starting Xvfb $DISPLAY ($XVFB_SCREEN)"
	Xvfb "$DISPLAY" -screen 0 "$XVFB_SCREEN" -nolisten tcp -ac +extension RANDR \
		>>"$DATA_DIR/logs/xvfb.log" 2>&1 &
}

start_wm() {
	if [ "${OCS_DISABLE_WM:-0}" = "1" ]; then
		return 0
	fi
	if ! command -v fluxbox >/dev/null 2>&1; then
		return 0
	fi
	if pgrep -x fluxbox >/dev/null 2>&1; then
		return 0
	fi
	fluxbox >"$DATA_DIR/logs/fluxbox.log" 2>&1 &
	echo "[chrome-entrypoint] fluxbox 已启动"
}

# VNC 只监听回环；由 OCS 的 HTTP 服务鉴权后代理过来，5900/6080 不对宿主机暴露
start_vnc() {
	if [ "${OCS_DISABLE_VNC:-0}" = "1" ]; then
		return 0
	fi
	if [ ! -x /usr/bin/x11vnc ]; then
		return 0
	fi
	x11vnc -display "$DISPLAY" -forever -shared -repeat -noxdamage \
		-rfbport 5900 -localhost -nopw -bg -o "$DATA_DIR/logs/x11vnc.log" 2>/dev/null || {
		echo "[chrome-entrypoint] x11vnc 启动失败，VNC 不可用" >&2
		return 0
	}
	# 6080 监听容器网络，供 OCS 主容器在登录鉴权后代理；不映射到宿主机
	websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 \
		>"$DATA_DIR/logs/websockify.log" 2>&1 &
	echo "[chrome-entrypoint] VNC 就绪（ocs-web 通过 /vnc 代理）"
}

if [ "${OCS_DISABLE_XVFB:-0}" != "1" ]; then
	if ! xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
		clean_x_locks
		start_xvfb
	fi
	i=0
	until xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; do
		i=$((i + 1))
		if [ "$i" -gt 50 ]; then
			echo "[chrome-entrypoint] Xvfb 未就绪，继续启动（浏览器可能退回无头模式）" >&2
			break
		fi
		sleep 0.2
	done
	if xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
		start_wm
		start_vnc
	fi
fi

exec node /app/broker.mjs

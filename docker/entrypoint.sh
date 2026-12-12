#!/bin/sh
set -e

DATA_DIR="${OCS_DATA_DIR:-/data}"
export OCS_DATA_DIR="$DATA_DIR"
export OCS_NO_OPEN_URL=1
export OCS_INNER_PORT="${OCS_INNER_PORT:-15319}"
export HOME="${HOME:-$DATA_DIR}"
export XDG_CONFIG_HOME="${XDG_CONFIG_HOME:-$DATA_DIR/.config}"
export XDG_CACHE_HOME="${XDG_CACHE_HOME:-$DATA_DIR/.cache}"
export LANG="${LANG:-C.UTF-8}"
export LC_ALL="${LC_ALL:-C.UTF-8}"

mkdir -p "$DATA_DIR" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$DATA_DIR/logs" /tmp/.X11-unix
chmod 1777 /tmp/.X11-unix 2>/dev/null || true

export DISPLAY="${DISPLAY:-:99}"
XVFB_SCREEN="${SCREEN:-1920x1080x24}"

# 容器「重启」（非重建）会保留可写层里的 /tmp，上次运行的 .X99-lock 会让新 Xvfb
# 报 "Server is already active for display 99" 后直接退出，导致浏览器无法有头启动。
clean_x_locks() {
	n="${DISPLAY#:}"
	rm -f "/tmp/.X${n}-lock" "/tmp/.X11-unix/X${n}" 2>/dev/null || true
}

start_xvfb() {
	echo "[entrypoint] starting Xvfb $DISPLAY ($XVFB_SCREEN)"
	Xvfb "$DISPLAY" -screen 0 "$XVFB_SCREEN" -nolisten tcp -ac +extension RANDR \
		>>"$DATA_DIR/logs/xvfb.log" 2>&1 &
}

# 轻量窗口管理器：给 VNC 桌面里的浏览器窗口标题栏、拖动缩放与 Alt+Tab/任务栏切换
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
	echo "[entrypoint] 窗口管理器 fluxbox 已启动"
}

# VNC 只监听回环，由 OCS 自己的 HTTP 服务做登录鉴权代理，5900/6080 不对宿主机暴露
start_vnc() {
	if [ "${OCS_DISABLE_VNC:-0}" = "1" ]; then
		return 0
	fi
	if [ ! -x /usr/bin/x11vnc ]; then
		return 0
	fi
	x11vnc -display "$DISPLAY" -forever -shared -repeat -noxdamage \
		-rfbport 5900 -localhost -nopw -bg -o "$DATA_DIR/logs/x11vnc.log" 2>/dev/null || {
		echo "[entrypoint] x11vnc 启动失败，VNC 不可用" >&2
		return 0
	}
	websockify --web=/usr/share/novnc 127.0.0.1:6080 127.0.0.1:5900 \
		>"$DATA_DIR/logs/websockify.log" 2>&1 &
	echo "[entrypoint] VNC 就绪：/vnc/ 由服务端鉴权代理"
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
			echo "[entrypoint] Xvfb 未就绪，继续启动（浏览器可能退回无头模式）" >&2
			break
		fi
		sleep 0.2
	done
	if xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
		start_wm
		start_vnc
	fi

	# 看护：Xvfb 意外退出时重建显示与 VNC（已运行的浏览器无法恢复，但可以重新启动）
	(
		set +e
		while true; do
			sleep 30
			if ! xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
				echo "[watchdog] $(date '+%F %T') Xvfb 不可用，重启显示与 VNC" >>"$DATA_DIR/logs/xvfb.log"
				clean_x_locks
				start_xvfb
				sleep 2
				xdpyinfo -display "$DISPLAY" >/dev/null 2>&1 && start_wm && start_vnc
			fi
		done
	) &
fi

echo "[entrypoint] starting OCS Web (web=${OCS_WEB_PORT:-8080}, api=${OCS_API_PORT:-15320}, data=$DATA_DIR)"
exec node /app/packages/server/dist/index.js

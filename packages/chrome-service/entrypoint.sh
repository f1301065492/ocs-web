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
# Xvnc 初始桌面尺寸；连接后 noVNC 的 resize=remote 会按浏览器窗口在线调整
DESKTOP_SIZE="$(printf '%s' "$XVFB_SCREEN" | cut -dx -f1-2)"
DESKTOP_DEPTH="$(printf '%s' "$XVFB_SCREEN" | cut -dx -f3)"
[ -n "$DESKTOP_DEPTH" ] || DESKTOP_DEPTH=24

clean_x_locks() {
	n="${DISPLAY#:}"
	rm -f "/tmp/.X${n}-lock" "/tmp/.X11-unix/X${n}" 2>/dev/null || true
}

start_xvfb() {
	echo "[chrome-entrypoint] starting Xvfb $DISPLAY ($XVFB_SCREEN)"
	Xvfb "$DISPLAY" -screen 0 "$XVFB_SCREEN" -nolisten tcp -ac +extension RANDR \
		>>"$DATA_DIR/logs/xvfb.log" 2>&1 &
}

# TigerVNC Xvnc = X server + VNC server（一个进程），支持 RandR 与
# ExtendedDesktopSize（noVNC resize=remote 依赖），可在不掉线的情况下调整虚拟桌面分辨率。
# Xvfb 仅在 OCS_DISABLE_VNC=1 或找不到 Xvnc 时作为回退。
start_xvnc() {
	XVNC=""
	if command -v Xtigervnc >/dev/null 2>&1; then
		XVNC="Xtigervnc"
	elif command -v Xvnc >/dev/null 2>&1; then
		XVNC="Xvnc"
	else
		return 1
	fi
	echo "[chrome-entrypoint] starting $XVNC $DISPLAY (${DESKTOP_SIZE}, depth $DESKTOP_DEPTH)"
	# -localhost：RFB 只监听回环（5900 不对外）；-SecurityTypes None：无 VNC 密码，
	# 由 OCS 登录会话鉴权后经 /vnc 代理过来（与旧 x11vnc -nopw -localhost 等价）。
	"$XVNC" "$DISPLAY" -geometry "$DESKTOP_SIZE" -depth "$DESKTOP_DEPTH" \
		-rfbport 5900 -localhost -SecurityTypes None -AlwaysShared -AcceptSetDesktopSize \
		-desktop OCS -nolisten tcp \
		>>"$DATA_DIR/logs/xvnc.log" 2>&1 &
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
	# Debian 默认 Squared_for_Debian 风格带背景图，会调用 fbsetbg 设置壁纸；
	# 容器内没有壁纸工具时会弹 xmessage，且每次桌面 resize 都会再弹一次。
	# overlay 中必须用 background: unset（background: none 仍会调用 fbsetbg）。
	FB_DIR="$HOME/.fluxbox"
	mkdir -p "$FB_DIR"
	if ! grep -qsE '^[[:space:]]*background:[[:space:]]*unset[[:space:]]*$' "$FB_DIR/overlay"; then
		printf '\n! OCS: never run fbsetbg (it would show xmessage on every resize)\nbackground: unset\n' >>"$FB_DIR/overlay"
	fi
	# Chrome 默认按 --window-size 固定大小；让 fluxbox 在窗口打开时最大化，
	# 虚拟桌面分辨率变化（noVNC resize=remote）时最大化窗口会自动重新贴合工作区。
	FB_APPS="$FB_DIR/apps"
	if ! grep -qs 'OCS: maximize browser windows' "$FB_APPS"; then
		cat >>"$FB_APPS" <<'EOF'

# OCS: maximize browser windows so they follow the VNC desktop size
[app] (class=Chromium-browser)
  [Maximized] {yes}
[end]

[app] (class=Chromium)
  [Maximized] {yes}
[end]

[app] (class=Google-chrome)
  [Maximized] {yes}
[end]
EOF
	fi
	fluxbox >"$DATA_DIR/logs/fluxbox.log" 2>&1 &
	echo "[chrome-entrypoint] fluxbox 已启动"
}

# TigerVNC 的 Xvnc 虽然自带 VNC 扩展，但 X11 <-> VNC 的剪贴板桥接必须由
# vncconfig 常驻进程完成（没有它时 noVNC 发来的 ClientCutText 不会写进 X11 剪贴板，
# 远程 Ctrl+C 的内容也不会交给 VNC 客户端）。Debian 包里的命令名是 tigervncconfig，
# /usr/bin/vncconfig 是兼容软链。
start_vncconfig() {
	if pgrep -x tigervncconfig >/dev/null 2>&1 || pgrep -x vncconfig >/dev/null 2>&1; then
		return 0
	fi
	VNCCONFIG=""
	if command -v tigervncconfig >/dev/null 2>&1; then
		VNCCONFIG="tigervncconfig"
	elif command -v vncconfig >/dev/null 2>&1; then
		VNCCONFIG="vncconfig"
	else
		echo "[chrome-entrypoint] 未找到 vncconfig，VNC 剪贴板同步不可用" >&2
		return 0
	fi
	"$VNCCONFIG" -nowin >"$DATA_DIR/logs/vncconfig.log" 2>&1 &
	echo "[chrome-entrypoint] $VNCCONFIG 已启动（VNC 剪贴板同步）"
}

# VNC 只监听回环；由 OCS 的 HTTP 服务鉴权后代理过来，5900/6080 不对宿主机暴露
start_websockify() {
	# 6080 监听容器网络，供 OCS 主容器在登录鉴权后代理；不映射到宿主机
	websockify --web=/usr/share/novnc 0.0.0.0:6080 127.0.0.1:5900 \
		>"$DATA_DIR/logs/websockify.log" 2>&1 &
	echo "[chrome-entrypoint] VNC 就绪（websockify:6080 → Xvnc:5900，ocs-web 通过 /vnc 代理）"
}

if [ "${OCS_DISABLE_XVFB:-0}" != "1" ]; then
	if ! xdpyinfo -display "$DISPLAY" >/dev/null 2>&1; then
		clean_x_locks
		if [ "${OCS_DISABLE_VNC:-0}" = "1" ]; then
			start_xvfb
		elif ! start_xvnc; then
			echo "[chrome-entrypoint] 未找到 Xtigervnc/Xvnc，回退 Xvfb（VNC 桌面不可用）" >&2
			VNC_START_FAILED=1
			start_xvfb
		fi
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
		if [ "${OCS_DISABLE_VNC:-0}" != "1" ] && [ "${VNC_START_FAILED:-0}" != "1" ]; then
			start_vncconfig
			start_websockify
		fi
	fi
fi

exec node /app/broker.mjs

#!/bin/sh
# lanhijack-vps - 一键将域名部署到 VPS 外网路径（DNS + 证书 + nginx）
# 同时保留局域网本地劫持直连。所有配置保存在 /etc/config/lanhijack。
set -eu

# 页面通过 CGI/uwsgi 调用时 HOME 不是 /root，Dropbear 会去 $HOME/.ssh/known_hosts
# 找主机密钥而找不到，导致 SSH 拒绝连接。这里固定 HOME，保证读 /root/.ssh/known_hosts。
export HOME=/root

CFG=/etc/config/lanhijack
STATUS=/etc/config/lanhijack_vps_status
VPS_ADD=/usr/bin/vps-add.sh
VPS_REMOVE=/usr/bin/vps-remove.sh
SSH_KEY=/etc/dropbear/lanhijack_vps_ed25519
KNOWN=/etc/dropbear/lanhijack_vps_known_hosts
DRY=0

usage() {
	cat <<'EOF'
用法:
  lanhijack-vps config --host <IP> --port <端口> --user <用户> \
                       --key <私钥内容> --ak <华为云AK> --sk <华为云SK> \
                       [--region cn-north-4] [--zone fufu255.com]
  lanhijack-vps add <域名>
  lanhijack-vps remove <域名>
  lanhijack-vps list
  lanhijack-vps status <域名>
  lanhijack-vps doctor
EOF
}

uci_get() {
	local key="$1" section
	section=$(uci -q show lanhijack 2>/dev/null | sed -n 's/^lanhijack\.\([^.]*\)\.host=.*/\1/p' | head -1)
	[ -n "$section" ] || return 0
	uci -q get "lanhijack.$section.$key" 2>/dev/null || echo ""
}
log() { printf '%s\n' "$*"; }
die() { printf '错误: %s\n' "$*" >&2; exit 1; }
# POSIX shell quote: wrap in single quotes, escaping embedded single quotes
squote() { printf "'"; printf '%s' "$1" | sed "s/'/'\\\\''/g"; printf "'"; }

valid_domain() {
	case "$1" in
		'' | *[!A-Za-z0-9.-]* | .* | *. | *..*) return 1 ;;
	esac
	case "$1" in *.*) return 0 ;; *) return 1 ;; esac
}

write_key() {
	key="$1"
	mkdir -p "$(dirname "$SSH_KEY")"
	printf '%s\n' "$key" > "$SSH_KEY"
	chmod 600 "$SSH_KEY"
}

ssh_opts() {
	# 设备使用 Dropbear ssh：支持 -o BatchMode / -o StrictHostKeyChecking / -o Port
	# 信任的主机密钥放在 ~/.ssh/known_hosts（Dropbear 无 UserKnownHostsFile 选项）
	printf '%s' "-i $SSH_KEY -o BatchMode=yes -o StrictHostKeyChecking=yes -o Port=$(uci_get port)"
}

get_status() {
	[ -f "$STATUS" ] || return 0
	grep -E "^[^[:space:]]+" "$STATUS" | grep -E "^$1[[:space:]]" | awk '{print $2}'
}

set_status() {
	local d=$1 st=$2 tmp
	[ -f "$STATUS" ] || : > "$STATUS"
	tmp="$STATUS.tmp"
	grep -v "^$d[[:space:]]" "$STATUS" > "$tmp" 2>/dev/null || true
	printf '%s\t%s\n' "$d" "$st" >> "$tmp"
	mv "$tmp" "$STATUS"
}

cmd_config() {
	shift
	HOST="" PORT="" USER="" KEY="" AK="" SK="" REGION="cn-north-4" ZONE="fufu255.com"
	while [ "$#" -gt 0 ]; do
		case "$1" in
			--host) HOST="${2:-}"; shift 2 ;;
			--port) PORT="${2:-}"; shift 2 ;;
			--user) USER="${2:-}"; shift 2 ;;
			--key) KEY="${2:-}"; shift 2 ;;
			--ak) AK="${2:-}"; shift 2 ;;
			--sk) SK="${2:-}"; shift 2 ;;
			--region) REGION="${2:-}"; shift 2 ;;
			--zone) ZONE="${2:-}"; shift 2 ;;
			# 兼容旧参数名：--token 视为 AK（仅供历史配置迁移）
			--token) AK="${2:-}"; shift 2 ;;
			*) die "未知参数: $1" ;;
		esac
	done
	# --key 在私钥文件已存在时可以省略（页面留空表示沿用现有密钥）
	[ -n "$HOST" ] && [ -n "$PORT" ] && [ -n "$USER" ] || die "参数不完整"
	if [ -z "$KEY" ] && [ ! -f "$SSH_KEY" ]; then
		die "缺少 VPS 私钥，请提供 --key"
	fi
	case "$PORT" in '' | *[!0-9]*) die "端口不合法" ;; esac
	OLD_SECTION=$(uci -q show lanhijack 2>/dev/null | sed -n 's/^lanhijack\.\([^.]*\)\.host=.*/\1/p' | head -1)
	OLD_AK="" OLD_SK="" OLD_REGION="" OLD_ZONE=""
	if [ -n "$OLD_SECTION" ]; then
		OLD_AK=$(uci -q get "lanhijack.$OLD_SECTION.ak" 2>/dev/null || echo "")
		OLD_SK=$(uci -q get "lanhijack.$OLD_SECTION.sk" 2>/dev/null || echo "")
		OLD_TOKEN=$(uci -q get "lanhijack.$OLD_SECTION.token" 2>/dev/null || echo "")
		OLD_REGION=$(uci -q get "lanhijack.$OLD_SECTION.region" 2>/dev/null || echo "")
		OLD_ZONE=$(uci -q get "lanhijack.$OLD_SECTION.zone" 2>/dev/null || echo "")
		# 迁移期兼容：旧 token 字段当作 SK 回退来源
		[ -n "$OLD_SK" ] || OLD_SK="$OLD_TOKEN"
	fi
	uci -q delete "lanhijack.$OLD_SECTION" >/dev/null 2>&1 || true
	uci add lanhijack vps >/dev/null
	uci set lanhijack.@vps[-1].host="$HOST"
	uci set lanhijack.@vps[-1].port="$PORT"
	uci set lanhijack.@vps[-1].user="$USER"
	[ -n "$AK" ] || AK="$OLD_AK"
	[ -n "$SK" ] || SK="$OLD_SK"
	[ -n "$REGION" ] || REGION="$OLD_REGION"
	[ -n "$ZONE" ] || ZONE="$OLD_ZONE"
	[ -n "$AK" ] && uci set lanhijack.@vps[-1].ak="$AK"
	[ -n "$SK" ] && uci set lanhijack.@vps[-1].sk="$SK"
	[ -n "$REGION" ] && uci set lanhijack.@vps[-1].region="$REGION"
	[ -n "$ZONE" ] && uci set lanhijack.@vps[-1].zone="$ZONE"
	uci commit lanhijack
	# 私钥是 Dropbear 二进制格式，不能通过 shell 变量明文重写；
	# 只有当目标文件不存在时才从传入内容写入（PEM 文本格式）。
	if [ ! -f "$SSH_KEY" ]; then
		write_key "$KEY"
	fi
	log "已保存 VPS 配置（host=$HOST port=$PORT user=$USER dns=huaweicloud region=$REGION zone=$ZONE）"
}

cmd_add() {
	d=$1
	valid_domain "$d" || die "域名格式不正确"
	[ "$(uci_get host)" != "" ] || die "请先在页面配置 VPS"
	[ -f "$SSH_KEY" ] || die "缺少 VPS 私钥"
	# Dropbear 默认读取 ~/.ssh/known_hosts
	mkdir -p /root/.ssh
	[ -s "$KNOWN" ] && cat "$KNOWN" >> /root/.ssh/known_hosts 2>/dev/null || true
	sort -u /root/.ssh/known_hosts -o /root/.ssh/known_hosts 2>/dev/null || true
	[ "$(get_status "$d")" = "deployed" ] && { log "$d 已部署"; return 0; }

	set_status "$d" deploying
	# 调用 VPS 侧脚本（SSH 私钥与华为云 AK/SK 均来自设备配置，不经过页面明文传递）
	ssh $(ssh_opts) "$(uci_get user)@$(uci_get host)" \
		"bash -s -- --domain $(squote "$d") --ak $(squote "$(uci_get ak)") --sk $(squote "$(uci_get sk)") --region $(squote "$(uci_get region)") --zone $(squote "$(uci_get zone)")" \
		< "$VPS_ADD" > /tmp/lanhijack-vps-add.out 2>&1 || {
			cat /tmp/lanhijack-vps-add.out >&2
			set_status "$d" failed
			die "VPS 部署失败"
		}
	cat /tmp/lanhijack-vps-add.out
	rm -f /tmp/lanhijack-vps-add.out
	set_status "$d" deployed
	log "$d VPS 外网路径已部署"
}

cmd_remove() {
	d=$1
	valid_domain "$d" || die "域名格式不正确"
	[ "$(uci_get host)" != "" ] || die "请先配置 VPS"
	ssh $(ssh_opts) "$(uci_get user)@$(uci_get host)" \
		"bash -s -- $(squote "$d")" < "$VPS_REMOVE" > /tmp/lanhijack-vps-rm.out 2>&1 || {
			cat /tmp/lanhijack-vps-rm.out >&2
			die "VPS 移除失败"
		}
	cat /tmp/lanhijack-vps-rm.out
	rm -f /tmp/lanhijack-vps-rm.out
	grep -v "^$d[[:space:]]" "$STATUS" > "$STATUS.tmp" 2>/dev/null || true
	mv "$STATUS.tmp" "$STATUS"
	log "$d VPS 外网路径已移除"
}

cmd_list() {
	if [ -f "$STATUS" ]; then
		cat "$STATUS"
	fi
}

cmd_status() {
	d=$1
	st=$(get_status "$d")
	log "${st:-none}"
}

cmd_doctor() {
	echo "VPS 配置:"
	uci show lanhijack 2>/dev/null | sed -E 's/(ak|sk)=.*/\1=***/' || true
	echo "私钥: $([ -f "$SSH_KEY" ] && echo 存在 || echo 缺失)"
	echo "已知主机: $([ -f "$KNOWN" ] && echo 存在 || echo 缺失)"
	echo "状态:"
	cmd_list
}

[ "$(id -u)" = 0 ] || die "请用 root 运行"
[ "$#" -ge 1 ] || { usage; exit 2; }
case "$1" in
	config) cmd_config "$@" ;;
	add) [ "$#" -eq 2 ] || { usage; exit 2; }; cmd_add "$2" ;;
	remove) [ "$#" -eq 2 ] || { usage; exit 2; }; cmd_remove "$2" ;;
	list) cmd_list ;;
	status) [ "$#" -eq 2 ] || { usage; exit 2; }; cmd_status "$2" ;;
	doctor) cmd_doctor ;;
	*) usage; exit 2 ;;
esac

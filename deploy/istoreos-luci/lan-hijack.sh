#!/bin/sh
# lan-hijack - iStoreOS 局域网透明分流一键配置
# 为指定域名添加：DNS 分域记录 + 本地 CA 证书 + nginx 443/80 站点
set -eu

BASE=/etc/nginx/certs/ddnsto-lan
DNS_FILE=/etc/dnsmasq.conf
NGINX_DIR=/etc/nginx/conf.d
MAP_FILE="$NGINX_DIR/00-websocket-map.conf"
NGINX_CONF=/etc/nginx/uci.conf
DEVICE_IP=$(uci get network.lan.ipaddr 2>/dev/null || echo 192.168.1.2)
DRY=0
ALSO80=0
KIND=web

usage() {
	cat <<'EOF'
用法:
  lan-hijack                              交互式添加
  lan-hijack --add <域名> <IP:端口|luci> [--also-80]
  lan-hijack --list
  lan-hijack --list-tsv                   页面用的制表符格式
  lan-hijack --remove <域名>
  lan-hijack --dry-run --add ...          只显示将要执行的操作

说明:
  域名            例如 photos.ddnsto.com
  目标            IP:端口（如 192.168.1.2:2283），或 luci 表示 iStoreOS 管理页
  --also-80       同时创建 80 端口入口（仅当 DDNSTO 映射到本机 80 时需要）
EOF
}

die() { printf '错误: %s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

valid_domain() {
	case "$1" in
		'' | *[!A-Za-z0-9.-]* | .* | *. | *..*) return 1 ;;
	esac
	case "$1" in
		*.*) return 0 ;;
		*) return 1 ;;
	esac
}

valid_target() {
	case "$1" in
		*:*) ;;
		*) return 1 ;;
	esac
	h=${1%:*}
	p=${1##*:}
	case "$p" in '' | *[!0-9]*) return 1 ;; esac
	[ "$p" -ge 1 ] && [ "$p" -le 65535 ] || return 1
	case "$h" in
		'' | *[!0-9.]*) return 1 ;;
	esac
	return 0
}

check_ca() {
	[ -f "$BASE/ca.crt" ] && [ -f "$BASE/ca.key" ] ||
		die "找不到本地 CA: $BASE/ca.crt / ca.key"
}

issue_cert() {
	d=$1
	cert="$BASE/$d.crt"
	key="$BASE/$d.key"
	if [ -f "$cert" ] && [ -f "$key" ]; then
		say "证书已存在，复用: $cert"
		return 0
	fi
	if [ "$DRY" = 1 ]; then
		say "[dry-run] 签发证书 $d（SAN=$d）"
		return 0
	fi
	umask 077
	openssl ecparam -name prime256v1 -genkey -noout -out "$key"
	openssl req -new -key "$key" -subj "/CN=$d" -out "$BASE/$d.csr"
	{
		echo 'basicConstraints=critical,CA:FALSE'
		echo 'keyUsage=critical,digitalSignature'
		echo 'extendedKeyUsage=serverAuth'
		echo "subjectAltName=DNS:$d"
	} > "$BASE/$d.ext.cnf"
	openssl x509 -req -in "$BASE/$d.csr" -CA "$BASE/ca.crt" -CAkey "$BASE/ca.key" \
		-CAcreateserial -days 825 -sha256 -extfile "$BASE/$d.ext.cnf" \
		-out "$cert" >/dev/null 2>&1
	rm -f "$BASE/$d.csr"
	chmod 644 "$cert"
	say "证书已签发: $cert"
}

ensure_map() {
	[ "$KIND" = web ] || return 0
	if [ -f "$MAP_FILE" ] && grep -q 'connection_upgrade_app' "$MAP_FILE"; then
		return 0
	fi
	[ "$DRY" = 1 ] && { say "[dry-run] 写入 $MAP_FILE"; return 0; }
	cat > "$MAP_FILE" <<'EOF'
map $http_upgrade $connection_upgrade_app {
    default upgrade;
    ''      close;
}
EOF
}

proxy_body() {
	proto=$1
	cat <<EOF
    client_max_body_size 0;
    location / {
        proxy_pass http://$TARGET;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto $proto;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$connection_upgrade_app;
        proxy_request_buffering off;
        proxy_read_timeout 3600s;
    }
EOF
}

write_conf() {
	d=$1
	conf="$NGINX_DIR/60-$d.conf"
	[ -e "$conf" ] && die "站点已存在: $conf（先执行 --remove $d）"
	if [ "$DRY" = 1 ]; then
		say "[dry-run] 写入 $conf"
		[ "$ALSO80" = 1 ] && say "[dry-run] 同时写入 80 端口 server 块"
		return 0
	fi
	{
		echo 'server {'
		echo '    listen 443 ssl;'
		echo '    listen [::]:443 ssl;'
		echo "    server_name $d;"
		echo '    include restrict_locally;'
		echo '    absolute_redirect off;'
		echo "    ssl_certificate     $BASE/$d.crt;"
		echo "    ssl_certificate_key $BASE/$d.key;"
		echo '    ssl_protocols TLSv1.2 TLSv1.3;'
		if [ "$KIND" = luci ]; then
			echo '    include conf.d/*.locations;'
		else
			proxy_body https
		fi
		echo '}'
		if [ "$ALSO80" = 1 ]; then
			echo
			echo 'server {'
			echo '    listen 80;'
			echo '    listen [::]:80;'
			echo "    server_name $d;"
			echo '    include restrict_locally;'
			echo '    absolute_redirect off;'
			if [ "$KIND" = luci ]; then
				echo '    include conf.d/*.locations;'
			else
				proxy_body https
			fi
			echo '}'
		fi
	} > "$conf"
	say "站点已写入: $conf"
}

add_dns() {
	d=$1
	line1="address=/$d/$DEVICE_IP"
	line2="rebind-domain-ok=/$d/"
	if grep -Fq "address=/$d/" "$DNS_FILE"; then
		if ! grep -Fq "$line1" "$DNS_FILE"; then
			die "$d 已有不同的 DNS 记录，请先检查 $DNS_FILE"
		fi
	else
		if [ "$DRY" = 1 ]; then
			say "[dry-run] 追加 $line1"
		else
			printf '%s\n' "$line1" >> "$DNS_FILE"
		fi
	fi
	if ! grep -Fq "$line2" "$DNS_FILE"; then
		if [ "$DRY" = 1 ]; then
			say "[dry-run] 追加 $line2"
		else
			printf '%s\n' "$line2" >> "$DNS_FILE"
		fi
	fi
}

reload_services() {
	[ "$DRY" = 1 ] && return 0
	/etc/init.d/dnsmasq restart >/dev/null 2>&1 || say "警告: dnsmasq 重启失败"
	say "重启 passwall 解析实例（代理会短暂中断）..."
	/etc/init.d/passwall restart >/dev/null 2>&1 || say "警告: passwall 重启失败"
	sleep 2
	/etc/init.d/nginx reload >/dev/null 2>&1 || say "警告: nginx 重载失败"
}

verify() {
	d=$1
	[ "$DRY" = 1 ] && return 0
	answer=$(nslookup "$d" 127.0.0.1 2>/dev/null | grep -A2 'Name:' | grep 'Address:' | head -1 || true)
	say "DNS: ${answer:-查询失败}"
	code=$(curl -sk -o /dev/null -w '%{http_code}' --max-time 10 \
		--resolve "$d:443:127.0.0.1" "https://$d/" 2>/dev/null || echo 000)
	say "本地 HTTPS: HTTP $code"
	issuer=$(echo | openssl s_client -connect 127.0.0.1:443 -servername "$d" 2>/dev/null |
		openssl x509 -noout -issuer 2>/dev/null || true)
	say "证书: ${issuer:-未取到}"
}

do_add() {
	d=$1
	t=$2
	[ "$(id -u)" = 0 ] || die "请用 root 运行"
	valid_domain "$d" || die "域名格式不正确: $d"
	check_ca
	KIND=web
	if [ "$t" = luci ] || [ "$t" = LuCI ]; then
		KIND=luci
		ALSO80=1
		TARGET=luci
	elif valid_target "$t"; then
		TARGET=$t
		h=${t%:*}
		p=${t##*:}
		if [ "$h" = "$DEVICE_IP" ] || [ "$h" = 127.0.0.1 ]; then
			[ "$p" = 443 ] && die "目标端口不能是 443（会与 nginx 冲突）"
			if [ "$p" = 80 ]; then
				say "目标为本机 80 端口，按 LuCI 处理"
				KIND=luci
				ALSO80=1
			fi
		fi
	else
		die "目标格式不正确: $t（示例 192.168.1.2:8080 或 luci）"
	fi

	conflicts=$(grep -rl "server_name[[:space:]]*$d;" "$NGINX_DIR" 2>/dev/null |
		grep -v "60-$d.conf" || true)
	[ -z "$conflicts" ] || die "域名已被现有站点占用: $conflicts"

	say "== 域名: $d  目标: $TARGET  设备 IP: $DEVICE_IP"
	[ "$DRY" = 1 ] || cp "$DNS_FILE" "$DNS_FILE.bak-lan-hijack"

	issue_cert "$d"
	ensure_map
	write_conf "$d"
	add_dns "$d"

	if [ "$DRY" = 0 ]; then
		nginx -t -c "$NGINX_CONF" >/dev/null 2>&1 || {
			rm -f "$NGINX_DIR/60-$d.conf"
			die "nginx 配置校验失败，已删除新站点文件"
		}
	fi
	reload_services
	verify "$d"

	say ""
	say "完成。请确认 DDNSTO 控制台里 $d 映射到 $TARGET。"
	say "新加入的局域网设备如需无告警访问，请先信任: $BASE/ca.crt"
}

do_remove() {
	d=$1
	[ "$(id -u)" = 0 ] || die "请用 root 运行"
	valid_domain "$d" || die "域名格式不正确: $d"
	conf="$NGINX_DIR/60-$d.conf"
	[ "$DRY" = 1 ] || cp "$DNS_FILE" "$DNS_FILE.bak-lan-hijack"
	if [ -f "$conf" ]; then
		[ "$DRY" = 1 ] && say "[dry-run] 删除 $conf" || rm -f "$conf"
	else
		say "提示: 没有找到 $conf"
	fi
	if grep -Fq "/$d/" "$DNS_FILE"; then
		if [ "$DRY" = 1 ]; then
			say "[dry-run] 从 $DNS_FILE 删除 $d 的记录"
		else
			awk -v d="$d" 'index($0, "/" d "/") == 0' "$DNS_FILE" > "$DNS_FILE.tmp"
			mv "$DNS_FILE.tmp" "$DNS_FILE"
		fi
	fi
	[ "$DRY" = 1 ] || rm -f "$BASE/$d.crt" "$BASE/$d.key" "$BASE/$d.ext.cnf" "$BASE/$d.csr"
	reload_services
	say "已移除 $d"
}

do_list() {
	say "分域记录（指向 $DEVICE_IP）:"
	grep -E '^address=/' "$DNS_FILE" 2>/dev/null |
		grep -F "/$DEVICE_IP" |
		sed -E 's#^address=/##; s#/# #g' | awk '{print "  " $1}' || true
	say "本地站点:"
	ls "$NGINX_DIR"/60-*.conf 2>/dev/null |
		sed -E 's#.*/60-##; s#\.conf$##; s#^#  #' || say "  （无）"
}

list_tsv() {
	{
		grep -E '^address=/' "$DNS_FILE" 2>/dev/null |
			grep -F "/$DEVICE_IP" |
			sed -E 's#^address=/([^/]+)/.*#\1#' || true
		for f in "$NGINX_DIR"/60-*.conf; do
			[ -e "$f" ] || continue
			sed -n 's/.*server_name[[:space:]]*\([^;]*\);.*/\1/p' "$f" | head -1
		done
	} | sort -u | while read -r d; do
		[ -n "$d" ] || continue
		conf=""
		src="dns-only"
		if [ -f "$NGINX_DIR/60-$d.conf" ]; then
			conf="$NGINX_DIR/60-$d.conf"
			if grep -Fq "address=/$d/$DEVICE_IP" "$DNS_FILE"; then
				src="script"
			else
				src="orphan"
			fi
		else
			for f in "$NGINX_DIR"/*.conf; do
				[ -e "$f" ] || continue
				case "$f" in
					*"/60-$d.conf" | *"/00-websocket-map.conf" | *"/luci-manager.conf") continue ;;
				esac
				if grep -q "server_name[[:space:]]*$d;" "$f" 2>/dev/null; then
					conf="$f"
					src="base"
					break
				fi
			done
		fi
		target="-"
		kind="-"
		p80="no"
		if [ -n "$conf" ]; then
			if grep -q 'include conf.d/\*\.locations' "$conf"; then
				kind="luci"
				target="luci"
			else
				target=$(grep -o 'proxy_pass http://[^;]*' "$conf" | head -1 |
					sed 's#proxy_pass http://##')
				[ -n "$target" ] || target="-"
				kind="web"
			fi
			grep -q 'listen 80;' "$conf" && p80="yes"
		fi
		printf '%s\t%s\t%s\t%s\t%s\n' "$d" "$target" "$kind" "$src" "$p80"
	done
}

interactive() {
	[ -t 0 ] || die "当前不是交互终端，请使用 --add <域名> <IP:端口|luci>"
	[ "$(id -u)" = 0 ] || die "请用 root 运行"
	say "iStoreOS 局域网透明分流配置（设备 IP: $DEVICE_IP）"
	say ""
	printf '域名（如 photos.ddnsto.com）: '
	read -r d
	[ -n "${d:-}" ] || die "域名不能为空"
	printf '目标 IP:端口（如 192.168.1.2:2283；输入 luci 表示管理页）: '
	read -r t
	[ -n "${t:-}" ] || die "目标不能为空"
	if [ "$t" != luci ] && [ "$t" != LuCI ]; then
		printf 'DDNSTO 是否映射到本机 80 端口？[y/N]: '
		read -r a
		case "${a:-}" in y | Y | yes | YES) ALSO80=1 ;; esac
	fi
	do_add "$d" "$t"
}

[ "$(id -u)" = 0 ] || [ "${1:-}" = --list ] || [ "${1:-}" = --list-tsv ] || \
	[ "${1:-}" = --help ] || [ "${1:-}" = -h ] || die "请用 root 运行"
[ -f "$NGINX_CONF" ] || die "找不到 $NGINX_CONF"

if [ "${1:-}" = --dry-run ]; then
	DRY=1
	shift
fi

case "${1:-}" in
	'') interactive ;;
	--add)
		shift
		[ $# -ge 2 ] || die "--add 需要域名和目标"
		d=$1
		t=$2
		shift 2
		for arg in "$@"; do
			case "$arg" in
				--also-80) ALSO80=1 ;;
				*) die "未知参数: $arg" ;;
			esac
		done
		do_add "$d" "$t"
		;;
	--remove)
		[ $# -eq 2 ] || die "--remove 需要域名"
		do_remove "$2"
		;;
	--list) do_list ;;
	--list-tsv) list_tsv ;;
	-h | --help) usage ;;
	*)
		usage
		exit 2
		;;
esac

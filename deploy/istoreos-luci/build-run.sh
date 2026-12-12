#!/bin/sh
# 把 deploy/istoreos-luci 打成自解压安装包（.run）
# 在目标设备上执行：sh luci-app-ocs-stack-<版本>.run
# 卸载：sh luci-app-ocs-stack-<版本>.run --uninstall
set -e

SRC=$(cd "$(dirname "$0")" && pwd)
OUT=${1:-$SRC/dist}
PKG=luci-app-ocs-stack
VER=1.0.0

WORK=/tmp/runbuild.$$
DATA=$WORK/data
mkdir -p "$DATA/usr/libexec/istorec" \
         "$DATA/usr/lib/lua/luci/controller" \
         "$DATA/usr/lib/lua/luci/model/cbi" \
         "$DATA/usr/lib/lua/luci/view/tasks" \
         "$DATA/usr/share/$PKG/config" \
         "$OUT"

cp -f "$SRC/tasks/docker_plus.htm" "$DATA/usr/lib/lua/luci/view/tasks/docker_plus.htm"
chmod 644 "$DATA/usr/lib/lua/luci/view/tasks/docker_plus.htm"

for app in ocsweb; do
	mkdir -p "$DATA/usr/lib/lua/luci/view/$app"
	cp -f "$SRC/$app/controller.lua" "$DATA/usr/lib/lua/luci/controller/$app.lua"
	cp -f "$SRC/$app/cbi.lua" "$DATA/usr/lib/lua/luci/model/cbi/$app.lua"
	cp -f "$SRC/$app/status.htm" "$DATA/usr/lib/lua/luci/view/$app/status.htm"
	cp -f "$SRC/$app/istorec.sh" "$DATA/usr/libexec/istorec/$app.sh"
	cp -f "$SRC/$app/config" "$DATA/usr/share/$PKG/config/$app"
	chmod 644 "$DATA/usr/lib/lua/luci/controller/$app.lua" \
	          "$DATA/usr/lib/lua/luci/model/cbi/$app.lua" \
	          "$DATA/usr/lib/lua/luci/view/$app/status.htm"
	chmod 755 "$DATA/usr/libexec/istorec/$app.sh"
	chmod 600 "$DATA/usr/share/$PKG/config/$app"
done

cd "$DATA" && tar czf "$WORK/payload.tar.gz" ./

RUN="$OUT/$PKG-$VER.run"

cat > "$RUN" <<'HEADER'
#!/bin/sh
# luci-app-ocs-stack 自解压安装包
#   sh 本文件              安装 / 覆盖安装
#   sh 本文件 --uninstall  卸载（保留 /etc/config 下的配置）
set -e
SELF=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")
PKG=luci-app-ocs-stack

if [ "$1" = "--uninstall" ]; then
	rm -f /usr/libexec/istorec/ocsweb.sh
	rm -f /usr/lib/lua/luci/controller/ocsweb.lua
	rm -f /usr/lib/lua/luci/model/cbi/ocsweb.lua
	rm -rf /usr/lib/lua/luci/view/ocsweb
	rm -f /usr/lib/lua/luci/view/tasks/docker_plus.htm
	rm -rf "/usr/share/$PKG"
	rm -f /tmp/luci-indexcache* 2>/dev/null || true
	rm -rf /tmp/luci-modulecache 2>/dev/null || true
	echo "已卸载页面；/etc/config/ocsweb 保留，如需删除请手动 rm"
	exit 0
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
LINE=$(awk '/^__PAYLOAD_BELOW__$/ {print NR + 1; exit 0}' "$SELF")
tail -n +"$LINE" "$SELF" | tar xzf - -C "$TMP"

mkdir -p /usr/libexec/istorec /usr/lib/lua/luci/controller /usr/lib/lua/luci/model/cbi /usr/lib/lua/luci/view/tasks
cp -rf "$TMP/usr/." /

for app in ocsweb; do
	if [ ! -f "/etc/config/$app" ]; then
		cp "/usr/share/$PKG/config/$app" "/etc/config/$app"
		chmod 600 "/etc/config/$app"
	fi
done

rm -f /tmp/luci-indexcache* 2>/dev/null || true
rm -rf /tmp/luci-modulecache 2>/dev/null || true

echo "安装完成：OCS Web 已出现在「服务」菜单"
exit 0
__PAYLOAD_BELOW__
HEADER

cat "$WORK/payload.tar.gz" >> "$RUN"
chmod 755 "$RUN"

echo "built: $RUN"
ls -lh "$RUN"
rm -rf "$WORK"

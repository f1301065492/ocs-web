#!/bin/sh
# 在 iStoreOS 上安装 OCS Web 的 LuCI 管理页面
# 用法：sh install.sh
# 注意：iStoreOS 的 busybox 没有 install/luac，这里只用 cp + chmod
set -e

SRC=$(cd "$(dirname "$0")" && pwd)

cp -f "$SRC/tasks/docker_plus.htm" /usr/lib/lua/luci/view/tasks/docker_plus.htm

for app in ocsweb lanhijack; do
	cp -f "$SRC/$app/controller.lua" "/usr/lib/lua/luci/controller/$app.lua"
	cp -f "$SRC/$app/cbi.lua" "/usr/lib/lua/luci/model/cbi/$app.lua"
	mkdir -p "/usr/lib/lua/luci/view/$app"
	cp -f "$SRC/$app/status.htm" "/usr/lib/lua/luci/view/$app/status.htm"
	if [ -f "$SRC/$app/istorec.sh" ]; then
		cp -f "$SRC/$app/istorec.sh" "/usr/libexec/istorec/$app.sh"
		chmod 755 "/usr/libexec/istorec/$app.sh"
	fi
	if [ ! -f "/etc/config/$app" ]; then
		cp -f "$SRC/$app/config" "/etc/config/$app"
		chmod 600 "/etc/config/$app"
	fi
done

if [ -f "$SRC/lan-hijack.sh" ]; then
	cp -f "$SRC/lan-hijack.sh" /usr/bin/lan-hijack
	chmod 755 /usr/bin/lan-hijack
fi

# LuCI 菜单缓存，删掉让新页面立刻出现
rm -f /tmp/luci-indexcache* 2>/dev/null || true
rm -rf /tmp/luci-modulecache 2>/dev/null || true

echo "installed: /usr/libexec/istorec/ocsweb.sh"
echo "installed: luci controller + cbi + view for ocsweb"
echo "installed: /usr/lib/lua/luci/view/tasks/docker_plus.htm"

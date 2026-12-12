#!/bin/sh
# 安装「局域网分流」LuCI 页面 + VPS 一键部署脚本
set -e

SRC=$(cd "$(dirname "$0")" && pwd)

mkdir -p /usr/lib/lua/luci/view/lanhijack /usr/lib/lua/luci/controller \
	/usr/lib/lua/luci/model/cbi/lanhijack
cp -f "$SRC/controller.lua" /usr/lib/lua/luci/controller/lanhijack.lua
cp -f "$SRC/cbi.lua" /usr/lib/lua/luci/model/cbi/lanhijack.lua
cp -f "$SRC/vps.lua" /usr/lib/lua/luci/model/cbi/lanhijack/vps.lua
cp -f "$SRC/status.htm" /usr/lib/lua/luci/view/lanhijack/status.htm
cp -f "$SRC/vps.htm" /usr/lib/lua/luci/view/lanhijack/vps.htm
chmod 644 /usr/lib/lua/luci/controller/lanhijack.lua \
	/usr/lib/lua/luci/model/cbi/lanhijack.lua \
	/usr/lib/lua/luci/model/cbi/lanhijack/vps.lua \
	/usr/lib/lua/luci/view/lanhijack/status.htm \
	/usr/lib/lua/luci/view/lanhijack/vps.htm

if [ ! -f /etc/config/lanhijack ]; then
	cp -f "$SRC/config" /etc/config/lanhijack
	chmod 600 /etc/config/lanhijack
fi

# 本地劫持主脚本
if [ -f "$SRC/../lan-hijack.sh" ]; then
	cp -f "$SRC/../lan-hijack.sh" /usr/bin/lan-hijack
	chmod 755 /usr/bin/lan-hijack
fi

# VPS 一键部署编排脚本（设备侧）
if [ -f "$SRC/../lanhijack-vps.sh" ]; then
	cp -f "$SRC/../lanhijack-vps.sh" /usr/bin/lanhijack-vps
	chmod 755 /usr/bin/lanhijack-vps
fi

# 华为云 DNS 辅助脚本与 VPS 辅助脚本已迁出本仓库，备份于 /mnt/data/project/iStoreOS/。
# 如需 VPS 部署，请从备份中单独上传到 VPS /usr/local/bin/ 与设备 /usr/bin/。
# VPS 依赖：pip3 install huaweicloudsdkdns huaweicloudsdkcore
# 凭据：环境变量 CLOUD_SDK_AK / CLOUD_SDK_SK / HW_DNS_REGION / HW_DNS_ZONE

# VPS 侧辅助脚本（供设备通过 SSH 调用；也便于人工在 VPS 上使用）
# 兼容两种布局：仓库中 lanhijack/ 位于 deploy/istoreos-luci/ 下（../../vps），
# 临时部署目录中位于同级（../vps）。
VPS_SRC=""
[ -f "$SRC/../../vps/vps-add.sh" ] && VPS_SRC="$SRC/../../vps"
[ -z "$VPS_SRC" ] && [ -f "$SRC/../vps/vps-add.sh" ] && VPS_SRC="$SRC/../vps"
if [ -n "$VPS_SRC" ]; then
	cp -f "$VPS_SRC/vps-add.sh" /usr/bin/vps-add.sh
	cp -f "$VPS_SRC/vps-remove.sh" /usr/bin/vps-remove.sh
	chmod 755 /usr/bin/vps-add.sh /usr/bin/vps-remove.sh
fi

mkdir -p /etc/dropbear
touch /etc/dropbear/lanhijack_vps_known_hosts
chmod 600 /etc/dropbear/lanhijack_vps_known_hosts

# 长 URL 支持：工作区页面一次请求数十个插件（/plugins/??a,b,c...），
# URL 可达 2000+ 字符。默认 large_client_header_buffers 2 1k 会截断请求行，
# 导致 HTTP/2 framing error / ERR_CONNECTION_CLOSED。
# 同时改运行配置和模板（uci.conf 在 nginx 启动时从 template 重新生成）。
for f in /etc/nginx/uci.conf /etc/nginx/uci.conf.template; do
	[ -f "$f" ] || continue
	if grep -q 'large_client_header_buffers 2 1k;' "$f"; then
		sed -i 's|large_client_header_buffers 2 1k;|large_client_header_buffers 4 64k;\n\tclient_header_buffer_size 16k;|' "$f"
		echo "patched: $f (header buffers 2 1k -> 4 64k)"
	fi
done
if [ -f /etc/nginx/uci.conf ]; then
	nginx -t -c /etc/nginx/uci.conf >/dev/null 2>&1 && /etc/init.d/nginx reload >/dev/null 2>&1 || true
fi

rm -f /tmp/luci-indexcache* 2>/dev/null || true
rm -rf /tmp/luci-modulecache 2>/dev/null || true

echo "installed: luci controller + cbi + view for lanhijack"
echo "installed: /usr/bin/lan-hijack /usr/bin/lanhijack-vps"
echo "note: /usr/bin/vps-add.sh /usr/bin/vps-remove.sh 位于 iStoreOS 备份目录，本项目未提供；如需 VPS 部署请从备份单独上传"

module("luci.controller.lanhijack", package.seeall)

function index()
	-- 父入口：两个子页面由 firstchild() 渲染成标签页
	entry({"admin", "services", "lanhijack"},
		firstchild(),
		_("局域网分流"), 35).dependent = true

	entry({"admin", "services", "lanhijack", "config"},
		cbi("lanhijack"), _("劫持域名"), 10)

	entry({"admin", "services", "lanhijack", "vps"},
		cbi("lanhijack/vps"), _("VPS 外网"), 20)

	entry({"admin", "services", "lanhijack", "add"}, call("action_add")).leaf = true
	entry({"admin", "services", "lanhijack", "delete"}, call("action_delete")).leaf = true
	entry({"admin", "services", "lanhijack", "vps_config"}, call("action_vps_config")).leaf = true
end

local function valid_domain(domain)
	return domain:match("^[A-Za-z0-9][A-Za-z0-9%.%-]*%.[A-Za-z0-9%-]+$") ~= nil
end

local function run_logged(cmd, tmp)
	local sys = require "luci.sys"
	local util = require "luci.util"
	local rc = sys.call(cmd .. " >" .. util.shellquote(tmp) .. " 2>&1")
	local out = util.trim(util.exec("cat " .. util.shellquote(tmp) .. " 2>/dev/null"))
	os.remove(tmp)
	return rc, out
end

function action_add()
	local http = require "luci.http"
	local disp = require "luci.dispatcher"
	local util = require "luci.util"

	if not disp.test_post_security() then return end

	local domain = util.trim(http.formvalue("domain") or "")
	local target = util.trim(http.formvalue("target") or "")
	local also80 = http.formvalue("also80")
	local via_vps = http.formvalue("viavps") == "1"

	if not valid_domain(domain) then
		http.status(400, "域名格式不正确")
		return
	end

	local is_luci = target:lower() == "luci"
	if not is_luci then
		local host, port = target:match("^([0-9%.]+):(%d+)$")
		if not host or not port or tonumber(port) < 1 or tonumber(port) > 65535 then
			http.status(400, "目标格式不正确，应为 IP:端口 或 luci")
			return
		end
	end

	-- 1. 本地劫持（局域网直连，本地 CA）
	local cmd = "/usr/bin/lan-hijack --add " ..
		util.shellquote(domain) .. " " .. util.shellquote(target)
	if also80 == "1" then cmd = cmd .. " --also-80" end

	local tmp = util.trim(util.exec("mktemp /tmp/lanhijack-add.XXXXXX 2>/dev/null") or "")
	if tmp == "" then tmp = "/tmp/lanhijack-add.out" end
	local rc, out = run_logged(cmd, tmp)
	if rc ~= 0 then
		http.status(400, out ~= "" and out or "添加失败")
		return
	end

	-- 2. VPS 外网路径（保留本地直连；外网走 VPS 公共证书）
	if via_vps then
		local vcmd = "/usr/bin/lanhijack-vps add " .. util.shellquote(domain)
		tmp = util.trim(util.exec("mktemp /tmp/lanhijack-vps-add.XXXXXX 2>/dev/null") or "")
		if tmp == "" then tmp = "/tmp/lanhijack-vps-add.out" end
		local vrc, vout = run_logged(vcmd, tmp)
		if vrc ~= 0 then
			http.status(400, "本地域名已添加，但 VPS 部署失败: " ..
				(vout ~= "" and vout or "未知错误"))
			return
		end
	end

	http.redirect(disp.build_url("admin", "services", "lanhijack", "config"))
end

function action_delete()
	local http = require "luci.http"
	local disp = require "luci.dispatcher"
	local sys = require "luci.sys"
	local util = require "luci.util"

	if not disp.test_post_security() then return end

	local domain = http.formvalue("domain") or ""
	if not valid_domain(domain) then
		http.status(400, "Bad Request")
		return
	end

	local listed = false
	for line in util.exec("/usr/bin/lan-hijack --list-tsv 2>/dev/null"):gmatch("[^\n]+") do
		if line:match("^([^\t]+)") == domain then listed = true; break end
	end
	if not listed then
		http.status(404, "Not Found")
		return
	end

	-- VPS 侧若已部署，先移除；失败不阻断本地记录删除
	if util.exec("/usr/bin/lanhijack-vps status " .. util.shellquote(domain) .. " 2>/dev/null"):match("deployed") then
		sys.call("/usr/bin/lanhijack-vps remove " .. util.shellquote(domain) .. " >/dev/null 2>&1")
	end

	local rc = sys.call("/usr/bin/lan-hijack --remove " .. util.shellquote(domain) ..
		" >/dev/null 2>&1")
	if rc ~= 0 then
		http.status(500, "Remove failed")
		return
	end

	http.redirect(disp.build_url("admin", "services", "lanhijack", "config"))
end

function action_vps_config()
	local http = require "luci.http"
	local disp = require "luci.dispatcher"
	local sys = require "luci.sys"
	local util = require "luci.util"

	if not disp.test_post_security() then return end

	local host = util.trim(http.formvalue("host") or "")
	local port = util.trim(http.formvalue("port") or "")
	local user = util.trim(http.formvalue("user") or "")
	local key = http.formvalue("key") or ""
	local ak = util.trim(http.formvalue("ak") or "")
	local sk = util.trim(http.formvalue("sk") or "")
	local region = util.trim(http.formvalue("region") or "")
	local zone = util.trim(http.formvalue("zone") or "")

	if host == "" or port == "" or user == "" then
		http.status(400, "请填写 VPS 地址、端口和用户")
		return
	end
	if not port:match("^%d+$") or tonumber(port) < 1 or tonumber(port) > 65535 then
		http.status(400, "端口不合法")
		return
	end

	-- 已配置过且未重新填写 AK/SK 时，沿用已保存的值；兼容旧 token 字段（作为 SK 的迁移来源）
	local uci = (require "luci.model.uci").cursor()
	local vps_section = nil
	uci:foreach("lanhijack", "vps", function(s) vps_section = vps_section or s[".name"] end)
	if vps_section then
		if ak == "" then ak = uci:get("lanhijack", vps_section, "ak") or "" end
		if sk == "" then sk = uci:get("lanhijack", vps_section, "sk") or "" end
		if region == "" then region = uci:get("lanhijack", vps_section, "region") or "cn-north-4" end
		if zone == "" then zone = uci:get("lanhijack", vps_section, "zone") or "fufu255.com" end
	end
	if ak == "" or sk == "" then
		http.status(400, "请填写华为云 AK 和 SK（首次配置两项都必须填写）")
		return
	end

	-- 私钥留空表示沿用已保存的密钥文件；若填了内容，只做基本检查，不强制 PEM 文本
	-- （设备上现有的是 Dropbear 二进制密钥，不能要求包含 "PRIVATE KEY"）
	if key ~= "" and #key < 40 then
		http.status(400, "私钥内容过短，请粘贴完整私钥或留空沿用现有密钥")
		return
	end
	local keyfile = "/etc/dropbear/lanhijack_vps_ed25519"
	local kf = io.open(keyfile, "r")
	local have_key = kf ~= nil
	if kf then kf:close() end
	if key == "" and not have_key then
		http.status(400, "请粘贴 VPS 专用私钥（PEM 文本）")
		return
	end

	-- 私钥以二进制安全方式写入（不经过 shell 参数）
	if key ~= "" then
		local f = io.open(keyfile, "w")
		if not f then http.status(500, "无法写入私钥"); return end
		f:write(key)
		f:close()
		sys.call("chmod 600 " .. keyfile)
	end

	local cmd = "/usr/bin/lanhijack-vps config" ..
		" --host " .. util.shellquote(host) ..
		" --port " .. util.shellquote(port) ..
		" --user " .. util.shellquote(user) ..
		" --ak " .. util.shellquote(ak) ..
		" --sk " .. util.shellquote(sk) ..
		" --region " .. util.shellquote(region) ..
		" --zone " .. util.shellquote(zone)

	local tmp = "/tmp/lanhijack-vps-config.out"
	local rc, out = run_logged(cmd, tmp)
	if rc ~= 0 then
		http.status(400, out ~= "" and out or "VPS 配置保存失败")
		return
	end

	http.redirect(disp.build_url("admin", "services", "lanhijack", "vps"))
end

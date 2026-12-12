--[[
OCS Web 容器管理页面（仿 Immich 的 iStore 应用页面）
]]--

local taskd = require "luci.model.tasks"
local http = require "luci.http"
local sys = require "luci.sys"
local util = require "luci.util"
local translate = require("luci.i18n").translate
local m, s, o

m = taskd.docker_map("ocsweb", "ocsweb", "/usr/libexec/istorec/ocsweb.sh",
	"OCS Web",
	translate("把原 OCS 桌面软件重构成网页版：多开浏览器、用户脚本、实时画面与鼠标键盘控制。")
		.. translate("官网：") .. ' <a href="https://ocsjs.com/" target="_blank">https://ocsjs.com/</a>')

-- 使用带「重建容器 / 导入 tar 后重建」按钮的模板
m.template = "tasks/docker_plus"

-- 让自定义动作也能触发后台任务
local base_apply = m.on_after_apply
m.on_after_apply = function(self)
	local action = http.formvalue("cbi.apply") or ""
	if action == "rebuild" or action == "import" then
		local cmd = string.format("\"%s\" %s", self.script_path, action)
		if sys.call("/etc/init.d/tasks task_add " .. self.task_id .. " " .. util.shellquote(cmd) .. " >/dev/null 2>&1") ~= 0 then
			self.task_start_failed = true
			self.message = translate("配置已保存，但任务启动失败")
		end
		return
	end
	return base_apply(self)
end

s = m:section(SimpleSection, translate("服务状态"), translate("OCS Web 的状态："))
s:append(Template("ocsweb/status"))

s = m:section(TypedSection, "main", translate("安装配置"),
	translate("以下参数在安装、升级、重建时生效："))
s.addremove = false
s.anonymous = true

o = s:option(Value, "port", translate("端口") .. "<b>*</b>")
o.default = "8080"
o.datatype = "port"

o = s:option(Value, "config_path", translate("部署目录") .. "<b>*</b>")
o.default = "/mnt/vio3-1/ocs-web"
o.rmempty = false
o.datatype = "string"

o = s:option(Value, "import_path", translate("本地镜像 tar"))
o.default = ""
o.datatype = "string"
o.placeholder = "/mnt/vio3-1/下载/ocs-web.tar.gz"
o.description = translate("供「导入 tar 后重建」按钮使用：先 docker load 这个文件，再重建容器。")

o = s:option(Value, "source_build", translate("升级方式"))
o.default = "1"
o:value("1", translate("从源码重新构建（推荐）"))
o:value("0", translate("拉取镜像"))
o.description = translate("ocs-web 是本地构建的镜像，没有上游可拉，正常升级用源码重建。")

return m

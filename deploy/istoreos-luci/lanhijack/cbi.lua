local translate = require("luci.i18n").translate
local m, s

m = Map("lanhijack", translate("局域网分流"),
	translate("管理在局域网内解析到本机的域名。删除会同时移除 VPS 外网配置（如已部署），DDNSTO 旧域名不受影响。"))
m.pageaction = false

s = m:section(SimpleSection, translate("劫持域名"),
	translate("新加入局域网的设备需先信任本地 CA，浏览器才不会提示证书错误。"))
s:append(Template("lanhijack/status"))

return m

local translate = require("luci.i18n").translate
local m, s

m = Map("lanhijack", translate("VPS 外网配置"),
	translate("配置用于对外发布域名的 VPS。保存后，在「劫持域名」页勾选「通过 VPS」即可一键部署。"))
m.pageaction = false

s = m:section(SimpleSection)
s:append(Template("lanhijack/vps"))

return m

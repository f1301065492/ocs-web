module("luci.controller.ocsweb", package.seeall)

function index()
  entry({"admin", "services", "ocsweb"}, alias("admin", "services", "ocsweb", "config"), _("OCS Web"), 31).dependent = true
  entry({"admin", "services", "ocsweb", "config"}, cbi("ocsweb"))
end

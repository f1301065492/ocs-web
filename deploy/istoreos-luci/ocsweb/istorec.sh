#!/bin/sh
# OCS Web 容器管理（iStoreOS LuCI 应用后端）

ID=ocsweb
CONTAINER=ocs-web
PROJECT=ocs-web
COMPOSE_FILE=docker-compose.yml

ACTION=${1}

die() { echo "$*" >&2; exit 1; }

deploy_dir() {
	uci get ${ID}.@main[0].config_path 2>/dev/null || echo /mnt/vio3-1/ocs-web
}

compose() {
	local dir
	dir=$(deploy_dir)
	[ -d "$dir" ] || die "部署目录不存在: $dir"
	cd "$dir" || die "无法进入 $dir"
	docker compose -p "$PROJECT" -f "$COMPOSE_FILE" "$@"
}

case "$ACTION" in
	install|upgrade)
		if [ "$(uci get ${ID}.@main[0].source_build 2>/dev/null)" = "0" ]; then
			compose pull || die "拉取镜像失败"
		else
			compose build || die "源码构建失败"
		fi
		compose up -d --pull never
		;;
	rebuild)
		compose down || true
		compose up -d --pull never
		;;
	import)
		tar=$(uci get ${ID}.@main[0].import_path 2>/dev/null)
		[ -n "$tar" ] || die "未填写本地镜像 tar 路径"
		[ -f "$tar" ] || die "文件不存在: $tar"
		case "$tar" in
			*.gz|*.tgz) gunzip -c "$tar" | docker load || die "镜像导入失败" ;;
			*) docker load -i "$tar" || die "镜像导入失败" ;;
		esac
		compose down || true
		compose up -d --pull never
		;;
	start|stop|restart)
		compose "$ACTION"
		;;
	rm)
		compose down
		;;
	status)
		docker ps --all -f "name=^/${CONTAINER}$" --format '{{.State}}'
		;;
	port)
		uci get ${ID}.@main[0].port 2>/dev/null || echo 8080
		;;
	*)
		echo "usage: $0 {install|upgrade|rebuild|import|start|stop|restart|rm|status|port}"
		exit 1
		;;
esac

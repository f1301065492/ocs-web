import { Modal } from '@arco-design/web-vue';
import { bootstrap } from './remote';

/** 是否开发模式（由服务端 bootstrap 下发） */
export function isDevMode(): boolean {
	return Boolean(bootstrap.isDevMode);
}

/**
 * Web 版没有“重启软件”动作：配置由服务端统一管理，浏览器刷新即可生效。
 * Docker 升级请拉取新镜像并保留 /data 卷。
 */
export function restartAppGuarded(reason?: string): void {
	Modal.info({
		title: '提示',
		content: (reason ? reason + '\n' : '') + '配置已应用，刷新页面即可生效。如需更新程序，请拉取新镜像后重启容器。',
		okText: '刷新页面',
		onOk: () => location.reload()
	});
}

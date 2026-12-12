import { store } from '../store';
import { remote, bootstrap } from '../utils/remote';
import { csrfToken } from '../utils/csrf';
import { root } from '../fs/folder';

/** 异步保存整份 store（浏览器树由 tree.* 单独保存，服务端会忽略整份 store 里的树） */
export async function saveStoreToLocal(_store: typeof store): Promise<void> {
	try {
		await remote.store.call('save', JSON.parse(JSON.stringify(_store)));
	} catch (e) {
		console.error(e);
	}
}

/** 页面关闭时兜底保存（sendBeacon 不受页面卸载影响） */
export function saveStoreToLocalSync(_store: typeof store): void {
	try {
		const payload = JSON.stringify({ store: _store });
		if (navigator.sendBeacon) {
			const token = csrfToken();
			const url = token ? `/api/store?csrf=${encodeURIComponent(token)}` : '/api/store';
			navigator.sendBeacon(url, new Blob([payload], { type: 'text/plain' }));
		} else {
			remote.store.call('save', JSON.parse(JSON.stringify(_store)));
		}
	} catch (e) {
		console.error(e);
	}
}

/** 把响应式文件树立即落盘到服务端 */
export async function persistBrowserTree(): Promise<void> {
	const snapshot = JSON.parse(JSON.stringify(root()));
	store.render.browser.root = snapshot;
	try {
		const rev = Number(bootstrap?.store?.treeRev || 0);
		await remote.tree.call('save', snapshot, rev);
	} catch (e) {
		console.error('保存浏览器树失败', e);
	}
}

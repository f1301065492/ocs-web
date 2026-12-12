import { reactive } from 'vue';

export const viewerState = reactive({
	visible: false,
	uid: ''
});

export function openBrowserViewer(uid: string): void {
	if (!uid) return;
	viewerState.uid = uid;
	viewerState.visible = true;
}

export function closeBrowserViewer(): void {
	viewerState.visible = false;
}

/** 在新标签页打开网页文件管理器 */
export function openFileManager(path?: string): void {
	const query = path ? `?path=${encodeURIComponent(path)}` : '';
	window.open(`/#/files${query}`, '_blank', 'noopener,noreferrer');
}

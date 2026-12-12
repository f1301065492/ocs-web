import { reactive, h } from 'vue';
import { remote, rpc } from './remote';
import { store } from '../store';
import { Button } from '@arco-design/web-vue';
import type { ScreencastPageInfo, ScreencastPagesChangedPayload } from '@ocs-desktop/common/web';
import type { Browser } from '../fs/browser';
import { notifyRealtime } from '../ext/dsh/notify'; // [ocs-ext] 主动通知实时上报

/** 浏览器关闭后保留的最后一帧预览图（uid -> URL），由界面层决定是否展示 */
export const closedPreviews: Map<string, string> = reactive(new Map());

export type ProcessStatus = 'closed' | 'closing' | 'launching' | 'launched';

const FRAMERATE_TO_NTH_FRAME: Record<string, number> = { high: 2, medium: 4, low: 10 };
const QUALITY_PARAMS: Record<string, { maxWidth: number; maxHeight: number; quality: number }> = {
	ultra: { maxWidth: 2560, maxHeight: 1440, quality: 85 },
	high: { maxWidth: 1280, maxHeight: 720, quality: 70 },
	medium: { maxWidth: 640, maxHeight: 360, quality: 50 },
	low: { maxWidth: 480, maxHeight: 270, quality: 30 }
};

let wired = false;

function wireGlobalEvents(): void {
	if (wired) return;
	wired = true;

	rpc.on('status', (data, uid) => {
		const process = uid ? Process.from(uid) : undefined;
		if (process && data?.status) process.status = data.status;
	});
	rpc.on('pages-changed', (payload: ScreencastPagesChangedPayload, uid) => {
		const process = uid ? Process.from(uid) : undefined;
		if (!process) return;
		process.pages = payload?.pages || [];
		process.screencastPageUrl = payload?.current || '';
	});
	rpc.on('memory-usage', (payload: { mb: number; cpuPercent: number }, uid) => {
		const process = uid ? Process.from(uid) : undefined;
		if (!process || !payload) return;
		process.memoryUsageMB = payload.mb || 0;
		process.cpuPercent = payload.cpuPercent || 0;
	});
	rpc.on('log', (data: { line: string }, uid) => {
		const process = uid ? Process.from(uid) : undefined;
		if (process && data?.line) process.appendLog(data.line);
	});
	rpc.on('browser-closed', (_data, uid) => {
		if (!uid) return;
		const process = Process.from(uid);
		if (process) {
			process.status = 'closed';
			const lastFrame = process.takeFrame();
			if (lastFrame) {
				closedPreviews.set(uid, lastFrame);
			} else if (store.render.setting.browser.screenshotPreview) {
				closedPreviews.set(uid, `/api/previews/${uid}.jpg?t=${Date.now()}`);
			}
			process.pages = [];
			process.screencastPageUrl = '';
			Process.remove(uid);
		}
	});
	rpc.on('userscript-install-result', (results, uid) => {
		const process = uid ? Process.from(uid) : undefined;
		process?.emit('userscript-install-result', results);
	});
	rpc.on('file-downloaded', (file: { filename: string; path: string }, uid) => {
		const process = uid ? Process.from(uid) : undefined;
		if (!process || !file?.path) return;
		process.emit('file-downloaded', file);
		const url = `/api/files/download?path=${encodeURIComponent(file.path)}`;
		process.emit('notification', {
			title: '文件下载完成',
			content: `文件 ${file.filename} 已保存到下载目录`,
			btn: h(
				Button,
				{
					type: 'primary',
					size: 'small',
					onClick: () => window.open(url, '_blank')
				},
				'下载文件'
			)
		});
	});
	rpc.on('dialog-request', (payload, uid) => {
		const process = uid ? Process.from(uid) : undefined;
		process?.emit('dialog-request', payload);
	});
	rpc.on('filechooser-request', (payload, uid) => {
		const process = uid ? Process.from(uid) : undefined;
		process?.emit('filechooser-request', payload);
	});
	rpc.on('show-browser-in-app', (_data, uid) => {
		if (uid) {
			store.render.browser.currentBrowserUid = uid;
			import('./viewer').then(({ openBrowserViewer }) => openBrowserViewer(uid)).catch(() => {});
		}
	});
}

/**
 * 浏览器运行实例（服务端进程的客户端镜像）。
 * 帧、页面、日志、资源占用全部通过 WebSocket 事件更新。
 */
export class Process {
	uid: string;
	browser: Browser;
	status: ProcessStatus = 'closed';
	logs: string[] = [];
	frameUrl = '';
	pages: ScreencastPageInfo[] = [];
	screencastPageUrl = '';
	memoryUsageMB = 0;
	cpuPercent = 0;
	launchOptions: any;
	private _blobUrl = '';
	private _frameOff?: () => void;
	private _listeners = new Map<string, Set<(...args: any[]) => void>>();

	static readonly MAX_LOGS = 500;

	static from(uid: string): Process | undefined {
		return processes.find((p) => p.uid === uid);
	}

	static remove(uid: string): void {
		const index = processes.findIndex((p) => p.uid === uid);
		if (index !== -1) processes.splice(index, 1);
	}

	static isRunning(uid: string): boolean {
		return processes.some((p) => p.uid === uid);
	}

	static fromRunning(uid: string): Process | undefined {
		return Process.isRunning(uid) ? Process.from(uid) : undefined;
	}

	constructor(browser: Browser, launchOptions?: any) {
		this.browser = browser;
		this.uid = browser.uid;
		this.launchOptions = launchOptions;
	}

	on(event: string, listener: (...args: any[]) => void): this {
		if (!this._listeners.has(event)) this._listeners.set(event, new Set());
		this._listeners.get(event)!.add(listener);
		return this;
	}

	once(event: string, listener: (...args: any[]) => void): this {
		const wrapper = (...args: any[]) => {
			this.off(event, wrapper);
			listener(...args);
		};
		return this.on(event, wrapper);
	}

	off(event: string, listener: (...args: any[]) => void): this {
		this._listeners.get(event)?.delete(listener);
		return this;
	}

	emit(event: string, ...args: any[]): boolean {
		const set = this._listeners.get(event);
		if (!set) return false;
		for (const listener of Array.from(set)) {
			try {
				listener(...args);
			} catch (e) {
				console.error(e);
			}
		}
		return true;
	}

	appendLog(line: string): void {
		// [ocs-ext] 与轮询链路保持同样的标签格式，服务端据此去重/投递
		const label = `${this.browser.name || '(未命名)'} [${String(this.uid).slice(0, 8)}]`;
		this.logs.push(line);
		notifyRealtime(label, line);
		if (this.logs.length > Process.MAX_LOGS) this.logs.splice(0, this.logs.length - Process.MAX_LOGS);
	}

	/** 注册该浏览器的帧监听（由 launch 调用） */
	init(): void {
		wireGlobalEvents();
		if (this._frameOff) return;
		this._frameOff = rpc.onFrame(this.uid, (frame) => {
			this.setFrameUrl(frame.url);
		});
		rpc.call('runtime', 'status', [this.uid]).then((status) => {
			if (status) this.status = status;
		});
	}

	/** 启动浏览器（服务端执行环境准备、worker 启动与自动化） */
	async launch(): Promise<void> {
		this.init();
		this.status = 'launching';
		try {
			await rpc.call('runtime', 'launch', [this.uid], { timeout: 660_000 });
			this.status = 'launched';
		} catch (e) {
			this.status = 'closed';
			throw e;
		}
	}

	async close(): Promise<void> {
		this.status = 'closing';
		try {
			await rpc.call('runtime', 'close', [this.uid], { timeout: 60_000 });
		} finally {
			this.status = 'closed';
		}
	}

	bringToFront(): void {
		if (this.screencastPageUrl) remote.runtime.call('activateTab', this.uid, this.screencastPageUrl);
	}

	/** 订阅/取消订阅此浏览器的实时推流 */
	setScreencastActive(
		active: boolean,
		opts?: { everyNthFrame?: number; maxWidth?: number; maxHeight?: number; quality?: number; kind?: 'card' | 'viewer' }
	): void {
		if (active) {
			const framerate = store.render.setting.browser.screenshotFramerate || 'medium';
			const quality = store.render.setting.browser.screenshotQuality || 'medium';
			const params = {
				everyNthFrame: opts?.everyNthFrame ?? FRAMERATE_TO_NTH_FRAME[framerate] ?? 4,
				...QUALITY_PARAMS[quality || 'medium'],
				...opts
			};
			rpc.subscribe(this.uid, params, 'card');
		} else {
			rpc.unsubscribe(this.uid, 'card');
		}
	}

	switchScreencastPage(url: string): void {
		remote.runtime.call('switchPage', this.uid, url);
	}

	setFrameUrl(url: string): void {
		if (this._blobUrl && this._blobUrl !== url) {
			try {
				URL.revokeObjectURL(this._blobUrl);
			} catch {}
		}
		this._blobUrl = url;
		this.frameUrl = url;
	}

	/** 交出当前帧 URL 的所有权（关闭后作为预览图保留，不再 revoke） */
	takeFrame(): string {
		const url = this.frameUrl;
		this._blobUrl = '';
		this.frameUrl = '';
		return url;
	}

	clearFrame(): void {
		if (this._blobUrl) {
			try {
				URL.revokeObjectURL(this._blobUrl);
			} catch {}
		}
		this._blobUrl = '';
		this.frameUrl = '';
	}

	toString(): string {
		return '[Process]';
	}
}

export const processes: Process[] = reactive([]);
if (typeof window !== 'undefined') {
	(window as any).__OCS_PROCESSES__ = processes;
	(window as any).__OCS_DEBUG__ = { Process, processes };
}

/** 从磁盘恢复“关闭后的预览图” */
export async function restoreClosedPreviews(browsers: { uid: string }[]): Promise<void> {
	for (const browser of browsers || []) {
		if (Process.isRunning(browser.uid) || closedPreviews.has(browser.uid)) continue;
		if (!store.render.setting.browser.screenshotPreview) continue;
		try {
			const response = await fetch(`/api/previews/${browser.uid}.jpg`, { credentials: 'same-origin' });
			if (response.ok) closedPreviews.set(browser.uid, `/api/previews/${browser.uid}.jpg?t=${Date.now()}`);
		} catch {}
	}
}

export function clearClosedPreview(uid: string): void {
	const url = closedPreviews.get(uid);
	if (url) {
		try {
			URL.revokeObjectURL(url);
		} catch {}
		closedPreviews.delete(uid);
	}
}

/** 服务端关闭浏览器时已落盘最后一帧，这里保留空实现兼容调用方 */
export async function persistPreviewFrame(_uid: string, _base64: string): Promise<void> {}

export async function deletePersistedPreviewFrame(_uid: string): Promise<void> {}

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fork, ChildProcess } from 'child_process';
import { env } from '../env';
import { paths } from '../store/paths';
import { serverStore } from '../store';
import { envService } from './EnvService';
import { BrowserNode, collectBrowsers, findBrowser, serializeBrowser } from '../domain/tree';
import { createLogger } from '../util/logger';
import { isRemoteChrome, closeRemoteChrome } from '../util/chrome-service';

const logger = createLogger('runtime');

export type ProcessStatus = 'closed' | 'closing' | 'launching' | 'launched';

export interface RuntimeEvent {
	event: string;
	uid?: string;
	data?: any;
}

interface PendingCall {
	resolve: (value: any) => void;
	reject: (error: any) => void;
	timer: NodeJS.Timeout;
}

export class ProcessRecord {
	uid: string;
	browser: BrowserNode;
	child?: ChildProcess;
	status: ProcessStatus = 'closed';
	logs: string[] = [];
	lastFrameBase64 = '';
	lastFrameMeta: any = null;
	pages: { url: string; title: string; icon: string }[] = [];
	screencastPageUrl = '';
	memoryUsageMB = 0;
	cpuPercent = 0;
	startedAt = 0;
	launchOptions: any;
	closedPromise: Promise<void>;
	private resolveClosed!: () => void;
	launchedPromise: Promise<void>;
	private resolveLaunched!: () => void;
	private rejectLaunched!: (error: any) => void;

	static readonly MAX_LOGS = 500;

	constructor(uid: string, browser: BrowserNode, launchOptions: any) {
		this.uid = uid;
		this.browser = browser;
		this.launchOptions = launchOptions;
		this.closedPromise = new Promise((resolve) => (this.resolveClosed = resolve));
		this.launchedPromise = new Promise((resolve, reject) => {
			this.resolveLaunched = resolve;
			this.rejectLaunched = reject;
		});
	}

	appendLog(line: string) {
		const text = line.endsWith('\n') ? line : line + '\n';
		this.logs.push(text);
		if (this.logs.length > ProcessRecord.MAX_LOGS) {
			this.logs.splice(0, this.logs.length - ProcessRecord.MAX_LOGS);
		}
	}

	markLaunched() {
		this.status = 'launched';
		this.resolveLaunched();
	}

	markClosed() {
		this.status = 'closed';
		this.resolveClosed();
		this.rejectLaunched(new Error('浏览器已关闭'));
	}

	markLaunchFailed(error: any) {
		this.status = 'closed';
		this.resolveClosed();
		this.rejectLaunched(error);
	}
}

function resolveWorkerEntry(): { entry: string; execArgv: string[] } {
	const js = path.join(__dirname, '../worker/entry.js');
	if (fs.existsSync(js)) return { entry: js, execArgv: [] };
	const ts = path.join(__dirname, '../worker/entry.ts');
	return { entry: ts, execArgv: ['--import', 'tsx'] };
}

export class ProcessManager {
	private records = new Map<string, ProcessRecord>();
	private listeners = new Set<(event: RuntimeEvent) => void>();
	private launching = new Set<string>();
	private pending = new Map<string, PendingCall>();
	private activeLaunches = 0;
	private launchQueue: Array<() => void> = [];
	internalToken = crypto.randomUUID();

	onEvent(listener: (event: RuntimeEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	emit(event: string, uid?: string, data?: any): void {
		const payload: RuntimeEvent = { event, uid, data };
		for (const listener of this.listeners) {
			try {
				listener(payload);
			} catch (e) {
				logger.warn('运行时事件监听失败', e);
			}
		}
	}

	getRecord(uid: string): ProcessRecord | undefined {
		return this.records.get(uid);
	}

	getStatus(uid: string): ProcessStatus {
		return this.records.get(uid)?.status || 'closed';
	}

	listRunning() {
		return Array.from(this.records.values()).map((record) => ({
			uid: record.uid,
			status: record.status,
			pages: record.pages,
			screencastPageUrl: record.screencastPageUrl,
			memoryUsageMB: record.memoryUsageMB,
			cpuPercent: record.cpuPercent,
			logs: record.logs
		}));
	}

	serialize(uid: string) {
		const browser = findBrowser(serverStore.render.browser.root, uid);
		if (!browser) return null;
		return serializeBrowser(browser, this.getStatus(uid));
	}

	private acquireLaunchSlot(): Promise<void> {
		if (this.activeLaunches < env.maxLaunchConcurrent) {
			this.activeLaunches += 1;
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			this.launchQueue.push(() => {
				this.activeLaunches += 1;
				resolve();
			});
		});
	}

	private releaseLaunchSlot(): void {
		this.activeLaunches = Math.max(0, this.activeLaunches - 1);
		const next = this.launchQueue.shift();
		if (next) next();
	}

	async launch(uid: string, options?: { skipAutomation?: boolean; taskId?: string }): Promise<void> {
		if (this.records.has(uid) || this.launching.has(uid)) {
			const err = new Error(`浏览器 ${uid} 已在运行或正在启动中`);
			(err as any).code = 'ALREADY_RUNNING';
			throw err;
		}
		this.launching.add(uid);
		await this.acquireLaunchSlot();
		try {
			const browser = findBrowser(serverStore.render.browser.root, uid);
			if (!browser) {
				const err = new Error(`浏览器不存在: ${uid}`);
				(err as any).code = 'BROWSER_NOT_FOUND';
				throw err;
			}
			if (this.records.size >= env.maxBrowsers) {
				const err = new Error(`已达到最大同时运行浏览器数量（${env.maxBrowsers}）`);
				(err as any).code = 'TOO_MANY_BROWSERS';
				throw err;
			}

			this.emit('status', uid, { status: 'launching' });
			this.emit('task-progress', uid, { taskId: options?.taskId, phase: 'precheck', message: '正在准备浏览器环境' });

			await envService.ensureReady((message) => {
				this.emit('env-progress', uid, { message });
				this.emit('task-progress', uid, { taskId: options?.taskId, phase: 'precheck', message });
			});

			const executablePath = envService.getBrowserPath();
			if (!executablePath) {
				const err = new Error('浏览器路径未配置，请在软件设置中修改');
				(err as any).code = 'EXECUTABLE_PATH_NOT_SET';
				throw err;
			}
			if (!isRemoteChrome() && !fs.existsSync(executablePath)) {
				const err = new Error('浏览器路径不存在，请在软件设置中修改');
				(err as any).code = 'EXECUTABLE_PATH_NOT_FOUND';
				throw err;
			}

			const launchOptions = {
				executablePath,
				headless: process.env.OCS_HEADLESS === '1',
				args: [] as string[]
			};

			const userscripts = this.buildUserScripts(browser);
			const record = new ProcessRecord(uid, browser, launchOptions);
			record.status = 'launching';
			record.startedAt = Date.now();
			this.records.set(uid, record);
			this.writeRuntimeFile();

			this.spawn(record, userscripts, options?.taskId, options?.skipAutomation === true);

			const timeout = new Promise<never>((_, reject) =>
				setTimeout(() => reject(Object.assign(new Error('浏览器启动超时'), { code: 'LAUNCH_TIMEOUT' })), 600_000)
			);
			await Promise.race([record.launchedPromise, timeout]);
			this.emit('status', uid, { status: 'launched' });
			this.emit('task-progress', uid, { taskId: options?.taskId, phase: 'launched', message: '浏览器已启动' });
		} catch (e) {
			const record = this.records.get(uid);
			if (record && record.status !== 'launched') {
				this.records.delete(uid);
				this.emit('browser-closed', uid, { error: (e as any)?.message });
			}
			throw e;
		} finally {
			this.launching.delete(uid);
			this.releaseLaunchSlot();
		}
	}

	private buildWorkerStore(): any {
		const client = serverStore.getClientStore();
		return {
			...client,
			paths: { ...client.paths },
			server: { port: env.innerPort, authToken: this.internalToken },
			render: JSON.parse(JSON.stringify(serverStore.render))
		};
	}

	private buildUserScripts(browser: BrowserNode): { userscripts: string[]; enabledScriptCount: number } {
		const scripts = (serverStore.render.scripts || []).filter((s: any) => s && s.enable);
		const userscripts: string[] = [];
		for (const script of scripts) {
			const url = script.info?.code_url || script.url;
			if (!url) continue;
			if (script.isLocalScript) {
				userscripts.push(
					`http://${env.browserServerHost}:${env.innerPort}/api/local-userscript?path=${encodeURIComponent(url)}`
				);
			} else {
				userscripts.push(url);
			}
		}
		return { userscripts, enabledScriptCount: scripts.length };
	}

	private buildConfig() {
		const setting = serverStore.render.setting || {};
		const browser = setting.browser || {};
		const dev = setting.dev || {};
		return {
			language: browser.language || 'zh-CN',
			enable_dialog: browser.enableDialog,
			screenshot_preview: browser.screenshotPreview,
			browser_enhancement: browser.browserEnhancement,
			clear_login_on_launch: browser.clearLoginOnLaunch,
			page_notify: browser.pageNotify !== false,
			script_assistance: dev.scriptAssistance !== false,
			download_optimization: dev.downloadOptimization !== false
		};
	}

	private spawn(
		record: ProcessRecord,
		userscripts: { userscripts: string[]; enabledScriptCount: number },
		taskId?: string,
		skipAutomation = false
	) {
		const { entry, execArgv } = resolveWorkerEntry();
		// 多开时按序号错开窗口，否则所有窗口完全叠在 (0,0)，VNC 桌面里无法区分
		const slot = Math.max(0, this.records.size - 1) % 6;
		const windowPosition = `${slot * 40},${slot * 40}`;
		const child = fork(entry, [], {
			stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
			execArgv,
			env: {
				...process.env,
				// 远程 Chrome 模式下 worker 只需要拼远程显示参数，不再依赖本容器的 DISPLAY
				...(isRemoteChrome() ? {} : { DISPLAY: process.env.DISPLAY || ':99' }),
				HOME: env.dataDir,
				XDG_CONFIG_HOME: path.join(env.dataDir, '.config'),
				XDG_CACHE_HOME: path.join(env.dataDir, '.cache'),
				LANG: process.env.LANG || 'C.UTF-8',
				LC_ALL: process.env.LC_ALL || 'C.UTF-8',
				OCS_NO_OPEN_URL: '1',
				OCS_WINDOW_SIZE: env.windowSize,
				OCS_WINDOW_POSITION: windowPosition,
				OCS_INNER_PORT: String(env.innerPort),
				OCS_DATA_DIR: env.dataDir
			}
		});
		record.child = child;

		child.stdout?.on('data', (data) => {
			const text = data.toString();
			for (const line of text.split(/\r?\n/)) {
				if (!line) continue;
				record.appendLog(line + '\n');
				this.emit('log', record.uid, { line: line + '\n' });
			}
		});
		child.stderr?.on('data', (data) => {
			const text = data.toString();
			for (const line of text.split(/\r?\n/)) {
				if (!line) continue;
				const output = `[错误] ${line}\n`;
				record.appendLog(output);
				this.emit('log', record.uid, { line: output });
			}
		});
		child.on('message', (message: any) => this.handleWorkerMessage(record, message));
		child.on('exit', (code) => this.handleWorkerExit(record, code));
		child.on('error', (error) => {
			record.appendLog(`[worker 错误] ${error.message}\n`);
			this.emit('log', record.uid, { line: `[worker 错误] ${error.message}\n` });
		});

		const browser = record.browser;
		const initOptions = {
			store: this.buildWorkerStore(),
			uid: record.uid,
			cachePath: browser.cachePath,
			// skipAutomation（onlyLaunch）：不把自动化程序下发给 worker，
			// 避免调用方临时改写 browser.automationScripts 造成共享状态竞争
			automationScripts: skipAutomation ? [] : JSON.parse(JSON.stringify(browser.automationScripts || [])),
			browserInfo: {
				name: browser.name,
				notes: browser.notes || '',
				tags: browser.tags || []
			},
			config: this.buildConfig(),
			langs: serverStore.render.langs || {}
		};
		const launchOptions = {
			...record.launchOptions,
			userDataDir: browser.cachePath,
			userscripts: userscripts.userscripts,
			enabledScriptCount: userscripts.enabledScriptCount
		};
		this.sendToWorker(record, 'init', [initOptions]);
		this.sendToWorker(record, 'launch', [launchOptions]);
		this.emit('task-progress', record.uid, { taskId, phase: 'launching', message: '正在启动浏览器' });
	}

	private sendToWorker(record: ProcessRecord, event: string, args: any[]): void {
		try {
			if (record.child?.connected) record.child.send({ event, args });
		} catch (e) {
			logger.warn('向 worker 发送消息失败', event, e);
		}
	}

	private handleWorkerMessage(record: ProcessRecord, message: any): void {
		if (!message || typeof message.event !== 'string') return;
		const { event, args = [] } = message;
		switch (event) {
			case 'launched': {
				record.markLaunched();
				this.emit('status', record.uid, { status: 'launched' });
				break;
			}
			case 'browser-closed': {
				this.finalizeClosed(record);
				break;
			}
			case 'screencast-frame': {
				const data = args[1];
				const metadata = args[2];
				record.lastFrameBase64 = data;
				record.lastFrameMeta = metadata || null;
				this.emit('screencast-frame', record.uid, { data, metadata: metadata || null });
				break;
			}
			case 'screencast-cleared': {
				this.emit('screencast-cleared', record.uid, {});
				break;
			}
			case 'pages-changed': {
				const payload = args[1] || {};
				record.pages = payload.pages || [];
				record.screencastPageUrl = payload.current || '';
				this.emit('pages-changed', record.uid, payload);
				break;
			}
			case 'memory-usage': {
				const payload = args[1] || {};
				record.memoryUsageMB = payload.mb || 0;
				record.cpuPercent = payload.cpuPercent || 0;
				this.emit('memory-usage', record.uid, payload);
				break;
			}
			case 'file-downloaded': {
				this.emit('file-downloaded', record.uid, args[1] || {});
				break;
			}
			case 'userscript-install-result': {
				this.emit('userscript-install-result', record.uid, args[0] || []);
				break;
			}
			case 'dialog-request': {
				this.emit('dialog-request', record.uid, args[1] || {});
				break;
			}
			case 'filechooser-request': {
				this.emit('filechooser-request', record.uid, args[1] || {});
				break;
			}
			case 'screenshot-result': {
				this.resolvePending(args[0]);
				break;
			}
			case 'pages-result': {
				this.resolvePending(args[0]);
				break;
			}
			case 'init': {
				break;
			}
			default:
				break;
		}
	}

	private handleWorkerExit(record: ProcessRecord, code: number | null): void {
		if (record.status !== 'closed') {
			record.appendLog(`[worker 退出] code=${code}\n`);
			this.finalizeClosed(record, `浏览器进程退出（code=${code}）`);
		}
	}

	private finalizeClosed(record: ProcessRecord, reason?: string): void {
		if (record.status === 'closed' && !this.records.has(record.uid)) return;
		record.status = 'closed';
		if (record.lastFrameBase64) {
			try {
				fs.mkdirSync(paths.previews, { recursive: true });
				fs.writeFileSync(path.join(paths.previews, `${record.uid}.jpg`), record.lastFrameBase64, 'base64');
			} catch (e) {
				logger.warn('保存最后一帧失败', e);
			}
		}
		try {
			record.child?.kill();
		} catch {}
		if (isRemoteChrome()) {
			// worker 被杀时可能来不及通知 Chrome 服务；这里兜底回收对应 Chrome 进程
			void closeRemoteChrome(record.uid).catch(() => {});
		}
		record.markClosed();
		this.records.delete(record.uid);
		this.writeRuntimeFile();
		this.emit('browser-closed', record.uid, { reason: reason || '' });
		this.emit('status', record.uid, { status: 'closed' });
	}

	async close(uid: string): Promise<void> {
		const record = this.records.get(uid);
		if (!record) {
			const err = new Error(`浏览器 ${uid} 当前未在运行`);
			(err as any).code = 'NOT_RUNNING';
			throw err;
		}
		record.status = 'closing';
		this.emit('status', uid, { status: 'closing' });
		this.sendToWorker(record, 'close', []);
		const timeout = new Promise<void>((resolve) => setTimeout(resolve, 15_000));
		await Promise.race([record.closedPromise, timeout]);
		if (this.records.has(uid)) {
			try {
				record.child?.kill('SIGKILL');
			} catch {}
			this.finalizeClosed(record, '关闭超时，已强制结束');
		}
	}

	async relaunch(uid: string): Promise<void> {
		if (this.records.has(uid)) await this.close(uid);
		await this.launch(uid);
	}

	async remove(uid: string): Promise<void> {
		if (this.records.has(uid)) await this.close(uid);
		const browser = findBrowser(serverStore.render.browser.root, uid);
		if (browser?.cachePath && browser.cachePath.startsWith(paths.profiles)) {
			try {
				fs.rmSync(browser.cachePath, { recursive: true, force: true });
			} catch (e) {
				logger.warn('删除浏览器缓存失败', e);
			}
		}
		try {
			fs.rmSync(path.join(paths.previews, `${uid}.jpg`), { force: true });
		} catch {}
	}

	/** 启动但不执行自动化脚本（原 onlyLaunch 的 Web 等价实现） */
	async onlyLaunch(uid: string): Promise<void> {
		const browser = findBrowser(serverStore.render.browser.root, uid);
		if (!browser) throw new Error(`浏览器不存在: ${uid}`);
		// 不再临时清空 browser.automationScripts：那会改写共享的 store 节点，
		// 并发的启动请求可能读到被清空的列表而漏跑自动化程序。
		await this.launch(uid, { skipAutomation: true });
	}

	setScreencast(uid: string, active: boolean, params?: any): void {
		const record = this.records.get(uid);
		if (!record || record.status !== 'launched') return;
		if (active) this.sendToWorker(record, 'startScreencast', [params || {}]);
		else this.sendToWorker(record, 'pauseScreencast', []);
	}

	switchScreencastPage(uid: string, url: string): void {
		const record = this.records.get(uid);
		if (record) this.sendToWorker(record, 'switchScreencastPage', [url]);
	}

	screencastConsumed(uid: string, count: number): void {
		const record = this.records.get(uid);
		if (record) this.sendToWorker(record, 'screencastConsumed', [count]);
	}

	input(uid: string, kind: string, payload: any): void {
		const record = this.records.get(uid);
		if (!record) return;
		const map: Record<string, string> = {
			mouse: 'inputMouse',
			key: 'inputKey',
			text: 'inputText',
			ime: 'ime'
		};
		const event = map[kind];
		if (event) this.sendToWorker(record, event, [payload]);
	}

	navigate(uid: string, payload: any): void {
		const record = this.records.get(uid);
		if (record) this.sendToWorker(record, 'navigate', [payload]);
	}

	goBack(uid: string, payload: any = {}): void {
		const record = this.records.get(uid);
		if (record) this.sendToWorker(record, 'goBack', [payload]);
	}

	goForward(uid: string, payload: any = {}): void {
		const record = this.records.get(uid);
		if (record) this.sendToWorker(record, 'goForward', [payload]);
	}

	reload(uid: string, payload: any = {}): void {
		const record = this.records.get(uid);
		if (record) this.sendToWorker(record, 'reloadPage', [payload]);
	}

	newTab(uid: string, payload: any = {}): void {
		const record = this.records.get(uid);
		if (record) this.sendToWorker(record, 'newTab', [payload]);
	}

	closeTab(uid: string, pageUrl: string): void {
		const record = this.records.get(uid);
		if (record) this.sendToWorker(record, 'closeTab', [{ pageUrl }]);
	}

	activateTab(uid: string, pageUrl: string): void {
		const record = this.records.get(uid);
		if (record) this.sendToWorker(record, 'activateTab', [{ pageUrl }]);
	}

	dialogResponse(uid: string, payload: any): void {
		const record = this.records.get(uid);
		if (record) this.sendToWorker(record, 'dialogResponse', [payload]);
	}

	fileChooserResponse(uid: string, payload: any): void {
		const record = this.records.get(uid);
		if (record) this.sendToWorker(record, 'fileChooserResponse', [payload]);
	}

	async screenshot(uid: string, options: any): Promise<any> {
		const record = this.records.get(uid);
		if (!record) {
			const err = new Error(`浏览器 ${uid} 当前未在运行，无法截图`);
			(err as any).code = 'NOT_RUNNING';
			throw err;
		}
		return this.invoke(record, 'screenshotPage', 'screenshot-result', options, 15_000);
	}

	async pages(uid: string): Promise<any> {
		const record = this.records.get(uid);
		if (!record) {
			const err = new Error(`浏览器 ${uid} 当前未在运行`);
			(err as any).code = 'NOT_RUNNING';
			throw err;
		}
		return this.invoke(record, 'listPages', 'pages-result', {}, 15_000);
	}

	private invoke(record: ProcessRecord, method: string, resultEvent: string, payload: any, timeoutMs: number): Promise<any> {
		return new Promise((resolve, reject) => {
			const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
			const timer = setTimeout(() => {
				this.pending.delete(requestId);
				reject(Object.assign(new Error('worker 响应超时'), { code: 'WORKER_TIMEOUT' }));
			}, timeoutMs);
			this.pending.set(requestId, { resolve, reject, timer });
			this.sendToWorker(record, method, [{ requestId, ...payload }]);
		});
	}

	private resolvePending(result: any): void {
		if (!result?.requestId) return;
		const pending = this.pending.get(result.requestId);
		if (!pending) return;
		this.pending.delete(result.requestId);
		clearTimeout(pending.timer);
		if (result.error) pending.reject(Object.assign(new Error(result.error.message), { code: result.error.code }));
		else pending.resolve(result.data);
	}

	getLogs(uid: string): string {
		return this.records.get(uid)?.logs.join('') || '';
	}

	private writeRuntimeFile(): void {
		try {
			fs.mkdirSync(paths.run, { recursive: true });
			const data = Array.from(this.records.values()).map((r) => ({
				uid: r.uid,
				pid: r.child?.pid,
				startedAt: r.startedAt
			}));
			fs.writeFileSync(paths.runtimeFile, JSON.stringify(data, null, 2));
		} catch (e) {
			logger.warn('写入 runtime.json 失败', e);
		}
	}

	/** 启动时回收上次异常退出遗留的 worker/Chromium */
	cleanupOrphans(): void {
		try {
			if (!fs.existsSync(paths.runtimeFile)) return;
			const list = JSON.parse(fs.readFileSync(paths.runtimeFile, 'utf-8')) as { uid: string; pid?: number }[];
			for (const item of list) {
				if (isRemoteChrome() && item.uid) {
					void closeRemoteChrome(item.uid).catch(() => {});
				}
				if (item.pid) {
					try {
						process.kill(item.pid, 0);
						process.kill(item.pid, 'SIGKILL');
						logger.warn('已回收遗留 worker 进程', item.pid);
					} catch {}
				}
				const profile = path.join(paths.profiles, item.uid);
				for (const lock of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
					try {
						fs.rmSync(path.join(profile, lock), { force: true });
					} catch {}
				}
			}
			fs.rmSync(paths.runtimeFile, { force: true });
		} catch (e) {
			logger.warn('回收孤儿进程失败', e);
		}
	}

	async closeAll(): Promise<void> {
		const uids = Array.from(this.records.keys());
		await Promise.allSettled(uids.map((uid) => this.close(uid)));
	}
}

export const processManager = new ProcessManager();

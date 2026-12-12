import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import axios from 'axios';
import AdmZip from 'adm-zip';
import XLSX from 'xlsx';
import type { WebSocket } from 'ws';
import { env } from '../env';
import { paths, FS_ALLOWED_ROOTS, FS_WRITABLE_ROOTS } from '../store/paths';
import { serverStore } from '../store';
import {
	decryptRenderString,
	encryptRenderString,
	encryptWithPassword,
	decryptWithPassword,
	isPasswordEncrypted,
	isCryptoReady
} from '../store/crypto';
import { encryptPortable, decryptPortable, isPortableData } from '../store/portable';
import { envService } from '../runtime/EnvService';
import { processManager } from '../runtime/ProcessManager';
import { getBrowserMajorVersion, getExtensionPaths } from '../util/browser';
import { canOCR, ocr, det } from '../util/ocr';
import { downloadFile } from '../util/download';
import { createLogger } from '../util/logger';
import { AutomationScripts } from '../automation';
import { findBrowser, collectBrowsers, serializeBrowser, addBrowser, newBrowserNode, removeBrowser, uniqueName } from '../domain/tree';
import { getRemoteApiStatus, restartRemoteApi, stopRemoteApi } from '../remote-api';
import { detectDsh, writeDshProfile, grantDshAccess, detectDshConnection } from '../ext/dsh/bridge';
import { imPatchStatus, patchImBridge } from '../ext/dsh/im';
import {
	dshNotifyStatus,
	startDshNotify,
	stopDshNotify,
	testDshNotify,
	pushRealtimeNotify
} from '../ext/dsh/notify';
import {
	getStatusAsync as getSshTunnelStatusAsync,
	updateConfig as updateSshTunnelConfig,
	generateKey as generateSshTunnelKey,
	scanHostKey as scanSshTunnelHostKey,
	confirmHostKey as confirmSshTunnelHostKey,
	restart as restartSshTunnel,
	onRemoteApiChanged as onSshTunnelRemoteApiChanged
} from '../ext/ssh-tunnel';
import {
	setApiKey,
	generateApiKey,
	clearApiKey,
	revealApiKey,
	rememberApiKey,
	updateRemoteApiConfig
} from '../remote-api/config';

const logger = createLogger('rpc');

export interface RpcContext {
	socket: WebSocket;
	session: { u: string };
	sendEvent: (event: string, uid?: string, data?: any) => void;
}

export type RpcHandler = (args: any[], ctx: RpcContext) => any;

function isInside(root: string, target: string): boolean {
	const r = path.resolve(root);
	const t = path.resolve(target);
	return t === r || t.startsWith(r + path.sep);
}

function assertAllowed(input: unknown, write = false): string {
	if (typeof input !== 'string' || !input) throw Object.assign(new Error('非法路径'), { code: 'EACCES' });
	const resolved = path.resolve(input);
	const allowed = (write ? FS_WRITABLE_ROOTS : FS_ALLOWED_ROOTS).some((root) => isInside(root, resolved));
	if (!allowed) throw Object.assign(new Error(`路径不在允许范围内: ${input}`), { code: 'EACCES' });
	try {
		const real = fs.existsSync(resolved) ? fs.realpathSync(resolved) : fs.realpathSync(path.dirname(resolved));
		const realAllowed = (write ? FS_WRITABLE_ROOTS : FS_ALLOWED_ROOTS).some((root) => isInside(root, real));
		if (!realAllowed) throw new Error('symlink escape');
	} catch (e) {
		if ((e as any)?.message === 'symlink escape') {
			throw Object.assign(new Error(`路径不在允许范围内: ${input}`), { code: 'EACCES' });
		}
	}
	return resolved;
}

function isPrivateHost(hostname: string): boolean {
	const host = hostname.toLowerCase();
	if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
	if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
	if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
	if (/^169\.254\./.test(host)) return true;
	if (host.endsWith('.local') || host.endsWith('.internal')) return true;
	return false;
}

function assertUrlSafe(input: string): URL {
	const url = new URL(input);
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw Object.assign(new Error('仅允许 http/https 请求'), { code: 'INVALID_URL' });
	}
	if (isPrivateHost(url.hostname)) {
		throw Object.assign(new Error('不允许访问内网地址'), { code: 'INVALID_URL' });
	}
	return url;
}

function folderSize(dir: string): number {
	let total = 0;
	try {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) total += folderSize(full);
			else if (entry.isFile()) {
				try {
					total += fs.statSync(full).size;
				} catch {}
			}
		}
	} catch {}
	return total;
}

function cgroupMemory(): { used: number; max: number } | undefined {
	try {
		const used = Number(fs.readFileSync('/sys/fs/cgroup/memory.current', 'utf-8').trim());
		const maxRaw = fs.readFileSync('/sys/fs/cgroup/memory.max', 'utf-8').trim();
		const max = maxRaw === 'max' ? 0 : Number(maxRaw);
		if (Number.isFinite(used)) return { used, max: Number.isFinite(max) ? max : 0 };
	} catch {}
	return undefined;
}

const handlers: Record<string, Record<string, RpcHandler>> = {
	fs: {
		existsSync: ([p]) => {
			try {
				const resolved = assertAllowed(p, false);
				return fs.existsSync(resolved);
			} catch {
				// 浏览器可执行文件等系统路径只做存在性探测，不开放读取
				try {
					return typeof p === 'string' && fs.existsSync(p);
				} catch {
					return false;
				}
			}
		},
		readFileSync: ([p, encoding]) => {
			const file = assertAllowed(p, false);
			const enc = typeof encoding === 'string' ? encoding : encoding?.encoding;
			if (enc === 'base64') return fs.readFileSync(file).toString('base64');
			return fs.readFileSync(file, enc || 'utf-8');
		},
		writeFileSync: ([p, data, encoding]) => {
			const file = assertAllowed(p, true);
			fs.mkdirSync(path.dirname(file), { recursive: true });
			const enc = typeof encoding === 'string' ? encoding : encoding?.encoding;
			if (enc === 'base64') fs.writeFileSync(file, Buffer.from(String(data), 'base64'));
			else fs.writeFileSync(file, data);
			return true;
		},
		readdirSync: ([p]) => {
			const dir = assertAllowed(p, false);
			return fs.readdirSync(dir);
		},
		mkdirSync: ([p, options]) => {
			const dir = assertAllowed(p, true);
			fs.mkdirSync(dir, { recursive: options?.recursive !== false });
			return true;
		},
		rmSync: ([p, options]) => {
			const target = assertAllowed(p, true);
			fs.rmSync(target, { recursive: true, force: true, ...(options || {}) });
			return true;
		},
		unlinkSync: ([p]) => {
			const target = assertAllowed(p, true);
			fs.unlinkSync(target);
			return true;
		},
		statSync: ([p]) => {
			const file = assertAllowed(p, false);
			const stat = fs.statSync(file);
			return {
				isDirectory: stat.isDirectory(),
				isFile: stat.isFile(),
				size: stat.size,
				mtimeMs: stat.mtimeMs,
				ctimeMs: stat.ctimeMs
			};
		},
		renameSync: ([from, to]) => {
			const src = assertAllowed(from, true);
			const dst = assertAllowed(to, true);
			fs.renameSync(src, dst);
			return true;
		}
	},
	path: {
		join: (args) => path.join(...args),
		resolve: (args) => path.resolve(...args),
		dirname: ([p]) => path.dirname(p),
		basename: ([p, ext]) => path.basename(p, ext),
		extname: ([p]) => path.extname(p),
		normalize: ([p]) => path.normalize(p),
		isAbsolute: ([p]) => path.isAbsolute(p),
		sep: () => path.sep
	},
	os: {
		platform: () => process.platform,
		release: () => os.release(),
		homedir: () => env.dataDir,
		tmpdir: () => paths.tmp,
		cpus: () => os.cpus(),
		totalmem: () => cgroupMemory()?.max || os.totalmem(),
		freemem: () => {
			const cg = cgroupMemory();
			if (cg && cg.max > 0) return Math.max(0, cg.max - cg.used);
			return os.freemem();
		}
	},
	app: {
		getPath: ([name]) => {
			if (name === 'userData') return env.dataDir;
			if (name === 'logs') return paths.logs;
			if (name === 'temp') return paths.tmp;
			return env.dataDir;
		},
		getAppPath: () => env.dataDir,
		getVersion: () => env.version
	},
	win: {
		setTitle: () => true,
		setAlwaysOnTop: () => true,
		isDestroyed: () => false
	},
	webContents: {
		copy: () => true,
		executeJavaScript: () => undefined,
		openDevTools: () => true
	},
	dialog: {
		showOpenDialog: () => ({ canceled: true, filePaths: [] }),
		showOpenDialogSync: () => [],
		showSaveDialog: () => ({ canceled: true, filePath: '' })
	},
	logger: {
		info: (args) => logger.info(...args),
		warn: (args) => logger.warn(...args),
		error: (args) => logger.error(...args),
		debug: (args) => logger.debug(...args),
		log: (args) => logger.log(...args)
	},
	store: {
		get: ([key]) => (key === 'store' ? serverStore.getClientStore() : serverStore.data?.[key]),
		save: ([json]) => {
			const data = typeof json === 'string' ? JSON.parse(json) : json;
			return serverStore.saveFromClient(data);
		},
		treeGet: () => serverStore.getTree(),
		treeSave: (args) => serverStore.saveTree(args[0], args[1]),
		replaceRender: ([render]) => {
			serverStore.replaceRender(render);
			return true;
		}
	},
	methods: {
		get: async ([url, config]) => {
			assertUrlSafe(String(url));
			const res = await axios.get(String(url), config || {});
			return res.data;
		},
		getWithStatus: async ([url, config]) => {
			assertUrlSafe(String(url));
			const res = await axios.get(String(url), { ...(config || {}), validateStatus: () => true });
			return { status: res.status, data: res.data };
		},
		download: async ([channel, url, dest], ctx) => {
			assertUrlSafe(String(url));
			const target = assertAllowed(dest, true);
			await downloadFile(String(url), target, {
				onProgress: (rate: number, totalLength: number, loadedLength: number) => {
					ctx.sendEvent('download-progress', undefined, { channel, rate, totalLength, chunkLength: loadedLength });
				}
			});
			return target;
		},
		unzip: async ([input, output]) => {
			const src = assertAllowed(input, false);
			const dst = assertAllowed(output, true);
			fs.mkdirSync(dst, { recursive: true });
			new AdmZip(src).extractAllTo(dst, true);
			return true;
		},
		getValidBrowsers: () => envService.getValidBrowsers(),
		getBrowserMajorVersion: ([p]) => getBrowserMajorVersion(p),
		getExtensionPaths: ([folder]) => getExtensionPaths(folder || paths.extensions),
		installBuiltinChrome: async ([], ctx) => {
			return envService.installBuiltinChrome((message) => ctx.sendEvent('env-progress', undefined, { message }));
		},
		exportExcel: ([sheets, filename]) => {
			const workbook = XLSX.utils.book_new();
			for (const sheet of sheets || []) {
				const worksheet = XLSX.utils.json_to_sheet(sheet.list || []);
				XLSX.utils.book_append_sheet(workbook, worksheet, sheet.sheetName || 'Sheet1');
			}
			const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
			return { filename: filename || 'export.xlsx', base64: buffer.toString('base64') };
		},
		statisticFolderSize: ([dir]) => {
			const target = assertAllowed(dir, false);
			return folderSize(target);
		},
		getPlatform: () => process.platform,
		getSystemDark: () => false,
		canOCR: () => canOCR(),
		isDevMode: () => env.isDev,
		getRawScripts: () => JSON.parse(JSON.stringify(AutomationScripts)),
		isEncryptionAvailable: () => isCryptoReady(),
		isDirectory: ([p]) => {
			try {
				return fs.statSync(p).isDirectory();
			} catch {
				return false;
			}
		},
		saveStore: ([json]) => {
			const data = typeof json === 'string' ? JSON.parse(json) : json;
			return serverStore.saveFromClient(data);
		},
		downloadUserscripts: async ([urls]) => {
			fs.mkdirSync(paths.userscripts, { recursive: true });
			const result = [];
			for (const url of urls || []) {
				try {
					const target = path.join(paths.userscripts, `${crypto.createHash('md5').update(url).digest('hex').slice(0, 12)}.user.js`);
					await downloadFile(url, target);
					result.push({ url, path: target, success: true });
				} catch (e: any) {
					result.push({ url, path: '', success: false, error: e?.message || String(e) });
				}
			}
			return result;
		},
		getServerToken: () => processManager.internalToken,
		getStorageBackend: () => 'basic_text',
		getDisplayEnv: () => ({
			DISPLAY: process.env.DISPLAY || ':99',
			XAUTHORITY: process.env.XAUTHORITY || '',
			XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || ''
		}),
		getRuntimeEnv: () => ({
			PATH: process.env.PATH || '',
			HOME: env.dataDir,
			LANG: process.env.LANG || 'C.UTF-8',
			LC_ALL: process.env.LC_ALL || 'C.UTF-8'
		}),
		encryptRenderString: ([plaintext]) => encryptRenderString(plaintext),
		decryptRenderString: ([encrypted]) => decryptRenderString(encrypted),
		encryptExportString: ([plaintext, password]) => encryptWithPassword(plaintext, password),
		decryptExportString: ([payload, password]) => decryptWithPassword(payload, password),
		isPasswordEncrypted: ([payload]) => isPasswordEncrypted(payload),
		encryptPortable: ([plaintext, password]) => encryptPortable(plaintext, password),
		decryptPortable: ([payload, password]) => decryptPortable(payload, password),
		isPortableData: ([payload]) => isPortableData(payload),
		ensureEnvironmentReady: async ([], ctx) => {
			await envService.ensureReady((message) => ctx.sendEvent('env-progress', undefined, { message }));
			return true;
		},
		checkLaunchCapacity: () => {
			const cg = cgroupMemory();
			if (!cg || !cg.max) return { pass: true };
			const free = cg.max - cg.used;
			return { pass: free > 300 * 1024 * 1024, reason: free <= 300 * 1024 * 1024 ? '容器内存不足' : undefined };
		},
		remoteApiGetStatus: () => getRemoteApiStatus(),
		remoteApiUpdateConfig: async ([patch]) => {
			const before = getRemoteApiStatus();
			updateRemoteApiConfig(patch || {});
			await restartRemoteApi();
			const after = getRemoteApiStatus();
			// 端口或开关变了，隧道转发的目标就变了，需要跟着重启
			if (before.port !== after.port || before.enabled !== after.enabled) {
				await onSshTunnelRemoteApiChanged();
			}
			return after;
		},
		// SSH 反向隧道：把远程 API 端口映射到 VPS 回环地址
		sshTunnelGetStatus: () => getSshTunnelStatusAsync(),
		sshTunnelUpdateConfig: async ([patch]) => updateSshTunnelConfig(patch || {}),
		sshTunnelGenerateKey: async ([force]) => generateSshTunnelKey(Boolean(force)),
		sshTunnelScanHostKey: () => scanSshTunnelHostKey(),
		sshTunnelConfirmHostKey: () => confirmSshTunnelHostKey(),
		sshTunnelRestart: () => restartSshTunnel(),
		// DSH 集成：MCP 桥接 / IM 命令补丁 / 主动通知
		dshBridgeStatus: async ([input]) => {
			const status = detectDsh(input?.dshHome);
			return { ...status, remoteApi: getRemoteApiStatus() };
		},
		dshBridgeWrite: async ([input]) => writeDshProfile(input || {}),
		dshBridgeGrantAccess: ([input]) => grantDshAccess(input || {}),
		dshConnectionStatus: () => detectDshConnection(),
		dshImPatchStatus: ([input]) => imPatchStatus(input || {}),
		dshImPatch: ([input]) => patchImBridge(input || {}),
		dshNotifyStart: ([input]) => startDshNotify(input),
		dshNotifyStop: () => stopDshNotify(),
		dshNotifyStatus: () => dshNotifyStatus(),
		dshNotifyTest: ([input]) => testDshNotify(input),
		dshNotifyPush: ([input]) => pushRealtimeNotify(input || {}),
		remoteApiGenerateKey: async () => {
			const { apiKey } = generateApiKey();
			await restartRemoteApi();
			return { apiKey, status: getRemoteApiStatus() };
		},
		remoteApiSetKey: async ([key]) => {
			setApiKey(String(key || ''));
			await restartRemoteApi();
			return getRemoteApiStatus();
		},
		remoteApiClearKey: async () => {
			clearApiKey();
			await stopRemoteApi();
			return getRemoteApiStatus();
		},
		remoteApiRevealKey: () => revealApiKey(),
		remoteApiRememberKey: ([key]) => rememberApiKey(String(key || '')),
		remoteApiRegenerateCert: async () => {
			const { regenerateTlsMaterial } = await import('../remote-api/tls');
			await regenerateTlsMaterial();
			await restartRemoteApi();
			return getRemoteApiStatus();
		},
		// 桌面端遗留方法：保留空实现，避免旧界面调用报错
		autoLaunch: () => true,
		hideToTray: () => true,
		quitApp: () => true,
		cancelQuit: () => true,
		destroyTray: () => true,
		relaunchApp: () => true,
		updateApp: () => true,
		checkUpdate: () => undefined,
		pauseUpdateDownload: () => true,
		resumeUpdateDownload: () => true,
		isUpdateDownloadPaused: () => false
	},
	runtime: {
		list: () => processManager.listRunning(),
		status: ([uid]) => processManager.getStatus(uid),
		serialize: ([uid]) => processManager.serialize(uid),
		launch: async ([uid]) => {
			await processManager.launch(uid);
			return { uid, status: 'launched' };
		},
		close: async ([uid]) => {
			await processManager.close(uid);
			return { uid, status: 'closed' };
		},
		relaunch: async ([uid]) => {
			await processManager.relaunch(uid);
			return { uid, status: 'launched' };
		},
		onlyLaunch: async ([uid]) => {
			await processManager.onlyLaunch(uid);
			return { uid, status: 'launched' };
		},
		remove: async ([uid]) => {
			await processManager.remove(uid);
			return true;
		},
		logs: ([uid]) => processManager.getLogs(uid),
		screenshot: ([uid, options]) => processManager.screenshot(uid, options || {}),
		pages: ([uid]) => processManager.pages(uid),
		setScreencast: ([uid, active, params]) => processManager.setScreencast(uid, active, params),
		switchPage: ([uid, url]) => processManager.switchScreencastPage(uid, url),
		input: ([uid, kind, payload]) => processManager.input(uid, kind, payload),
		navigate: ([uid, payload]) => processManager.navigate(uid, payload),
		goBack: ([uid, payload]) => processManager.goBack(uid, payload),
		goForward: ([uid, payload]) => processManager.goForward(uid, payload),
		reload: ([uid, payload]) => processManager.reload(uid, payload),
		newTab: ([uid, payload]) => processManager.newTab(uid, payload),
		closeTab: ([uid, url]) => processManager.closeTab(uid, url),
		activateTab: ([uid, url]) => processManager.activateTab(uid, url),
		dialogResponse: ([uid, payload]) => processManager.dialogResponse(uid, payload),
		fileChooserResponse: ([uid, payload]) => processManager.fileChooserResponse(uid, payload)
	},
	tree: {
		get: () => serverStore.getTree(),
		save: (args) => serverStore.saveTree(args[0], args[1]),
		create: ([input]) => {
			return serverStore.mutateTree((root) => {
				const parentUid = input.parentUid || root.uid;
				const name = uniqueName(root, parentUid, input.name || '未命名浏览器');
				const node = newBrowserNode({ ...input, name, parentUid });
				addBrowser(root, node, parentUid);
				return node;
			});
		},
		update: ([uid, patch]) => {
			return serverStore.mutateTree((root) => {
				const browser = findBrowser(root, uid);
				if (!browser) return null;
				Object.assign(browser, patch || {});
				return browser;
			});
		},
		remove: ([uid]) => {
			return serverStore.mutateTree((root) => removeBrowser(root, uid));
		},
		list: ([parentUid]) => collectBrowsers(serverStore.render.browser.root, parentUid).map((b) => serializeBrowser(b, processManager.getStatus(b.uid)))
	}
};

export async function dispatchCall(
	ns: string,
	method: string,
	args: any[],
	ctx: RpcContext
): Promise<any> {
	const group = handlers[ns];
	if (!group) throw Object.assign(new Error(`未知命名空间: ${ns}`), { code: 'ENOSYS' });
	const handler = group[method];
	if (!handler) throw Object.assign(new Error(`未知方法: ${ns}.${method}`), { code: 'ENOSYS' });
	return handler(args || [], ctx);
}

export { handlers };

import fs from 'fs';
import path from 'path';
import { env } from '../env';
import { paths, storePaths } from './paths';
import { decryptRenderString, encryptRenderString } from './crypto';
import { createLogger } from '../util/logger';

const logger = createLogger('store');

function deepMerge<T>(target: T, source: any): T {
	if (!source || typeof source !== 'object') return target;
	for (const key of Object.keys(source)) {
		const value = source[key];
		if (Array.isArray(value)) {
			(target as any)[key] = value;
		} else if (value && typeof value === 'object') {
			if (!(target as any)[key] || typeof (target as any)[key] !== 'object') {
				(target as any)[key] = {};
			}
			deepMerge((target as any)[key], value);
		} else {
			(target as any)[key] = value;
		}
	}
	return target;
}

function defaultRoot() {
	return {
		name: '根目录',
		parent: undefined,
		createTime: Date.now(),
		type: 'root',
		uid: 'root-folder',
		children: {},
		renaming: false
	};
}

function defaultStore() {
	return {
		name: 'OCS Desktop',
		version: env.version,
		paths: storePaths(),
		window: { alwaysOnTop: false, autoLaunch: false, hideToTrayOnClose: false },
		server: { port: env.innerPort, authToken: '' },
		updater: { feedUrl: '', infosUrl: '', allowDowngrade: false, chromeSource: '' },
		scriptResources: { index: '', easyUs: '' },
		remoteApi: {
			enabled: env.apiEnabled,
			port: env.apiPort,
			bindAddress: '0.0.0.0',
			launchTimeoutMs: 600000,
			closeTimeoutMs: 30000,
			maxConcurrentLaunches: env.maxLaunchConcurrent,
			keySalt: '',
			keyHash: '',
			keyEnc: ''
		},
		sshTunnel: {
			enabled: false,
			host: '',
			port: 22,
			user: '',
			sshPath: 'ssh',
			keyPath: paths.sshTunnelKey,
			confirmedFingerprint: ''
		},
		dsh: {
			/** OCS 容器内看到的 DSH 数据目录（挂载点） */
			dshHome: process.env.OCS_DSH_HOME || '/dsh',
			/** DSH 容器内看到的同一目录，写进 MCP 配置的脚本路径要用它 */
			dshHomeInDsh: env.dshHomeInDsh,
			/** DSH 网关地址，用于连通性探测 */
			gatewayUrl: env.dshGateway,
			/** DSH 网关访问码兜底；留空则自动读 <dshHome>/gateway.config.json 的 authToken */
			gatewayToken: ''
		},
		render: {} as any
	};
}

export type StoreListener = (event: string, data?: any) => void;

class ServerStore {
	data: any = defaultStore();
	render: any = {};
	storeRev = 0;
	treeRev = 0;
	private listeners = new Set<StoreListener>();
	private persistTimer: NodeJS.Timeout | undefined;

	load(): void {
		let disk: any = undefined;
		try {
			if (fs.existsSync(paths.configFile)) {
				disk = JSON.parse(fs.readFileSync(paths.configFile, 'utf-8'));
			}
		} catch (e) {
			logger.error('读取 config.json 失败，使用默认配置', e);
		}
		const base = defaultStore();
		if (disk && typeof disk === 'object') {
			deepMerge(base, disk);
			if (typeof disk.render === 'string') {
				try {
					base.render = JSON.parse(decryptRenderString(disk.render));
				} catch (e) {
					logger.error('解密 render 失败，使用空配置', e);
					base.render = {};
				}
			} else if (disk.render && typeof disk.render === 'object') {
				base.render = disk.render;
			}
		}
		this.data = base;
		// 页面/开发者设置展示的版本必须跟随当前镜像，不沿用旧 config.json 的值
		this.data.version = env.version;
		this.render = base.render || {};
		this.render.browser = this.render.browser || {};
		this.render.browser.root = this.render.browser.root || defaultRoot();
		this.render.setting = this.render.setting || {};
		this.render.setting.launchOptions = this.render.setting.launchOptions || { custom: false, executablePath: '' };
		if (!this.render.setting.launchOptions.executablePath && env.browserPath) {
			this.render.setting.launchOptions.executablePath = env.browserPath;
		}
		// 服务端接管路径/端口
		this.data.paths = storePaths();
		this.data.server = { port: env.innerPort, authToken: '' };
		this.data.remoteApi = this.data.remoteApi || {};
		// 显式 OCS_API_ENABLED=1 强制开启；关闭请在设置页操作（避免重启时被 .env 覆盖）
		if (process.env.OCS_API_ENABLED === '1') this.data.remoteApi.enabled = true;
		if (process.env.OCS_API_PORT) this.data.remoteApi.port = env.apiPort;
		this.data.rev = this.storeRev;
	}

	onEvent(listener: StoreListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	emit(event: string, data?: any): void {
		for (const listener of this.listeners) {
			try {
				listener(event, data);
			} catch (e) {
				logger.warn('store 事件监听失败', e);
			}
		}
	}

	/** 返回给前端的完整 store（render 明文；不包含远程 API 密钥等主进程独占数据） */
	getClientStore() {
		const { remoteApi, sshTunnel, dsh, ...rest } = this.data;
		return {
			...rest,
			paths: storePaths(),
			server: { port: env.innerPort, authToken: '' },
			render: this.render,
			rev: this.storeRev,
			treeRev: this.treeRev
		};
	}

	getTree() {
		return { root: this.render.browser.root, rev: this.treeRev };
	}

	/** 前端整份保存（不含浏览器树，树由 tree.* 接口维护） */
	saveFromClient(clientStore: any): { rev: number } {
		if (!clientStore || typeof clientStore !== 'object') return { rev: this.storeRev };
		const incoming = clientStore;
		const nextRender = incoming.render && typeof incoming.render === 'object' ? incoming.render : this.render;
		if (nextRender.browser) {
			// 服务端树为准，前端整份保存不得覆盖
			nextRender.browser.root = this.render.browser.root;
		}
		this.render = nextRender;
		// 展开 incoming 之前先存下服务端独占的块，避免被前端整份保存覆盖
		const ownedRemoteApi = this.data.remoteApi;
		const ownedSshTunnel = this.data.sshTunnel;
		const ownedDsh = this.data.dsh;
		this.data = {
			...this.data,
			...incoming,
			paths: storePaths(),
			server: { port: env.innerPort, authToken: '' },
			// 远程 API 配置（含密钥哈希）只允许通过专用接口修改
			remoteApi: ownedRemoteApi,
			// SSH 隧道配置（含密钥路径与已确认指纹）同样只走专用接口
			sshTunnel: ownedSshTunnel,
			// DSH 目录与网关地址由服务端维护
			dsh: ownedDsh,
			render: undefined
		};
		this.storeRev += 1;
		this.data.rev = this.storeRev;
		this.persist();
		this.emit('store-changed', { rev: this.storeRev });
		return { rev: this.storeRev };
	}

	saveTree(root: any, baseRev?: number): { ok: boolean; rev: number; root: any } {
		if (typeof baseRev === 'number' && baseRev !== this.treeRev) {
			return { ok: false, rev: this.treeRev, root: this.render.browser.root };
		}
		if (!root || typeof root !== 'object') {
			return { ok: false, rev: this.treeRev, root: this.render.browser.root };
		}
		this.render.browser.root = root;
		this.treeRev += 1;
		this.persist();
		this.emit('tree-changed', { rev: this.treeRev, root });
		return { ok: true, rev: this.treeRev, root };
	}

	mutateTree<T>(fn: (root: any) => T): T {
		const result = fn(this.render.browser.root);
		this.treeRev += 1;
		this.persist();
		this.emit('tree-changed', { rev: this.treeRev, root: this.render.browser.root });
		return result;
	}

	persist(): void {
		if (this.persistTimer) clearTimeout(this.persistTimer);
		this.persistTimer = undefined;
		try {
			const disk = {
				...this.data,
				paths: storePaths(),
				render: encryptRenderString(JSON.stringify(this.render)),
				rev: this.storeRev
			};
			const tmp = paths.configFile + '.tmp';
			fs.mkdirSync(path.dirname(paths.configFile), { recursive: true });
			fs.writeFileSync(tmp, JSON.stringify(disk, null, 2));
			if (fs.existsSync(paths.configFile)) {
				try {
					fs.copyFileSync(paths.configFile, paths.configFile + '.bak');
				} catch {}
			}
			fs.renameSync(tmp, paths.configFile);
		} catch (e) {
			logger.error('保存 config.json 失败', e);
		}
	}

	/** 防抖保存（高频 UI 保存时使用） */
	persistDebounced(): void {
		if (this.persistTimer) return;
		this.persistTimer = setTimeout(() => {
			this.persistTimer = undefined;
			this.persist();
		}, 100);
	}

	/** 导入 store（前端导入 .ocsdata 后调用） */
	replaceRender(render: any): void {
		this.render = render && typeof render === 'object' ? render : {};
		this.render.browser = this.render.browser || {};
		this.render.browser.root = this.render.browser.root || defaultRoot();
		this.treeRev += 1;
		this.storeRev += 1;
		this.persist();
		this.emit('store-changed', { rev: this.storeRev });
		this.emit('tree-changed', { rev: this.treeRev, root: this.render.browser.root });
	}

	getDecryptedRenderData(): any {
		return this.render;
	}
}

export const serverStore = new ServerStore();
export const store = serverStore;

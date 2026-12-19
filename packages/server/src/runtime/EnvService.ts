import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import axios from 'axios';
import AdmZip from 'adm-zip';
import { OCS_API, BUILTIN_CHROME_SHA256, getChromeDownloadSources, resolveCftPlatform } from '@ocs-desktop/common';
import { env } from '../env';
import { paths } from '../store/paths';
import { serverStore } from '../store';
import { createLogger } from '../util/logger';
import { downloadFile } from '../util/download';
import { getExtensionPaths } from '../util/browser';
import { isRemoteChrome } from '../util/chrome-service';

const logger = createLogger('env');

export interface ValidBrowser {
	name: string;
	path: string;
}

function exists(file: string | undefined): file is string {
	return !!file && fs.existsSync(file);
}

function chromeBinaryRelative(): string {
	if (process.platform === 'win32') return 'chrome.exe';
	if (process.platform === 'darwin') return 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
	return 'chrome';
}

export class EnvService {
	private inflight: Promise<void> | null = null;

	async ensureReady(onProgress?: (message: string) => void): Promise<void> {
		if (!this.inflight) {
			this.inflight = this.doEnsure(onProgress).finally(() => {
				this.inflight = null;
			});
		}
		return this.inflight;
	}

	private async doEnsure(onProgress?: (message: string) => void): Promise<void> {
		onProgress?.('正在检查浏览器环境...');
		// 外部 Chrome 服务模式：不检测/下载本地浏览器，路径用占位值
		const browserPath = isRemoteChrome() ? 'remote' : await this.ensureBrowserPath(onProgress);
		serverStore.render.setting = serverStore.render.setting || {};
		serverStore.render.setting.launchOptions = serverStore.render.setting.launchOptions || {
			custom: false,
			executablePath: ''
		};
		serverStore.render.setting.launchOptions.executablePath = browserPath;
		serverStore.persistDebounced();

		if (process.env.OCS_SKIP_ENV_SETUP === '1') {
			onProgress?.('已跳过脚本管理器/官方脚本检查（OCS_SKIP_ENV_SETUP=1）');
			return;
		}

		onProgress?.('正在检查脚本管理器...');
		await this.ensureExtensions(onProgress);

		onProgress?.('正在检查官方用户脚本...');
		await this.ensureOfficialScript(onProgress);

		serverStore.persistDebounced();
		onProgress?.('环境准备完成');
	}

	getValidBrowsers(): ValidBrowser[] {
		if (isRemoteChrome()) {
			return [{ name: '外部 Chrome 服务（ocs-chrome）', path: 'remote' }];
		}
		const list: ValidBrowser[] = [];
		const builtin = this.builtinPath();
		if (exists(builtin)) list.push({ name: '软件内置浏览器-谷歌(Chrome)', path: builtin });
		const candidates: ValidBrowser[] = [];
		if (process.platform === 'win32') {
			candidates.push(
				{ name: '谷歌浏览器(Chrome)', path: 'C:/Program Files/Google/Chrome/Application/chrome.exe' },
				{ name: '谷歌浏览器(Chrome x86)', path: 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe' },
				{ name: '微软浏览器(Edge)', path: 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe' }
			);
		} else if (process.platform === 'darwin') {
			candidates.push(
				{ name: '谷歌浏览器(Chrome)', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
				{ name: 'Chromium', path: '/Applications/Chromium.app/Contents/MacOS/Chromium' }
			);
		} else {
			candidates.push(
				{ name: '系统 Chromium', path: '/usr/bin/chromium' },
				{ name: '系统 Chromium (chromium-browser)', path: '/usr/bin/chromium-browser' },
				{ name: '系统谷歌浏览器(Chrome)', path: '/usr/bin/google-chrome' },
				{ name: '系统谷歌浏览器(Chrome stable)', path: '/usr/bin/google-chrome-stable' },
				{ name: 'Playwright Chromium', path: this.findPlaywrightChromium() }
			);
		}
		for (const item of candidates) {
			if (exists(item.path)) list.push(item);
		}
		const configured = serverStore.render?.setting?.launchOptions?.executablePath;
		if (exists(configured) && !list.some((b) => b.path === configured)) {
			list.unshift({ name: '当前设置浏览器', path: configured });
		}
		return list.filter((b, i, arr) => arr.findIndex((x) => x.path === b.path) === i);
	}

	private findPlaywrightChromium(): string | undefined {
		const root = process.env.PLAYWRIGHT_BROWSERS_PATH;
		if (!root || !fs.existsSync(root)) return undefined;
		try {
			for (const dir of fs.readdirSync(root)) {
				if (!dir.startsWith('chromium-')) continue;
				const candidates = [
					path.join(root, dir, 'chrome-linux', 'chrome'),
					path.join(root, dir, 'chrome-linux', 'chrome-wrapper')
				];
				const found = candidates.find((p) => fs.existsSync(p));
				if (found) return found;
			}
		} catch {}
		return undefined;
	}

	getBrowserPath(): string | undefined {
		if (isRemoteChrome()) return 'remote';
        const configured = serverStore.render?.setting?.launchOptions?.executablePath;
		if (exists(configured)) return configured;
		if (exists(env.browserPath)) return env.browserPath;
		return this.getValidBrowsers()[0]?.path;
	}

	builtinPath(): string {
		return path.join(paths.root, 'bin', 'chrome', 'chrome', chromeBinaryRelative());
	}

	async ensureBrowserPath(onProgress?: (message: string) => void): Promise<string> {
		const existing = this.getBrowserPath();
		if (existing) return existing;
		onProgress?.('未检测到可用浏览器，正在下载内置 Chrome（约 150MB）...');
		return this.installBuiltinChrome(onProgress);
	}

	/** 下载并解压 Chrome for Testing（x64）；arm64 请使用系统 Chromium 或自定义路径 */
	async installBuiltinChrome(onProgress?: (message: string) => void): Promise<string> {
		const target = this.builtinPath();
		if (fs.existsSync(target)) return target;

		let platform: ReturnType<typeof resolveCftPlatform>;
		try {
			platform = resolveCftPlatform();
		} catch {
			const fallback = this.getValidBrowsers()[0]?.path;
			if (fallback) return fallback;
			throw new Error(
				'当前架构（' + process.arch + '）没有官方 Chrome for Testing 构建，请安装系统 Chromium 或用 OCS_BROWSER_PATH 指定浏览器'
			);
		}

		const zipPath = path.join(paths.tmp, `chrome-${platform}.zip`);
		const expected = BUILTIN_CHROME_SHA256[platform];
		const sources = getChromeDownloadSources(undefined, platform);
		fs.mkdirSync(paths.tmp, { recursive: true });

		let lastError: any;
		for (const source of sources) {
			try {
				onProgress?.(`正在从 ${source.name} 下载内置浏览器...`);
				await downloadFile(source.url, zipPath, {
					onProgress: (rate: number) => {
						if (rate > 0) onProgress?.(`正在下载内置浏览器 ${Math.round(rate * 100)}%`);
					}
				});
				const hash = await new Promise<string>((resolve, reject) => {
					const h = crypto.createHash('sha256');
					const stream = fs.createReadStream(zipPath);
					stream.on('data', (chunk) => h.update(chunk));
					stream.on('end', () => resolve(h.digest('hex')));
					stream.on('error', reject);
				});
				if (expected && hash !== expected) {
					throw new Error(`SHA256 校验失败：期望 ${expected}，实际 ${hash}`);
				}
				break;
			} catch (e) {
				lastError = e;
				logger.warn(`从 ${source.name} 下载内置浏览器失败`, e);
				try {
					fs.rmSync(zipPath, { force: true });
				} catch {}
			}
		}
		if (!fs.existsSync(zipPath)) {
			throw new Error('内置浏览器下载失败：' + (lastError?.message || String(lastError)));
		}

		onProgress?.('正在解压内置浏览器...');
		const extractDir = path.join(paths.root, 'bin', 'chrome');
		fs.mkdirSync(extractDir, { recursive: true });
		new AdmZip(zipPath).extractAllTo(extractDir, true);
		fs.rmSync(zipPath, { force: true });

		// 官方 zip 根目录为 chrome-<platform>，规范化为 chrome/
		let sourceDir = path.join(extractDir, 'chrome');
		if (!fs.existsSync(sourceDir)) {
			const extracted = fs
				.readdirSync(extractDir)
				.map((name) => path.join(extractDir, name))
				.find((p) => fs.statSync(p).isDirectory() && path.basename(p).startsWith('chrome-'));
			if (extracted) {
				fs.renameSync(extracted, sourceDir);
			}
		}
		const executable = path.join(sourceDir, chromeBinaryRelative());
		if (!fs.existsSync(executable)) {
			throw new Error('内置浏览器解压后未找到可执行文件');
		}
		if (process.platform !== 'win32') {
			try {
				fs.chmodSync(executable, 0o755);
			} catch {}
		}
		onProgress?.('内置浏览器安装完成');
		return executable;
	}

	async ensureExtensions(onProgress?: (message: string) => void): Promise<string[]> {
		fs.mkdirSync(paths.extensions, { recursive: true });
		let installed = getExtensionPaths(paths.extensions);
		if (installed.length) return installed;

		onProgress?.('正在获取脚本管理器资源...');
		const infos = await this.getInfos();
		const group = infos?.resourceGroups?.find((g: any) => g.name === 'extensions');
		const files = (group?.files || []) as any[];
		const file = files.find((f) => !f.platforms) || files[0];
		if (!file) throw new Error('远程资源中没有可用的脚本管理器拓展');

		const zipPath = path.join(paths.tmp, `${file.id}.zip`);
		fs.mkdirSync(paths.tmp, { recursive: true });
		onProgress?.(`正在下载脚本管理器：${file.name}...`);
		await downloadFile(file.url, zipPath);
		onProgress?.('正在解压脚本管理器...');
		const target = path.join(paths.extensions, file.id);
		fs.rmSync(target, { recursive: true, force: true });
		new AdmZip(zipPath).extractAllTo(target, true);
		fs.rmSync(zipPath, { force: true });

		// 兼容 zip 内多一层目录
		if (!fs.existsSync(path.join(target, 'manifest.json'))) {
			const entries = fs.readdirSync(target).filter((f) => fs.statSync(path.join(target, f)).isDirectory());
			if (entries.length === 1) {
				const nested = path.join(target, entries[0]);
				if (fs.existsSync(path.join(nested, 'manifest.json'))) {
					for (const item of fs.readdirSync(nested)) {
						fs.renameSync(path.join(nested, item), path.join(target, item));
					}
					fs.rmSync(nested, { recursive: true, force: true });
				}
			}
		}

		installed = getExtensionPaths(paths.extensions);
		if (!installed.length) throw new Error('脚本管理器解压后未找到 manifest.json');
		onProgress?.('脚本管理器安装完成');
		return installed;
	}

	async ensureOfficialScript(onProgress?: (message: string) => void): Promise<void> {
		const infos = await this.getInfos();
		const url = infos?.userjs?.ocsjs;
		if (!url) return;
		const scripts = (serverStore.render.scripts = serverStore.render.scripts || []);
		if (scripts.some((s: any) => s.url === url || s.info?.code_url === url)) return;
		onProgress?.('正在添加官方用户脚本...');
		scripts.push({
			id: Date.now(),
			url,
			enable: true,
			info: { name: 'OCS 网课助手', code_url: url, url },
			isLocalScript: false,
			isInternetLinkScript: true
		});
		serverStore.persistDebounced();
	}

	private async getInfos(): Promise<any> {
		const { data } = await axios.get(OCS_API.infos + '?t=' + Date.now(), { timeout: 15000 });
		return data;
	}
}

export const envService = new EnvService();

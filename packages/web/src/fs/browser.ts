import { nextTick, reactive } from 'vue';
import { Message } from '@arco-design/web-vue';
import { store } from '../store';
import { Process, processes, clearClosedPreview } from '../utils/process';
import { resetSearch } from '../utils/entity';
import { router } from '../route';
import { Entity } from './entity';
import { Folder, root } from './folder';
import { BrowserOptions, BrowserOperateHistory, Tag, BrowserType, EntityOptions, BrowserRemoteMeta } from './interface';
import { remote } from '../utils/remote';
import { RawAutomationScript } from '../components/automation-scripts';
import { ensureEnvironmentReady } from '../utils/env-bootstrap';
import { checkLaunchCapacity, warnLaunchBlocked } from '../utils/launch-check';

export class Browser extends Entity implements BrowserOptions {
	type: BrowserType;
	tags: Tag[];
	notes: string;
	checked: boolean;
	cachePath: string;
	histories: BrowserOperateHistory[];
	parent: string;
	automationScripts: RawAutomationScript[];
	// [ocs-ext] 按浏览器记录已安装脚本版本 / 远程创建元数据
	userscriptVersions: Record<string, string>;
	remoteMeta?: BrowserRemoteMeta;

	constructor(opts: BrowserOptions & EntityOptions) {
		super(opts);
		this.type = 'browser';
		this.tags = opts.tags;
		this.notes = opts.notes;
		this.checked = opts.checked;
		this.histories = opts.histories;
		this.parent = opts.parent;
		// 兼容旧字段 playwrightScripts
		this.automationScripts = opts.automationScripts ?? (opts as any).playwrightScripts ?? [];
		this.userscriptVersions = opts.userscriptVersions ?? {};
		this.cachePath = opts.cachePath;
		this.remoteMeta = opts.remoteMeta;
	}

	/**
	 *	获取浏览器文件
	 */
	static from(uid: string) {
		return root().find('browser', uid);
	}

	/**
	 * 启动浏览器
	 * @param opts.skipGuardCheck 跳过内存/CPU 预检测（批量启动由调用方统一检测后逐个点名，避免重复检测）
	 * @returns 被预检测拦截时返回 false
	 */
	async launch(opts?: { skipGuardCheck?: boolean }): Promise<number | false | undefined> {
		clearClosedPreview(this.uid);
		// 并发防护：同一 uid 重复启动会让两个 Chromium 争用同一个 userDataDir
		if (Process.fromRunning(this.uid)) {
			const err = new Error(`浏览器「${this.name}」已在运行或正在启动中`);
			(err as any).code = 'ALREADY_RUNNING';
			throw err;
		}
		if (store.render.setting.browser.browserEnhancement) {
			const runningCount = processes.filter((p) => p.status === 'launching' || p.status === 'launched').length;
			if (runningCount >= 4) {
				Message.error('浏览器增强已开启：最多同时运行 4 个浏览器，请先关闭其他浏览器，或在设置中关闭浏览器增强功能');
				return;
			}
		}
		if (!opts?.skipGuardCheck) {
			const guard = await checkLaunchCapacity();
			if (!guard.pass) {
				warnLaunchBlocked(guard.reason || '资源不足');
				return false;
			}
		}
		await ensureEnvironmentReady();
		const process = reactive(new Process(this));
		processes.push(process);
		try {
			const reactiveProcess = Process.from(this.uid);
			await reactiveProcess?.init();
			await reactiveProcess?.launch();
		} catch (err) {
			Process.remove(this.uid);
			throw err;
		}
		this.histories.unshift({ action: '运行', time: Date.now() });
	}

	/**
	 * 仅启动浏览器，不执行其他操作
	 * 适用于模拟更真实的浏览器环境
	 */
	async onlyLaunch() {
		if (Process.fromRunning(this.uid)) {
			const err = new Error(`浏览器「${this.name}」已在运行或正在启动中`);
			(err as any).code = 'ALREADY_RUNNING';
			throw err;
		}
		const guard = await checkLaunchCapacity();
		if (!guard.pass) {
			warnLaunchBlocked(guard.reason || '资源不足');
			return;
		}
		await ensureEnvironmentReady();
		const process = reactive(new Process(this));
		processes.push(process);
		try {
			const reactiveProcess = Process.from(this.uid);
			await reactiveProcess?.init();
			await remote.runtime.call('onlyLaunch', this.uid);
		} catch (err) {
			Process.remove(this.uid);
			throw err;
		}
		this.histories.unshift({ action: '运行', time: Date.now() });
	}

	/** 重启浏览器 */
	async relaunch() {
		const process = Process.from(this.uid);
		await process?.close();
		/**
		 * 因为 process.close 会杀死进程，并删除 process 实例
		 * 所以重新创建 process 实例并启动
		 */
		await this.launch();
	}

	/** 关闭浏览器 */
	async close() {
		const process = Process.from(this.uid);
		await process?.close();
		this.histories.unshift({ action: '关闭', time: Date.now() });
	}

	/** 置顶浏览器 */
	bringToFront() {
		const process = Process.from(this.uid);
		process?.bringToFront();
	}

	location(): void {
		// 进入列表页
		router.push('/');
		// 关闭搜索模式
		resetSearch();
		// 设置当前文件夹
		store.render.browser.currentFolderUid = this.parent;
		nextTick(() => {
			store.render.browser.currentBrowserUid = this.uid;
			this.select();
		});
	}

	select(): void {
		store.render.browser.currentBrowserUid = this.uid;
	}

	async remove() {
		// 如果在运行，关闭当前浏览器
		const process = Process.from(this.uid);
		if (process) {
			await process.close();
		}

		// 清理浏览器关闭后保留的预览图
		clearClosedPreview(this.uid);

		const parent = Folder.from(this.parent);
		Reflect.deleteProperty(parent?.children || {}, this.uid);

		try {
			await remote.runtime.call('remove', this.uid);
		} catch (e) {
			console.warn('删除浏览器缓存失败', e);
		}
	}

	rename(name: string): void {
		if (this.name !== name) {
			this.histories.unshift({ action: '改名', content: `${this.name} => ${name}`, time: Date.now() });
		}
		this.name = name;
		this.renaming = false;
	}

	async cleanCache() {
		try {
			await remote.fs.call('rmSync', this.cachePath, { recursive: true, force: true });
		} catch (err) {
			console.log(err);
		}
	}
}


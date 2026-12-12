import path from 'path';
import { serverStore } from '../store';
import { paths } from '../store/paths';
import {
	BrowserNode,
	collectBrowsers,
	findBrowser,
	findFolder,
	serializeBrowser,
	addBrowser,
	newBrowserNode,
	removeBrowser,
	uniqueName
} from './tree';
import { processManager } from '../runtime/ProcessManager';
import { AutomationScripts } from '../automation';

function apiError(code: string, message: string) {
	return Object.assign(new Error(message), { code });
}

function clone<T>(value: T): T {
	return JSON.parse(JSON.stringify(value));
}

export type AutomationInput = Array<{ name: string; configs?: Record<string, any> }>;

export class BrowserService {
	get root() {
		return serverStore.render.browser.root;
	}

	list(options: { parentUid?: string; clientToken?: string; running?: boolean } = {}) {
		let list = collectBrowsers(this.root, options.parentUid).map((browser) =>
			serializeBrowser(browser, processManager.getStatus(browser.uid))
		);
		if (options.clientToken) {
			list = list.filter((item) => (item.remoteMeta as any)?.clientToken === options.clientToken);
		}
		if (options.running !== undefined) {
			list = list.filter((item) => (item.status === 'launched') === options.running);
		}
		return { browsers: list, total: list.length };
	}

	get(uid: string) {
		const browser = findBrowser(this.root, uid);
		return browser ? serializeBrowser(browser, processManager.getStatus(uid)) : null;
	}

	private buildAutomationScripts(input: AutomationInput | undefined, enforceRequired = false): any[] | undefined {
		if (!input || input.length === 0) return undefined;
		const available = JSON.parse(JSON.stringify(AutomationScripts)) as Array<{ name: string; configs: any }>;
		const byName = new Map(available.map((script) => [script.name, script]));
		return input.map((item) => {
			const manifest = byName.get(item.name);
			if (!manifest) {
				throw apiError('UNKNOWN_AUTOMATION_SCRIPT', `未知的自动化程序: ${item.name}`);
			}
			const configs: Record<string, any> = clone(manifest.configs || {});
			for (const [key, value] of Object.entries(item.configs || {})) {
				if (!configs[key]) {
					throw apiError(
						'INVALID_ARGUMENT',
						`自动化程序「${item.name}」没有配置项 "${key}"，可选: ${
							Object.keys(configs)
								.filter((k) => !configs[k]?.hide)
								.join(', ') || '(无)'
						}`
					);
				}
				configs[key].value = value;
			}
			if (enforceRequired) {
				for (const [key, config] of Object.entries(configs)) {
					const empty = config.value === undefined || config.value === null || config.value === '';
					if (config.required && empty) {
						throw apiError(
							'INVALID_ARGUMENT',
							`自动化程序「${item.name}」的必填项「${config.label ?? key}」未填写`
						);
					}
				}
			}
			return { name: item.name, configs };
		});
	}

	create(input: {
		name?: string;
		parentUid?: string;
		clientToken?: string;
		notes?: string;
		tags?: Array<{ name: string; color: string }>;
		automationScripts?: AutomationInput;
	}) {
		if (input.clientToken) {
			const existing = collectBrowsers(this.root).find(
				(browser) => (browser.remoteMeta as any)?.clientToken === input.clientToken
			);
			if (existing) {
				return {
					created: false,
					browser: serializeBrowser(existing, processManager.getStatus(existing.uid))
				};
			}
		}

		let parentUid = input.parentUid;
		if (parentUid === 'root') parentUid = this.root.uid;
		if (parentUid) {
			const folder = findFolder(this.root, parentUid);
			if (!folder) throw apiError('PARENT_NOT_FOUND', `父文件夹不存在: ${parentUid}`);
		}

		const automationScripts = this.buildAutomationScripts(input.automationScripts);
		const browser = serverStore.mutateTree((root) => {
			const targetUid = parentUid || root.uid;
			const name = uniqueName(root, targetUid, input.name || '未命名浏览器');
			const node = newBrowserNode({
				name,
				parentUid: targetUid,
				notes: input.notes,
				tags: input.tags,
				automationScripts,
				remoteMeta: input.clientToken
					? { clientToken: input.clientToken, source: 'remote', createdAt: Date.now() }
					: undefined
			});
			node.cachePath = path.join(paths.profiles, node.uid);
			addBrowser(root, node, targetUid);
			return node;
		});
		return {
			created: true,
			browser: serializeBrowser(browser, 'closed')
		};
	}

	update(uid: string, patch: { name?: string; notes?: string; tags?: Array<{ name: string; color: string }> }) {
		const browser = serverStore.mutateTree((root) => {
			const node = findBrowser(root, uid);
			if (!node) return undefined;
			if (patch.name !== undefined) node.name = patch.name;
			if (patch.notes !== undefined) node.notes = patch.notes;
			if (patch.tags !== undefined) node.tags = patch.tags;
			return node;
		});
		if (!browser) throw apiError('BROWSER_NOT_FOUND', `浏览器不存在: ${uid}`);
		return serializeBrowser(browser, processManager.getStatus(uid));
	}

	addScripts(uid: string, input: AutomationInput) {
		const scripts = this.buildAutomationScripts(input, true) || [];
		const browser = serverStore.mutateTree((root) => {
			const node = findBrowser(root, uid);
			if (!node) return undefined;
			node.automationScripts = node.automationScripts || [];
			const existing = new Set(node.automationScripts.map((item: any) => item.name));
			for (const script of scripts) {
				if (existing.has(script.name)) {
					throw apiError('DUPLICATE_AUTOMATION_SCRIPT', `自动化程序已存在: ${script.name}`);
				}
				existing.add(script.name);
			}
			node.automationScripts.push(...scripts);
			return node;
		});
		if (!browser) throw apiError('BROWSER_NOT_FOUND', `浏览器不存在: ${uid}`);
		return serializeBrowser(browser, processManager.getStatus(uid));
	}

	removeScript(uid: string, scriptName: string) {
		const browser = serverStore.mutateTree((root) => {
			const node = findBrowser(root, uid);
			if (!node) return undefined;
			const before = (node.automationScripts || []).length;
			node.automationScripts = (node.automationScripts || []).filter((item: any) => item.name !== scriptName);
			if (node.automationScripts.length === before) {
				throw apiError('AUTOMATION_SCRIPT_NOT_FOUND', `自动化程序不存在: ${scriptName}`);
			}
			return node;
		});
		if (!browser) throw apiError('BROWSER_NOT_FOUND', `浏览器不存在: ${uid}`);
		return serializeBrowser(browser, processManager.getStatus(uid));
	}

	remove(uid: string) {
		const removed = serverStore.mutateTree((root) => removeBrowser(root, uid));
		if (!removed) throw apiError('BROWSER_NOT_FOUND', `浏览器不存在: ${uid}`);
		return true;
	}

	status(uid: string) {
		return processManager.getStatus(uid);
	}

	logs(uid: string) {
		return processManager.getLogs(uid);
	}

	automationScripts() {
		const scripts = JSON.parse(JSON.stringify(AutomationScripts)) as Array<{
			name: string;
			icon?: string;
			configs?: Record<string, unknown>;
		}>;
		return {
			scripts: scripts.map((script) => ({
				name: script.name,
				icon: script.icon ?? null,
				configs: script.configs ?? {}
			})),
			total: scripts.length
		};
	}

	find(uid: string): BrowserNode | undefined {
		return findBrowser(this.root, uid);
	}
}

export const browserService = new BrowserService();

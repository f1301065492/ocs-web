import crypto from 'crypto';
import path from 'path';
import { paths } from '../store/paths';

export interface BrowserNode {
	type: 'browser';
	uid: string;
	name: string;
	parent: string;
	notes: string;
	tags: { name: string; color: string }[];
	checked: boolean;
	createTime: number;
	renaming: boolean;
	histories: { action: string; time: number; content?: string }[];
	cachePath: string;
	automationScripts: any[];
	userscriptVersions?: Record<string, string>;
	remoteMeta?: any;
}

export interface FolderNode {
	type: 'folder' | 'root';
	uid: string;
	name: string;
	parent?: string;
	children: Record<string, TreeNode>;
	createTime: number;
	renaming?: boolean;
}

export type TreeNode = BrowserNode | FolderNode;

export function genUid(): string {
	return crypto.randomUUID();
}

export function newBrowserNode(input: {
	uid?: string;
	name?: string;
	parentUid?: string;
	notes?: string;
	tags?: { name: string; color: string }[];
	automationScripts?: any[];
	remoteMeta?: any;
	cachePath?: string;
}): BrowserNode {
	const uid = input.uid || genUid();
	return {
		type: 'browser',
		uid,
		name: input.name || '未命名浏览器',
		parent: input.parentUid || 'root-folder',
		notes: input.notes || '',
		tags: input.tags || [],
		checked: false,
		createTime: Date.now(),
		renaming: false,
		histories: [{ action: '创建', time: Date.now() }],
		cachePath: input.cachePath || path.join(paths.profiles, uid),
		automationScripts: input.automationScripts || [],
		userscriptVersions: {},
		remoteMeta: input.remoteMeta
	};
}

export function walk(
	root: FolderNode,
	handler: (node: TreeNode) => void
): void {
	const children = root.children || {};
	for (const key of Object.keys(children)) {
		const child = children[key];
		if (!child) continue;
		handler(child);
		if (child.type === 'folder') walk(child as FolderNode, handler);
	}
}

export function findBrowser(root: FolderNode, uid: string): BrowserNode | undefined {
	let found: BrowserNode | undefined;
	walk(root, (node) => {
		if (!found && node.type === 'browser' && node.uid === uid) found = node as BrowserNode;
	});
	return found;
}

export function findFolder(root: FolderNode, uid: string): FolderNode | undefined {
	if (root.uid === uid) return root;
	let found: FolderNode | undefined;
	walk(root, (node) => {
		if (!found && node.type === 'folder' && node.uid === uid) found = node as FolderNode;
	});
	return found;
}

export function collectBrowsers(root: FolderNode, parentUid?: string): BrowserNode[] {
	if (parentUid) {
		const folder = findFolder(root, parentUid === 'root' ? root.uid : parentUid);
		if (!folder) return [];
		return Object.values(folder.children || {}).filter((n) => n && n.type === 'browser') as BrowserNode[];
	}
	const list: BrowserNode[] = [];
	walk(root, (node) => {
		if (node.type === 'browser') list.push(node as BrowserNode);
	});
	return list;
}

export function serializeBrowser(browser: BrowserNode, status: string) {
	return {
		uid: browser.uid,
		name: browser.name,
		parentUid: browser.parent,
		notes: browser.notes,
		tags: browser.tags || [],
		cachePath: browser.cachePath,
		createTime: browser.createTime,
		automationScripts: (browser.automationScripts || []).map((s: any) => ({
			name: s.name,
			configs: s.configs ?? null
		})),
		userscriptVersions: browser.userscriptVersions || {},
		status,
		remoteMeta: browser.remoteMeta ?? null
	};
}

export function addBrowser(root: FolderNode, browser: BrowserNode, parentUid?: string): void {
	const parent = findFolder(root, parentUid || browser.parent || root.uid) || root;
	browser.parent = parent.uid;
	parent.children = parent.children || {};
	parent.children[browser.uid] = browser;
}

export function removeBrowser(root: FolderNode, uid: string): BrowserNode | undefined {
	const browser = findBrowser(root, uid);
	if (!browser) return undefined;
	const parent = findFolder(root, browser.parent) || root;
	if (parent.children) delete parent.children[uid];
	return browser;
}

export function uniqueName(root: FolderNode, parentUid: string, base: string): string {
	const folder = findFolder(root, parentUid) || root;
	const names = new Set(Object.values(folder.children || {}).map((n) => n.name));
	if (!names.has(base)) return base;
	let index = 2;
	while (names.has(`${base} (${index})`)) index += 1;
	return `${base} (${index})`;
}

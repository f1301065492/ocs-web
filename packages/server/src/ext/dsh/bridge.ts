import fs from 'fs';
import os from 'os';
import path from 'path';
import axios from 'axios';
import { env } from '../../env';
import { serverStore } from '../../store';
import { createLogger } from '../../util/logger';

const logger = createLogger('dsh-bridge');

/**
 * DSH（DeepSeek Harness）MCP 桥接。
 *
 * 原桌面版与本机 DSH 共享文件系统，直接探 /proc 找 ~/.dsh 就行。改成容器部署后
 * 两个容器各看各的，所以这里只认显式挂载点：宿主机把 DSH 的 ~/.dsh 挂进本容器，
 * 路径由设置页传入（默认 /dsh）。
 *
 * 写的是一段**带起止标记**的受管块，重复执行只替换标记之间的内容，
 * 不会把同一个 MCP server 配出好几份（DSH 遇到重名 serverName 会直接报错）。
 */

export const DSH_MARK_START = '# >>> ocs-mcp (managed by OCS Desktop) >>>';
export const DSH_MARK_END = '# <<< ocs-mcp <<<';
/**
 * 任意来源的受管块起始行。
 *
 * 一键脚本写过不同后缀的起始标记；如果各自只认自己的，两次写入就会留下两份
 * `serverName: ocs`，工具 schema 被注册两遍（白花 token）。清理时一律按前缀匹配。
 */
const DSH_MARK_START_RE = /^# >>> ocs-mcp .*>>>$/;

/** `/ocs` 斜杠命令插件自己的受管块标记 */
const CMD_MARK_START = '# >>> ocs-command (managed by OCS Web) >>>';
const CMD_MARK_END = '# <<< ocs-command <<<';
const CMD_MARK_START_RE = /^# >>> ocs-command .*>>>$/;

/** profile 名只允许安全字符，避免拼接出目录穿越 */
const PROFILE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 需要随配置一起放进 DSH 数据目录的脚本 */
const BRIDGE_ASSETS = ['ocs-mcp-server.mjs', 'ocs-client.mjs'];

export interface DshStatus {
	home: string;
	exists: boolean;
	readable: boolean;
	reason: 'ok' | 'missing' | 'no-profiles' | 'unreadable';
	ocsUser: string;
	profiles: string[];
	configured: string[];
	bridgeDir: string;
	bridgeReady: boolean;
}

export interface DshWriteInput {
	profile: string;
	ocsBase: string;
	apiKey: string;
	certFingerprint?: string;
	dshHome?: string;
	toolset?: 'basic' | 'full';
}

export interface DshWriteResult {
	file: string;
	backup: string;
}

export interface DshConnectionStatus {
	dshRunning: boolean;
	bridgeRunning: boolean;
	bridgePid: number;
}

interface StatKind {
	exists: boolean;
	dir: boolean;
	readable: boolean;
}

export function yamlString(value: string): string {
	return `'${String(value).replace(/'/g, "''")}'`;
}

function currentUser(): string {
	try {
		return os.userInfo().username;
	} catch {
		return 'unknown';
	}
}

/** OCS 容器内看到的 DSH 数据目录 */
export function resolveDshHome(input?: string): string {
	const trimmed = String(input || '').trim();
	if (trimmed) return trimmed;
	const configured = String(serverStore.data?.dsh?.dshHome || '').trim();
	return configured || '/dsh';
}

/** DSH 容器内看到的同一目录，写进配置的脚本路径要用它 */
export function resolveDshHomeInDsh(): string {
	const configured = String(serverStore.data?.dsh?.dshHomeInDsh || '').trim();
	return configured || env.dshHomeInDsh;
}

export function bundledBridgeDir(): string {
	return env.toolsDir;
}

/**
 * DSH 网关的访问口令（`gateway.config.json` 里的 `authToken`）。
 *
 * DSH 网关对 `/api/dsh-im/delivery/messages` 这类接口要求 `Authorization: Bearer <authToken>`，
 * 否则返回 401「未授权，请先登录」。口令就在挂进来的 DSH 目录里，能读到就自动带上；
 * 读不到时允许用 `dsh.gatewayToken` 手工覆盖。
 */
export function readDshAuthToken(): string {
	const override = String(serverStore.data?.dsh?.gatewayToken || '').trim();
	if (override) return override;
	try {
		const raw = fs.readFileSync(path.join(resolveDshHome(), 'gateway.config.json'), 'utf-8');
		const parsed = JSON.parse(raw) as { authToken?: string };
		return String(parsed?.authToken || '').trim();
	} catch {
		return '';
	}
}

/** OCS 把桥接脚本复制到共享目录，DSH 才够得到 */
function installBridgeAssets(home: string): string {
	const targetDir = path.join(home, 'ocs-bridge');
	fs.mkdirSync(targetDir, { recursive: true, mode: 0o755 });
	for (const name of BRIDGE_ASSETS) {
		const src = path.join(env.toolsDir, name);
		if (!fs.existsSync(src)) continue;
		fs.copyFileSync(src, path.join(targetDir, name));
	}
	return targetDir;
}

function bridgeReady(home: string): boolean {
	return fs.existsSync(path.join(env.toolsDir, 'ocs-mcp-server.mjs')) || fs.existsSync(path.join(home, 'ocs-bridge', 'ocs-mcp-server.mjs'));
}

function statKind(target: string): StatKind {
	try {
		const st = fs.statSync(target);
		return { exists: true, dir: st.isDirectory(), readable: true };
	} catch (e: any) {
		if (e && (e.code === 'EACCES' || e.code === 'EPERM')) return { exists: true, dir: false, readable: false };
		return { exists: false, dir: false, readable: false };
	}
}

export function renderManagedBlock(opts: {
	bridgeDir: string;
	ocsBase: string;
	apiKey: string;
	certFingerprint?: string;
	toolset?: 'basic' | 'full';
}): string {
	// 这段配置由 Linux 容器里的 DSH 读取，必须用 POSIX 分隔符
	const scriptPath = path.posix.join(opts.bridgeDir, 'ocs-mcp-server.mjs');
	const lines = [
		DSH_MARK_START,
		'- insert:',
		'    - id: ocs-mcp',
		'      name: "@deepseek-ai/dsh-mcp-client"',
		'      config:',
		'        serverName: ocs',
		'        transport: stdio',
		'        command: node',
		`        args: [${yamlString(scriptPath)}]`,
		`        cwd: ${yamlString(opts.bridgeDir)}`,
		'        env:',
		`          OCS_BASE: ${yamlString(opts.ocsBase)}`,
		`          OCS_API_KEY: ${yamlString(opts.apiKey)}`
	];
	if (opts.certFingerprint) lines.push(`          OCS_CERT_SHA256: ${yamlString(opts.certFingerprint)}`);
	if (opts.toolset === 'basic') lines.push('          OCS_MCP_TOOLSET: "basic"');
	lines.push('        toolCallTimeoutMs: 30000', '        failOnStartupError: false', DSH_MARK_END);
	return `${lines.join('\n')}\n`;
}

/** 去掉任意来源的旧受管块后把新块追加到末尾 */
function upsertMarked(existing: string, startRe: RegExp, endMarker: string, block: string): string {
	const kept: string[] = [];
	let dropping = false;
	for (const line of String(existing || '').split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!dropping && startRe.test(trimmed)) {
			dropping = true;
			continue;
		}
		if (dropping) {
			if (trimmed === endMarker) dropping = false;
			continue;
		}
		kept.push(line);
	}
	while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
	const head = kept.join('\n');
	return head ? `${head}\n${block}` : block;
}

/** 去掉任意来源的旧受管块后把新块追加到末尾 */
export function upsertManagedBlock(existing: string, block: string): string {
	return upsertMarked(existing, DSH_MARK_START_RE, DSH_MARK_END, block);
}

/** `/ocs` 命令插件的配置段，与 MCP 那段互不干扰 */
export function renderOcsCommandBlock(opts: { base: string; apiKey: string; certFingerprint?: string }): string {
	return [
		CMD_MARK_START,
		'- insert:',
		'    - id: ocs-command',
		'      name: ocs-command',
		'      config:',
		`        base: ${yamlString(opts.base)}`,
		`        apiKey: ${yamlString(opts.apiKey)}`,
		`        certFingerprint: ${yamlString(opts.certFingerprint || '')}`,
		CMD_MARK_END
	].join('\n') + '\n';
}

/** 把 ocs-command 插件文件放进 profile 的 node_modules（DSH 按 name 解析） */
export function installOcsCommandPlugin(home: string, profile: string): string {
	const sourceDir = path.join(env.toolsDir, '..', 'dsh-ocs-command');
	const destDir = path.join(home, 'profiles', profile, 'node_modules', 'ocs-command');
	fs.mkdirSync(destDir, { recursive: true, mode: 0o755 });
	for (const file of ['index.js', 'package.json']) {
		const src = path.join(sourceDir, file);
		if (!fs.existsSync(src)) {
			throw Object.assign(new Error(`镜像里缺少 /ocs 命令插件文件：${src}`), { code: 'DSH_CMD_PLUGIN_MISSING' });
		}
		fs.copyFileSync(src, path.join(destDir, file));
	}
	return destDir;
}

function readProfiles(home: string): string[] {
	try {
		return fs
			.readdirSync(path.join(home, 'profiles'), { withFileTypes: true })
			.filter((d) => d.isDirectory() && PROFILE_RE.test(d.name))
			.map((d) => d.name)
			.sort();
	} catch {
		return [];
	}
}

function isConfigured(home: string, profile: string): boolean {
	try {
		const text = fs.readFileSync(path.join(home, 'profiles', profile, 'cordis.patch.yml'), 'utf-8');
		return text.split(/\r?\n/).some((line) => DSH_MARK_START_RE.test(line.trim()));
	} catch {
		return false;
	}
}

/** 容器里没有别的进程可探测，只看挂载点是否可读、有没有 profile */
export function detectDsh(input?: string): DshStatus {
	const home = resolveDshHome(input);
	const probe = statKind(home);
	if (!probe.exists) {
		return {
			home,
			exists: false,
			readable: false,
			reason: 'missing',
			ocsUser: currentUser(),
			profiles: [],
			configured: [],
			bridgeDir: bundledBridgeDir(),
			bridgeReady: bridgeReady(home)
		};
	}
	const profilesProbe = statKind(path.join(home, 'profiles'));
	if (!profilesProbe.exists) {
		return {
			home,
			exists: true,
			readable: true,
			reason: 'no-profiles',
			ocsUser: currentUser(),
			profiles: [],
			configured: [],
			bridgeDir: bundledBridgeDir(),
			bridgeReady: bridgeReady(home)
		};
	}
	const profiles = profilesProbe.readable ? readProfiles(home) : [];
	return {
		home,
		exists: true,
		readable: profilesProbe.readable,
		reason: profilesProbe.readable ? 'ok' : 'unreadable',
		ocsUser: currentUser(),
		profiles,
		configured: profiles.filter((p) => isConfigured(home, p)),
		bridgeDir: bundledBridgeDir(),
		bridgeReady: bridgeReady(home)
	};
}

function stamp(): string {
	return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
}

function uniqueBackup(file: string): string {
	const base = `${file}.bak-${stamp()}`;
	let candidate = base;
	let n = 1;
	while (fs.existsSync(candidate)) candidate = `${base}-${n++}`;
	return candidate;
}

/** 临时文件 + rename：目标文件即使属主是 DSH 的 root，只要目录可写就能替换 */
function writeFileAtomic(target: string, content: string, mode = 0o600): void {
	const tmp = `${target}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, content, { mode });
	try {
		fs.chmodSync(tmp, mode);
	} catch {
		// 忽略
	}
	fs.renameSync(tmp, target);
}

export function writeDshProfile(input: DshWriteInput): DshWriteResult {
	const profile = String(input.profile || '').trim();
	if (!PROFILE_RE.test(profile)) {
		throw Object.assign(new Error('profile 名不合法（只允许字母、数字、下划线、短横线）'), { code: 'DSH_BAD_PROFILE' });
	}
	if (!/^https?:\/\//i.test(String(input.ocsBase || ''))) {
		throw Object.assign(new Error('OCS 地址必须以 http:// 或 https:// 开头'), { code: 'DSH_BAD_BASE' });
	}
	if (!String(input.apiKey || '')) {
		throw Object.assign(new Error('缺少远程 API 密钥'), { code: 'DSH_NO_KEY' });
	}

	const home = resolveDshHome(input.dshHome);
	const file = path.join(home, 'profiles', profile, 'cordis.patch.yml');
	if (!fs.existsSync(file)) {
		throw Object.assign(new Error(`找不到 ${file}，请确认 profile 名是否正确、目录是否已挂载`), { code: 'DSH_NO_PROFILE' });
	}

	installBridgeAssets(home);
	const block = renderManagedBlock({
		// 写给 DSH 看，必须是它容器里的路径
		bridgeDir: path.posix.join(resolveDshHomeInDsh(), 'ocs-bridge'),
		ocsBase: String(input.ocsBase),
		apiKey: String(input.apiKey),
		certFingerprint: input.certFingerprint ? String(input.certFingerprint) : undefined,
		toolset: input.toolset
	});

	let existing = '';
	try {
		existing = fs.readFileSync(file, 'utf-8');
	} catch (e: any) {
		throw Object.assign(new Error(`读取配置失败：${e?.message || e}`), { code: 'DSH_READ_FAILED' });
	}

	const backup = uniqueBackup(file);
	fs.copyFileSync(file, backup);
	try {
		// `/ocs` 斜杠命令插件：文件放进 profile 的 node_modules，配置另写一段受管块
		installOcsCommandPlugin(home, profile);
		const withMcp = upsertManagedBlock(existing, block);
		const cmdBlock = renderOcsCommandBlock({
			base: String(input.ocsBase),
			apiKey: String(input.apiKey),
			certFingerprint: input.certFingerprint ? String(input.certFingerprint) : undefined
		});
		writeFileAtomic(file, upsertMarked(withMcp, CMD_MARK_START_RE, CMD_MARK_END, cmdBlock));
	} catch (e: any) {
		fs.copyFileSync(backup, file);
		throw Object.assign(new Error(`写入配置失败，已回滚：${e?.message || e}`), { code: 'DSH_WRITE_FAILED' });
	}
	logger.info(`已写入 DSH MCP 配置：${file}`);
	return { file, backup };
}

/**
 * 容器里没有 /proc 视图，也不做 pkexec 提权。
 * 目录属主需要宿主机上调整，这里只把该跑的命令告诉用户。
 */
export function grantDshAccess(input?: { dshHome?: string }): { ok: boolean; command?: string; message?: string } {
	const home = resolveDshHome(input?.dshHome);
	return {
		ok: false,
		command: `chown -R 1001:1001 ${home} && chmod -R u+rwX ${home}`,
		message: `容器内无法修改其他容器的目录属主。请在宿主机（iStoreOS）上执行：chown -R 1001:1001 <宿主机上的 DSH 数据目录>`
	};
}

/** DSH 网关探活；MCP 桥接进程跑在 DSH 容器里，这里看不到，恒为 false */
export async function detectDshConnection(): Promise<DshConnectionStatus> {
	const base = String(serverStore.data?.dsh?.gatewayUrl || env.dshGateway).replace(/\/+$/, '');
	try {
		await axios.get(`${base}/healthz`, { timeout: 3000, validateStatus: () => true });
		return { dshRunning: true, bridgeRunning: false, bridgePid: 0 };
	} catch {
		return { dshRunning: false, bridgeRunning: false, bridgePid: 0 };
	}
}

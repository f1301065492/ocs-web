import { spawn, execFile, type ChildProcess, type SpawnOptions } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import defaultsDeep from 'lodash/defaultsDeep';
import { serverStore } from '../store';
import { paths } from '../store/paths';
import { createLogger } from '../util/logger';
import { getRemoteApiStatus } from '../remote-api';
import { getRemoteApiConfig } from '../remote-api/config';

/**
 * SSH 反向隧道（扩展功能）。
 *
 * 场景：OCS Web 跑在没有公网 IP 的内网设备上，远程 API 只能被局域网访问。
 * 这里由本机主动连到一台有公网 IP 的 VPS，用 `ssh -R` 把远程 API 端口映射到
 * VPS 的回环地址上。加 `127.0.0.1` 前缀后 VPS 只监听回环，公网碰不到，
 * 也不需要 VPS 开 GatewayPorts。
 *
 * 为什么调系统 ssh 而不是 ssh2：界面里的 sshPath 配置项和 keyIssue 文案都
 * 直接引用 OpenSSH 的报错原文，原设计就是走二进制。
 */

const logger = createLogger('ssh-tunnel');

export type SshTunnelState = 'disabled' | 'incomplete' | 'need_host_key' | 'connecting' | 'running' | 'failed';

export interface SshTunnelConfig {
	enabled: boolean;
	host: string;
	port: number;
	user: string;
	sshPath: string;
	keyPath: string;
	confirmedFingerprint: string;
}

export interface SshTunnelStatus {
	config: SshTunnelConfig;
	state: SshTunnelState;
	stateText: string;
	lastError: string | null;
	publicKey: string | null;
	publicKeyFingerprint: string | null;
	keyIssue: string | null;
	keyPath: string;
	remotePort: number;
	uptimeMs: number;
}

const DEFAULT_CONFIG: SshTunnelConfig = {
	enabled: false,
	host: '',
	port: 22,
	user: '',
	sshPath: 'ssh',
	keyPath: paths.sshTunnelKey,
	confirmedFingerprint: ''
};

/** RPC 可以改的字段。keyPath / sshPath 不允许外部改——否则等于允许写任意文件、执行任意二进制 */
const EDITABLE_KEYS = ['enabled', 'host', 'port', 'user'] as const;

const STATE_TEXT: Record<SshTunnelState, string> = {
	disabled: '未启用',
	incomplete: '待填写 VPS 地址与用户名',
	need_host_key: '待确认 VPS 主机指纹',
	connecting: '连接中',
	running: '运行中',
	failed: '连接失败'
};

/** 远端绑定端口与本地端口一致：都取当前生效的远程 API 端口 */
const RETRY_DELAYS = [3_000, 10_000, 30_000, 60_000, 120_000];
const MAX_RETRIES = RETRY_DELAYS.length;
const RUNNING_QUIET_MS = 10_000;
/** 连接稳定运行超过这个时长，断线后重新给满重试预算 */
const STABLE_CONNECTION_MS = 60_000;
const STDERR_TAIL_LINES = 30;

// ---------------------------------------------------------------------------
// 可注入的执行依赖（测试用）
// ---------------------------------------------------------------------------

type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
type RunFn = (file: string, args: string[], timeoutMs?: number) => Promise<{ stdout: string; stderr: string }>;

function runCommand(file: string, args: string[], timeoutMs = 15_000): Promise<{ stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
			if (err) {
				reject(Object.assign(err, { stdout: String(stdout || ''), stderr: String(stderr || '') }));
				return;
			}
			resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
		});
	});
}

let spawnImpl: SpawnFn = spawn;
let runImpl: RunFn = runCommand;

export function __setExecDeps(deps: { spawn?: SpawnFn; run?: RunFn }): void {
	if (deps.spawn) spawnImpl = deps.spawn;
	if (deps.run) runImpl = deps.run;
}

// ---------------------------------------------------------------------------
// 运行时状态
// ---------------------------------------------------------------------------

let child: ChildProcess | null = null;
/** 每次启停递增，用来作废过期的重试和旧进程的回调 */
let generation = 0;
let currentState: SshTunnelState = 'disabled';
let lastError: string | null = null;
/** 当前连接的启动时间与远端端口快照，不从配置实时推导 */
let runningSince = 0;
let activeRemotePort = 0;
let retryCount = 0;
let retryTimer: NodeJS.Timeout | null = null;
let quietTimer: NodeJS.Timeout | null = null;
let stderrTail: string[] = [];
/** 最近一次扫描结果，确认时用来比对 */
let lastScan: { fingerprint: string; line: string } | null = null;

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export function getSshTunnelConfig(): SshTunnelConfig {
	return defaultsDeep({}, serverStore.data.sshTunnel ?? {}, DEFAULT_CONFIG) as SshTunnelConfig;
}

function saveConfig(next: SshTunnelConfig): void {
	serverStore.data.sshTunnel = next;
	serverStore.persistDebounced();
}

// ---------------------------------------------------------------------------
// 纯函数：校验、解析、指纹
// ---------------------------------------------------------------------------

/** host 以 `-` 开头会被 ssh 当成选项，必须挡掉 */
export function isValidHost(host: string): boolean {
	if (!host || host.length > 253 || host.startsWith('-')) return false;
	return /^[A-Za-z0-9._:-]+$/.test(host);
}

export function isValidUser(user: string): boolean {
	if (!user || user.length > 64 || user.startsWith('-')) return false;
	return /^[A-Za-z0-9._-]+$/.test(user);
}

export function normalizePort(value: unknown): number | null {
	const port = typeof value === 'number' ? value : Number(value);
	if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
	return port;
}

/** known_hosts 里非 22 端口的键是 `[host]:port` 形式，写成 host 会导致指纹校验永远失败 */
export function hostKeyName(host: string, port: number): string {
	return port === 22 ? host : `[${host}]:${port}`;
}

/** 与 ssh-keygen -lf 的输出一致：SHA256: + base64(sha256(blob))，去掉末尾的 = */
export function fingerprintOfBlob(blobBase64: string): string {
	const digest = crypto.createHash('sha256').update(Buffer.from(blobBase64, 'base64')).digest('base64');
	return `SHA256:${digest.replace(/=+$/, '')}`;
}

export interface ParsedKey {
	keyType: string;
	blob: string;
	fingerprint: string;
	line: string;
}

/**
 * 解析 ssh-keyscan 的输出。
 * 同一个主机名可能解析出多个地址，若指纹不一致说明可能有中间人，直接报错。
 */
export function parseKeyscanOutput(output: string): ParsedKey[] {
	const byType = new Map<string, ParsedKey>();
	for (const raw of output.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || line.startsWith('#')) continue;
		const parts = line.split(/\s+/);
		if (parts.length < 3) continue;
		const keyType = parts[1];
		const blob = parts[2];
		const fingerprint = fingerprintOfBlob(blob);
		const existing = byType.get(keyType);
		if (existing && existing.fingerprint !== fingerprint) {
			throw Object.assign(new Error(`主机返回了多把不同的 ${keyType} 密钥，可能被中间人劫持，已拒绝`), { code: 'SSH_KEY_CONFLICT' });
		}
		if (!existing) byType.set(keyType, { keyType, blob, fingerprint, line: `${parts[0]} ${keyType} ${blob}` });
	}
	const order = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ssh-rsa'];
	const list = [...byType.values()];
	list.sort((a, b) => {
		const ia = order.indexOf(a.keyType);
		const ib = order.indexOf(b.keyType);
		return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
	});
	return list;
}

/** 只取公钥的 base64 主体，忽略注释差异 */
export function keyBodyOf(publicKeyLine: string): string {
	const parts = String(publicKeyLine || '').trim().split(/\s+/);
	return parts.length >= 2 ? parts[1] : '';
}

/** 这些错误重试没有意义，会一直失败 */
export function isPermanentError(text: string): boolean {
	return /Permission denied|Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No supported authentication|Too many authentication failures|not found|No such file/i.test(
		text
	);
}

// ---------------------------------------------------------------------------
// 密钥
// ---------------------------------------------------------------------------

function ensureTunnelDir(): void {
	fs.mkdirSync(paths.sshTunnel, { recursive: true, mode: 0o700 });
}

async function readPublicKey(config: SshTunnelConfig): Promise<string | null> {
	if (!fs.existsSync(config.keyPath)) return null;
	try {
		const { stdout } = await runImpl(keygenPath(config), ['-y', '-f', config.keyPath], 10_000);
		const line = stdout.trim();
		return line || null;
	} catch {
		return null;
	}
}

/** ssh-keygen 与 ssh 通常在同一目录；sshPath 是绝对路径时按同目录推导 */
function keygenPath(config: SshTunnelConfig): string {
	if (config.sshPath && config.sshPath !== 'ssh' && config.sshPath.includes('/')) {
		const dir = config.sshPath.slice(0, config.sshPath.lastIndexOf('/') + 1);
		return `${dir}ssh-keygen`;
	}
	return 'ssh-keygen';
}

async function readPublicKeyFile(config: SshTunnelConfig): Promise<string | null> {
	try {
		const text = fs.readFileSync(`${config.keyPath}.pub`, 'utf-8').trim();
		return text || null;
	} catch {
		return null;
	}
}

/**
 * 检测密钥文件问题。
 * `ssh` 在这种状态下报的是 `identity_sign: private key ... contents do not match public`，
 * 一条完全看不出该改哪里的错误，所以要提前在这里指出来。
 */
async function detectKeyIssue(config: SshTunnelConfig): Promise<string | null> {
	const derived = await readPublicKey(config);
	if (!derived) {
		if (fs.existsSync(config.keyPath)) return '私钥无法读取，可能已损坏或权限不对（应为 0600）';
		return null;
	}
	const stored = await readPublicKeyFile(config);
	if (!stored) return null;
	if (keyBodyOf(derived) !== keyBodyOf(stored)) {
		return '本机私钥与公钥文件不匹配（私钥和 .pub 里的公钥不是同一对），请点「重新生成」';
	}
	return null;
}

export async function generateKey(force: boolean): Promise<SshTunnelStatus> {
	const config = getSshTunnelConfig();
	ensureTunnelDir();
	if (fs.existsSync(config.keyPath) && !force) return getStatusAsync();

	for (const file of [config.keyPath, `${config.keyPath}.pub`]) {
		try {
			fs.rmSync(file, { force: true });
		} catch {
			// 忽略
		}
	}
	try {
		await runImpl(keygenPath(config), ['-t', 'ed25519', '-N', '', '-C', 'ocs-web-tunnel', '-f', config.keyPath], 20_000);
		fs.chmodSync(config.keyPath, 0o600);
		try {
			fs.chmodSync(`${config.keyPath}.pub`, 0o644);
		} catch {
			// 忽略
		}
		logger.info('已生成 SSH 隧道专用密钥');
	} catch (e: any) {
		throw Object.assign(new Error(`生成密钥失败：${e?.stderr || e?.message || e}`), { code: 'SSH_KEYGEN_FAILED' });
	}
	return getStatusAsync();
}

// ---------------------------------------------------------------------------
// 主机指纹
// ---------------------------------------------------------------------------

function knownHostsLines(config: SshTunnelConfig): string[] {
	try {
		return fs.readFileSync(paths.sshTunnelKnownHosts, 'utf-8').split(/\r?\n/);
	} catch {
		return [];
	}
}

/** 删掉该 host[:port] 已有的记录（换 IP、换端口、VPS 重装后都要先清） */
function dropKnownHostEntry(config: SshTunnelConfig): void {
	const key = hostKeyName(config.host, config.port);
	const lines = knownHostsLines(config).filter((line) => {
		const trimmed = line.trim();
		if (!trimmed) return false;
		return trimmed.split(/\s+/)[0] !== key;
	});
	try {
		fs.writeFileSync(paths.sshTunnelKnownHosts, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 });
	} catch {
		// 忽略
	}
}

async function scan(config: SshTunnelConfig): Promise<ParsedKey> {
	if (!isValidHost(config.host)) throw Object.assign(new Error('VPS 地址格式不合法'), { code: 'SSH_BAD_HOST' });
	let stdout = '';
	try {
		const result = await runImpl('ssh-keyscan', ['-p', String(config.port), '-T', '10', config.host], 25_000);
		stdout = result.stdout;
	} catch (e: any) {
		stdout = String(e?.stdout || '');
		if (!stdout.trim()) {
			throw Object.assign(new Error(`获取主机指纹失败：${e?.stderr || e?.message || e}`), { code: 'SSH_KEYSCAN_FAILED' });
		}
	}
	const keys = parseKeyscanOutput(stdout);
	if (!keys.length) {
		throw Object.assign(new Error('没有得到任何主机密钥，检查地址与端口是否正确、VPS 是否可达'), { code: 'SSH_KEYSCAN_EMPTY' });
	}
	return keys[0];
}

export async function scanHostKey(): Promise<{ fingerprint: string }> {
	const config = getSshTunnelConfig();
	if (!config.host) throw Object.assign(new Error('请先填写 VPS 地址'), { code: 'SSH_BAD_HOST' });
	const key = await scan(config);
	lastScan = { fingerprint: key.fingerprint, line: key.line };
	return { fingerprint: key.fingerprint };
}

export async function confirmHostKey(): Promise<SshTunnelStatus> {
	const config = getSshTunnelConfig();
	const key = await scan(config);
	if (lastScan && lastScan.fingerprint !== key.fingerprint) {
		throw Object.assign(new Error('主机指纹与刚才扫描到的不一致，已拒绝写入，请重新扫描核对'), { code: 'SSH_KEY_CHANGED' });
	}
	dropKnownHostEntry(config);
	const existing = knownHostsLines(config).filter((line) => line.trim());
	existing.push(key.line);
	ensureTunnelDir();
	fs.writeFileSync(paths.sshTunnelKnownHosts, `${existing.join('\n')}\n`, { mode: 0o600 });

	const next = { ...config, confirmedFingerprint: key.fingerprint };
	saveConfig(next);
	lastScan = null;
	logger.info(`已确认 VPS 主机指纹 ${key.fingerprint}`);
	return restart();
}

// ---------------------------------------------------------------------------
// 连接
// ---------------------------------------------------------------------------

function stopChild(force = false): Promise<void> {
	const current = child;
	child = null;
	if (!current || current.exitCode !== null) return Promise.resolve();
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			try {
				current.kill('SIGKILL');
			} catch {
				// 已退出
			}
			resolve();
		}, force ? 0 : 5_000);
		current.once('exit', done);
		try {
			current.kill(force ? 'SIGKILL' : 'SIGTERM');
		} catch {
			done();
		}
	});
}

function clearTimers(): void {
	if (retryTimer) {
		clearTimeout(retryTimer);
		retryTimer = null;
	}
	if (quietTimer) {
		clearTimeout(quietTimer);
		quietTimer = null;
	}
}

function buildArgs(config: SshTunnelConfig, apiPort: number): string[] {
	return [
		'-N',
		'-T',
		'-v',
		// 不读 /data/.ssh/config：HOME 在数据卷里，属用户可写空间
		'-F',
		'/dev/null',
		'-o',
		'BatchMode=yes',
		// 只用指定密钥，避免默认密钥把 MaxAuthTries 耗光
		'-o',
		'IdentitiesOnly=yes',
		'-o',
		'StrictHostKeyChecking=yes',
		'-o',
		`UserKnownHostsFile=${paths.sshTunnelKnownHosts}`,
		// 关键：否则系统 known_hosts 里的记录能直接满足 StrictHostKeyChecking，
		// 绕过用户在界面上手动核对过的指纹
		'-o',
		'GlobalKnownHostsFile=/dev/null',
		'-o',
		'UpdateHostKeys=no',
		'-o',
		'ExitOnForwardFailure=yes',
		'-o',
		'ControlMaster=no',
		'-o',
		'ControlPath=none',
		'-o',
		'ConnectionAttempts=1',
		'-o',
		'ConnectTimeout=15',
		'-o',
		'ServerAliveInterval=30',
		'-o',
		'ServerAliveCountMax=3',
		'-i',
		config.keyPath,
		'-p',
		String(config.port),
		'-R',
		`127.0.0.1:${apiPort}:127.0.0.1:${apiPort}`,
		`${config.user}@${config.host}`
	];
}

function spawnTunnel(config: SshTunnelConfig, apiPort: number): void {
	const myGeneration = generation;
	stderrTail = [];
	currentState = 'connecting';
	lastError = null;

	let proc: ChildProcess;
	try {
		proc = spawnImpl(config.sshPath, buildArgs(config, apiPort), { stdio: ['ignore', 'pipe', 'pipe'] });
	} catch (e: any) {
		currentState = 'failed';
		lastError = `无法启动 ssh：${e?.message || e}`;
		return;
	}
	child = proc;
	activeRemotePort = apiPort;
	runningSince = 0;

	const onData = (chunk: Buffer, isError: boolean) => {
		const text = chunk.toString();
		for (const raw of text.split(/\r?\n/)) {
			const line = raw.trim();
			if (!line) continue;
			stderrTail.push(line);
			if (stderrTail.length > STDERR_TAIL_LINES) stderrTail.shift();
			if (!isError && /remote forward success/i.test(line) && currentState === 'connecting') {
				promoteToRunning(myGeneration);
			}
		}
	};
	// ssh -v 把调试信息写在 stderr，stdout 基本不会有内容
	proc.stderr?.on('data', (chunk: Buffer) => onData(chunk, false));
	proc.stdout?.on('data', (chunk: Buffer) => onData(chunk, true));

	proc.once('error', (err: any) => {
		if (myGeneration !== generation) return;
		currentState = 'failed';
		lastError = err?.code === 'ENOENT' ? `找不到 ssh 命令（${config.sshPath}）` : String(err?.message || err);
		child = null;
	});

	proc.once('exit', (code: number | null, signal: string | null) => {
		if (myGeneration !== generation) return;
		if (quietTimer) {
			clearTimeout(quietTimer);
			quietTimer = null;
		}
		child = null;
		const upMs = runningSince ? Date.now() - runningSince : 0;
		runningSince = 0;
		// 稳定跑过一段时间的连接断掉，重新给满重试预算；否则连上就断会很快耗尽
		if (upMs > STABLE_CONNECTION_MS) retryCount = 0;
		if (currentState === 'failed' && lastError) return;
		currentState = 'failed';
		const detail = stderrTail.slice(-5).join('\n');
		lastError = detail || `ssh 已退出（code=${code ?? '-'} signal=${signal ?? '-'}）`;
		logger.warn(`SSH 隧道断开：${lastError.split('\n').slice(-1)[0]}`);
		scheduleRetry();
	});

	// 兜底：较慢的线路 KEX 可能超过几秒，安静一段时间后仍存活就算连上
	quietTimer = setTimeout(() => {
		if (myGeneration === generation && currentState === 'connecting' && child) promoteToRunning(myGeneration);
	}, RUNNING_QUIET_MS);
	quietTimer.unref?.();
}

function promoteToRunning(myGeneration: number): void {
	if (myGeneration !== generation) return;
	if (currentState !== 'connecting') return;
	currentState = 'running';
	runningSince = Date.now();
	logger.info(`SSH 隧道已建立，映射 VPS 127.0.0.1:${activeRemotePort}`);
}

function scheduleRetry(): void {
	const config = getSshTunnelConfig();
	if (!config.enabled) return;
	if (retryCount >= MAX_RETRIES) {
		logger.warn('SSH 隧道重试次数已用完，等待手动重连');
		return;
	}
	if (isPermanentError(lastError || '')) {
		logger.warn('SSH 隧道遇到不可恢复的错误，不再自动重试');
		return;
	}
	const delay = RETRY_DELAYS[retryCount];
	retryCount += 1;
	const myGeneration = generation;
	retryTimer = setTimeout(() => {
		retryTimer = null;
		if (myGeneration !== generation) return;
		const latest = getSshTunnelConfig();
		if (!latest.enabled) return;
		if (!getRemoteApiStatus().listening) return;
		spawnTunnel(latest, getRemoteApiConfig().port);
	}, delay);
	retryTimer.unref?.();
}

async function start(): Promise<void> {
	clearTimers();
	generation += 1;
	await stopChild();

	const config = getSshTunnelConfig();
	if (!config.enabled) {
		currentState = 'disabled';
		lastError = null;
		return;
	}
	if (!config.host || !config.user) {
		currentState = 'incomplete';
		lastError = null;
		return;
	}
	if (!config.confirmedFingerprint) {
		currentState = 'need_host_key';
		lastError = null;
		return;
	}
	if (!fs.existsSync(paths.sshTunnelKnownHosts)) {
		currentState = 'need_host_key';
		lastError = 'known_hosts 不存在，请重新扫描并确认主机指纹';
		return;
	}
	if (!fs.existsSync(config.keyPath)) {
		currentState = 'incomplete';
		lastError = '还没有生成密钥，请先点「生成密钥」';
		return;
	}
	const apiStatus = getRemoteApiStatus();
	if (!apiStatus.listening) {
		currentState = 'failed';
		lastError = '远程 API 未在监听，隧道连上也没有服务可转发。请先在上方开启远程 API';
		return;
	}
	spawnTunnel(config, getRemoteApiConfig().port);
}

export async function restart(): Promise<SshTunnelStatus> {
	retryCount = 0;
	lastError = null;
	await start();
	return getStatusAsync();
}

export async function startIfEnabled(): Promise<void> {
	try {
		await start();
	} catch (e) {
		logger.error('启动 SSH 隧道失败', e);
	}
}

export async function stop(): Promise<void> {
	clearTimers();
	generation += 1;
	await stopChild();
	currentState = 'disabled';
	runningSince = 0;
}

/** 远程 API 端口或开关变化后调用 */
export async function onRemoteApiChanged(): Promise<void> {
	const config = getSshTunnelConfig();
	if (!config.enabled) {
		await stop();
		return;
	}
	await restart();
}

// ---------------------------------------------------------------------------
// 配置更新
// ---------------------------------------------------------------------------

export async function updateConfig(patch: Record<string, unknown>): Promise<SshTunnelStatus> {
	const config = getSshTunnelConfig();
	const next: SshTunnelConfig = { ...config };

	for (const key of EDITABLE_KEYS) {
		if (!(key in (patch || {}))) continue;
		const value = patch[key];
		if (key === 'enabled') {
			next.enabled = Boolean(value);
		} else if (key === 'port') {
			const port = normalizePort(value);
			if (port === null) throw Object.assign(new Error('SSH 端口必须是 1-65535 的整数'), { code: 'SSH_BAD_PORT' });
			next.port = port;
		} else if (key === 'host') {
			next.host = String(value || '').trim();
			if (next.host && !isValidHost(next.host)) {
				throw Object.assign(new Error('VPS 地址只能是 IP 或域名'), { code: 'SSH_BAD_HOST' });
			}
		} else if (key === 'user') {
			next.user = String(value || '').trim();
			if (next.user && !isValidUser(next.user)) {
				throw Object.assign(new Error('用户名只能包含字母、数字、点、下划线、短横线'), { code: 'SSH_BAD_USER' });
			}
		}
	}

	const destinationChanged = next.host !== config.host || next.port !== config.port;
	if (destinationChanged) {
		// 换了目标就必须重新核对指纹，否则会拿旧指纹去校验新主机
		next.confirmedFingerprint = '';
		lastScan = null;
		dropKnownHostEntry(config);
		if (next.host && next.port) dropKnownHostEntry(next);
	}

	saveConfig(next);

	// 地址类字段是逐个填的，界面上约定「改地址/端口/用户名只保存不重连，
	// 需点重新连接才生效」，所以这里不主动重启，避免填写途中刷出一堆连接错误。
	return getStatusAsync();
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

export async function getStatusAsync(): Promise<SshTunnelStatus> {
	const config = getSshTunnelConfig();
	const publicKey = await readPublicKey(config);
	return {
		config,
		state: currentState,
		stateText: STATE_TEXT[currentState],
		lastError,
		publicKey,
		publicKeyFingerprint: publicKey ? fingerprintOfBlob(keyBodyOf(publicKey)) : null,
		keyIssue: await detectKeyIssue(config),
		keyPath: config.keyPath,
		remotePort: activeRemotePort || getRemoteApiConfig().port,
		uptimeMs: currentState === 'running' && runningSince ? Date.now() - runningSince : 0
	};
}

process.on('exit', () => {
	if (child) {
		try {
			child.kill('SIGKILL');
		} catch {
			// 已退出
		}
	}
});

// path 用于未来扩展日志落盘，保留引用避免 lint 报未使用

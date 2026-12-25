import { spawn, type ChildProcess } from 'child_process';
import type { Readable } from 'stream';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { env } from '../../env';
import { serverStore } from '../../store';
import { createLogger } from '../../util/logger';
import { readDshAuthToken } from './bridge';

const logger = createLogger('dsh-notify');

/**
 * 主动通知（OCS → DSH）。
 *
 * 填好 Bot ID / 目标 ID 后拉起 `ocs-watch.mjs --loop --deliver parent`，
 * 轮询 OCS 的日志与状态变化，经 DSH 的 IM 投递接口直接发到聊天——不经过模型，零 token。
 * watcher 以 parent 模式把结构化通知打到 stdout，由本进程统一去重和投递，
 * 这样实时推送（浏览器日志）和轮询两条链路共用一张去重表。
 */

const MAX_LOG_LINES = 60;
const MIN_INTERVAL_SEC = 5;
const MAX_INTERVAL_SEC = 3600;
/** Bot/目标 ID 只允许非空白字符，避免拼进环境变量时出现奇怪内容 */
const ID_RE = /^\S{1,200}$/;

/**
 * 实时推送用的关键字（与 ocs-watch 的默认规则保持一致）。
 *
 * 用户 2026-12-13 定的范围：启动、关闭、课程全部播放完毕、验证码，
 * 外加「需要人工干预」事件（人工提示、人脸识别、滑块、扫码、刷新重试、
 * 视频加载失败、脚本暂停、习惯分弹窗）——手动操作引导类不推。
 * 登录结果、通用错误/失败、任务点/章节完成等仍一律不推。
 * 浏览器的状态切换不在这里过滤——每条状态变化都推（见 watcher 的 inspect()）。
 */
const REALTIME_PATTERNS = [
	/验证码/,
	/全部播放完毕/,
	/需要人工|人工处理|人工输入/,
	/人脸识别|滑块|扫码/,
	// 点选式安全验证（易盾/极验类）：文案常是「请完成安全验证」「请点击黄色数字2」
	/安全验证/,
	/点选|点击.{0,16}(?:数字|正向|反向|倒立|小写|大写|字母|文字|汉字|图案|图标)/,
	/保障您的学习安全/,
	/请刷新重试|请刷新页面重试|刷新界面重试/,
	/视频加载失败/,
	/脚本暂停|习惯分弹窗/
];

/** 永远不推送的提示（即使题面/文本同时命中了其他关键词） */
const NEVER_PUSH_PATTERNS = [/正在搜题/];

export function isIgnoredNotifyLine(line: string): boolean {
	return NEVER_PUSH_PATTERNS.some((re) => re.test(String(line || '')));
}

/**
 * 实时推送与轮询共用一份「最近推送过」的记录。
 * 两条链路可能在同一秒内看到同一行，只有本进程能同时看到两边。
 */
const DEDUPE_TTL_MS = 30_000;
const recentPushes = new Map<string, number>();

export interface DshNotifyInput {
	/** OCS 远程 API 地址，如 https://192.168.1.2:15320 */
	ocsBase: string;
	apiKey: string;
	certFingerprint?: string;
	botId: string;
	targetId: string;
	/** 投递接口地址，留空用 DSH 网关默认地址 */
	deliveryUrl?: string;
	intervalSec?: number;
}

export interface DshNotifyStatus {
	running: boolean;
	pid: number;
	startedAt: number;
	log: string[];
}

export interface DshNotifyEntry {
	/** 浏览器标签，如「测试 [c026de85]」；状态/连接类消息可为空 */
	name: string;
	line: string;
}

let activeConfig: DshNotifyInput | null = null;
let child: ChildProcess | null = null;
let startedAt = 0;
let logLines: string[] = [];

function defaultDeliveryUrl(): string {
	const gateway = String(serverStore.data?.dsh?.gatewayUrl || env.dshGateway).replace(/\/+$/, '');
	return `${gateway}/api/dsh-im/delivery/messages`;
}

function pushLine(line: string) {
	const text = String(line).trim();
	if (!text) return;
	const now = new Date();
	const pad = (value: number) => String(value).padStart(2, '0');
	const stamped = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())} ${text}`;
	logLines.push(stamped);
	if (logLines.length > MAX_LOG_LINES) logLines = logLines.slice(-MAX_LOG_LINES);
}

function attachLines(stream: Readable | null, prefix = '') {
	if (!stream) return;
	let buffer = '';
	stream.on('data', (chunk: Buffer | string) => {
		buffer += chunk.toString();
		const parts = buffer.split(/\r?\n/);
		buffer = parts.pop() || '';
		for (const part of parts) {
			if (part.startsWith('OCS_NOTIFY ')) {
				handleWatcherNotify(part.slice('OCS_NOTIFY '.length));
				continue;
			}
			pushLine(prefix + part);
		}
	});
}

export function dshNotifyStatus(): DshNotifyStatus {
	return { running: Boolean(child), pid: child?.pid || 0, startedAt, log: logLines.slice(-12) };
}

function validate(input: DshNotifyInput): DshNotifyInput {
	const ocsBase = String(input?.ocsBase || '').trim();
	if (!/^https:\/\//i.test(ocsBase)) throw new Error('OCS 地址必须以 https:// 开头');
	const apiKey = String(input?.apiKey || '').trim();
	if (!apiKey) throw new Error('缺少 API 密钥（远程 API 里生成的那串）');
	const botId = String(input?.botId || '').trim();
	const targetId = String(input?.targetId || '').trim();
	if (!ID_RE.test(botId) || !ID_RE.test(targetId)) {
		throw new Error('Bot ID / 目标 ID 不能为空，且不能包含空白字符');
	}
	const rawInterval = Number(input?.intervalSec ?? 60);
	if (!Number.isInteger(rawInterval) || rawInterval < MIN_INTERVAL_SEC || rawInterval > MAX_INTERVAL_SEC) {
		throw new Error(`轮询间隔必须是 ${MIN_INTERVAL_SEC}–${MAX_INTERVAL_SEC} 秒之间的整数`);
	}
	const deliveryUrl = String(input?.deliveryUrl || '').trim();
	if (deliveryUrl && !/^https?:\/\//i.test(deliveryUrl)) throw new Error('投递地址必须以 http(s):// 开头');
	return {
		ocsBase,
		apiKey,
		certFingerprint: String(input?.certFingerprint || '').trim(),
		botId,
		targetId,
		deliveryUrl,
		intervalSec: rawInterval
	};
}

/** 最近窗口内是否已推送过同一个键 */
export function shouldPush(key: string): boolean {
	const now = Date.now();
	const previous = recentPushes.get(key);
	if (previous !== undefined && now - previous < DEDUPE_TTL_MS) return false;
	recentPushes.set(key, now);
	if (recentPushes.size > 500) {
		for (const [item, ts] of recentPushes) {
			if (now - ts > DEDUPE_TTL_MS) recentPushes.delete(item);
		}
	}
	return true;
}

/** DSH 网关要求 Bearer 认证码，否则投递接口返回 401 */
function deliveryHeaders(): Record<string, string> {
	const token = readDshAuthToken();
	return token ? { Authorization: `Bearer ${token}` } : {};
}

async function postDelivery(cfg: DshNotifyInput, text: string): Promise<void> {
	await axios.post(
		cfg.deliveryUrl || defaultDeliveryUrl(),
		{ botId: cfg.botId, targetId: cfg.targetId, text, format: 'plain' },
		{ timeout: 8000, headers: deliveryHeaders() }
	);
}

/** 状态机 → 中文（兼容旧 watcher 传来的英文状态） */
const STATUS_CN: Record<string, string> = {
	launched: '运行中',
	launching: '启动中',
	closed: '已关闭',
	closing: '关闭中',
	orphaned: '失联'
};

/**
 * 状态文案归一化：把各种状态切换压成「启动 / 关闭」两类。
 * 用户口径（2026-12-13）：含中间态，launching/launched → 启动；closing/closed → 关闭；
 * orphaned（失联）不算启动/关闭，保持原样（watcher 里也用同一套规则）。
 */
function normalizeStatusLine(line: string): string {
	const match = /^状态：(.+?)\s*→\s*(.+)$/.exec(line.trim());
	if (!match) return line;
	const classify = (raw: string): string => {
		const status = STATUS_CN[raw.trim()] || raw.trim();
		if (status === '启动中' || status === '运行中') return '启动';
		if (status === '关闭中' || status === '已关闭') return '关闭';
		return status;
	};
	return `状态：${classify(match[1])} → ${classify(match[2])}`;
}

/** 终端颜色控制符（用 fromCharCode 构造，避免 no-control-regex） */
const ANSI_PATTERN = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

function cleanNotifyLine(line: string): string {
	const text = String(line || '')
		.replace(ANSI_PATTERN, '')
		.trim();
	const status = /^状态：([A-Za-z_-]+)\s*→\s*([A-Za-z_-]+)$/.exec(text);
	if (status) {
		const from = STATUS_CN[status[1].toLowerCase()] || status[1];
		const to = STATUS_CN[status[2].toLowerCase()] || status[2];
		return `状态：${from} → ${to}`;
	}
	return text;
}

/** 去掉推送里的 UI 杂音并统一格式（同一消息的不同组件形式归一到同一文本） */
function normalizeNotifyText(line: string): string {
	let text = String(line || '')
		.replace(ANSI_PATTERN, '')
		.replace(/\s+/g, ' ')
		.trim();
	text = text.replace(/[​-‍﻿]/g, '');
	// 前缀顺序不固定，循环剥到稳定为止；时间戳不同会让同一内容各推一次
	let stripped = true;
	while (stripped) {
		stripped = false;
		const before = text;
		text = text
			.replace(/^\d{1,2}:\d{2}(?::\d{2})?\s*/, '')
			.replace(/^\[(?:信息|错误|警告|INFO|WARN|ERROR)\]:?\s*/i, '')
			.replace(/^\[页面通知\]\s*/, '')
			.replace(/^弹窗来自[:：]?\s*OCS\s*[\d.]+\s*/i, '')
			.replace(/^提示\s*/, '');
		const wrapped = /^message success\s*\{\s*content:\s*(.*?)\s*\}$/i.exec(text);
		if (wrapped) text = wrapped[1];
		if (text !== before) stripped = true;
	}
	let changed = true;
	while (changed) {
		changed = false;
		const next = text.replace(/\s*(?:×|✕|确定|取消|关闭|知道了|上一节|下一节|去学习)\s*$/, '').trim();
		if (next !== text) {
			text = next;
			changed = true;
		}
	}
	return text;
}

/** 去重键：忽略空白、标点与零宽字符，避免同一条消息的不同排版各推一次 */
export function notifyDedupeKey(line: string): string {
	return String(line || '')
		.replace(/[​-‍﻿]/g, '')
		.replace(/[\s，。！？；：、,.!?;:…—-]/g, '')
		.toLowerCase();
}

/** 按内容挑一个图标，让推送更好扫读 */
function lineIcon(line: string): string {
	if (line.startsWith('状态：')) {
		const to = line.split('→').pop()?.trim() || '';
		// 归一化后只有「启动 / 关闭」两类；orphaned 等未被归类时沿用旧图标
		const statusIcons: Record<string, string> = {
			启动: '🚀',
			关闭: '🛑',
			运行中: '🟢',
			启动中: '🟡',
			已关闭: '⚪',
			关闭中: '🟠',
			失联: '🟠'
		};
		return statusIcons[to] || '🔄';
	}
	// 需人工干预的事件统一用 ⚠️，方便在聊天里一眼扫到
	if (/验证码|需要人工|人工处理|人工输入|人脸识别|滑块|扫码|安全验证|点选|点击.{0,16}(?:数字|正向|反向|倒立|小写|大写|字母|文字|汉字|图案|图标)|保障您的学习安全|请刷新重试|请刷新页面重试|刷新界面重试|视频加载失败|脚本暂停|习惯分弹窗/.test(line)) return '⚠️';
	if (/连不上|不可达/.test(line)) return '❌';
	if (/错误|失败|异常|超时/.test(line)) return '❌';
	if (/已恢复/.test(line)) return '✅';
	if (/登录成功|成功/.test(line)) return '✅';
	if (/已打开|已启动|浏览器已启动|初始化完成/.test(line)) return '🚀';
	if (/关闭|停止/.test(line)) return '🛑';
	return '·';
}

/** 统一投递入口：实时与轮询都走这里。先按 name+line 去重，再按浏览器分组拼成一条 */
async function deliverEntries(entries: DshNotifyEntry[]): Promise<{ pushed: number; message?: string }> {
	const cfg = activeConfig;
	if (!cfg || !entries.length) return { pushed: 0 };
	const kept: DshNotifyEntry[] = [];
	for (const entry of entries) {
		const name = String(entry?.name || '').slice(0, 120);
		const line = normalizeStatusLine(normalizeNotifyText(cleanNotifyLine(String(entry?.line || ''))));
		if (!line || isIgnoredNotifyLine(line) || !shouldPush(`${name}|${notifyDedupeKey(line)}`)) continue;
		kept.push({ name, line });
	}
	if (!kept.length) return { pushed: 0 };

	const grouped = new Map<string, string[]>();
	for (const entry of kept) {
		if (!grouped.has(entry.name)) grouped.set(entry.name, []);
		grouped.get(entry.name)?.push(entry.line);
	}
	const body = [...grouped]
		.map(([name, items]) => {
			const rendered = items.map((item) => `  ${lineIcon(item)} ${item}`).join('\n');
			return name ? `▌ ${name}\n${rendered}` : rendered.trim();
		})
		.join('\n');
	try {
		await postDelivery(cfg, `🔔 OCS 提醒\n────────────────\n${body}`);
		return { pushed: kept.length };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		pushLine(`推送失败：${message}`);
		logger.warn(`通知投递失败：${message}`);
		return { pushed: 0, message };
	}
}

/** 浏览器实时上报（秒级）。每行先用关键字过滤，再与轮询链路共用去重表 */
export async function pushRealtimeNotify(input: {
	entries?: DshNotifyEntry[];
	lines?: string[];
}): Promise<{ pushed: number; message?: string }> {
	if (!activeConfig) return { pushed: 0, message: '通知未启用' };
	const entries: DshNotifyEntry[] = [];
	if (Array.isArray(input?.entries)) {
		for (const item of input.entries) {
			const line = String(item?.line || '').trim();
			if (line && REALTIME_PATTERNS.some((re) => re.test(line))) entries.push({ name: String(item?.name || ''), line });
		}
	}
	if (Array.isArray(input?.lines)) {
		for (const raw of input.lines) {
			const line = String(raw || '').trim();
			if (line && REALTIME_PATTERNS.some((re) => re.test(line))) entries.push({ name: '', line });
		}
	}
	return deliverEntries(entries);
}

/** 解析 watcher 以 `--deliver parent` 输出的一行 JSON 通知 */
function handleWatcherNotify(payload: string): void {
	try {
		const parsed = JSON.parse(payload);
		if (!Array.isArray(parsed)) return;
		const entries: DshNotifyEntry[] = parsed
			.filter((item) => item && typeof item.line === 'string')
			.map((item) => ({ name: String(item.name || ''), line: String(item.line) }));
		deliverEntries(entries).catch(() => {});
	} catch {
		// 格式不对：忽略这一行，不能影响主流程
	}
}

/** 拉起常驻的 ocs-watch；重复调用会先停掉旧进程（幂等） */
export function startDshNotify(input: DshNotifyInput): DshNotifyStatus {
	const cfg = validate(input);
	stopDshNotify();
	// 实时推送依赖这份配置（浏览器只上报日志行，不接触密钥）
	activeConfig = cfg;

	const dir = env.toolsDir;
	const script = path.join(dir, 'ocs-watch.mjs');
	if (!fs.existsSync(script)) {
		throw new Error(`缺少通知脚本：${script}（镜像不完整？）`);
	}

	const childEnv: Record<string, string | undefined> = {
		...process.env,
		OCS_BASE: cfg.ocsBase,
		OCS_API_KEY: cfg.apiKey,
		DSH_BOT_ID: cfg.botId,
		DSH_TARGET_ID: cfg.targetId
	};
	if (cfg.deliveryUrl) childEnv.DSH_DELIVERY_URL = cfg.deliveryUrl;
	if (cfg.certFingerprint) childEnv.OCS_CERT_SHA256 = cfg.certFingerprint;

	logLines = [];
	startedAt = Date.now();
	pushLine(`启动通知监听（每 ${cfg.intervalSec}s，${cfg.ocsBase}）`);

	const proc = spawn(
		process.execPath,
		// parent 模式：watcher 把结构化通知打到 stdout，由本进程统一去重/投递
		[script, '--loop', '--every', String(cfg.intervalSec), '--deliver', 'parent'],
		{ cwd: dir, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] }
	);
	child = proc;

	attachLines(proc.stdout);
	attachLines(proc.stderr, '[stderr] ');

	proc.on('error', (err) => {
		pushLine(`启动失败：${err.message}`);
		logger.error('通知进程启动失败', err);
		if (child === proc) child = null;
	});
	proc.on('exit', (code, signal) => {
		pushLine(`通知进程已退出（code=${code ?? '-'}，signal=${signal ?? '-'}）`);
		if (child === proc) child = null;
	});

	return dshNotifyStatus();
}

export function stopDshNotify(): DshNotifyStatus {
	if (child) {
		const proc = child;
		child = null;
		try {
			proc.kill('SIGTERM');
		} catch {
			// 已退出
		}
		pushLine('已停止通知监听');
	}
	// 关闭开关后实时推送也应停止
	activeConfig = null;
	return dshNotifyStatus();
}

/** 发一条测试消息到 DSH 投递接口（不依赖监听进程是否在跑） */
export async function testDshNotify(input: DshNotifyInput): Promise<{ ok: boolean; response?: unknown; message?: string }> {
	const cfg = validate(input);
	const url = cfg.deliveryUrl || defaultDeliveryUrl();
	try {
		const { data } = await axios.post(
			url,
			// DSH 的投递接口只接受 plain / markdown；写成 text 会被判 400
			{ botId: cfg.botId, targetId: cfg.targetId, text: 'OCS 通知通道测试', format: 'plain' },
			{ timeout: 8000, headers: deliveryHeaders() }
		);
		logger.info('通知测试已发送');
		return { ok: true, response: data };
	} catch (err) {
		const detail = (err as { response?: { data?: unknown } })?.response?.data;
		const message = err instanceof Error ? err.message : String(err);
		const suffix = detail === undefined ? '' : `：${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
		logger.warn(`通知测试失败：${message}${suffix}`);
		return { ok: false, message: message + suffix };
	}
}

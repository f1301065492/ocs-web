import crypto from 'crypto';
import fs from 'fs';
import { env } from '../env';
import { paths } from '../store/paths';
import { createLogger } from '../util/logger';

const logger = createLogger('auth');

const SCRYPT = { N: 16384, r: 8, p: 1 };
const COOKIE_NAME = 'ocs_session';

interface AuthRecord {
	user: string;
	salt: string;
	hash: string;
	epoch: number;
	createdAt: number;
}

let record: AuthRecord | null = null;
let sessionSecret: Buffer | null = null;
export let setupRequired = false;

function toBytes(buf: Buffer): Uint8Array {
	return new Uint8Array(buf);
}

function hashPassword(password: string, salt: Buffer): Buffer {
	return crypto.scryptSync(password, toBytes(salt), 64, SCRYPT);
}

function loadSessionSecret(): Buffer {
	if (env.sessionSecret) {
		return crypto.createHash('sha256').update(env.sessionSecret).digest();
	}
	try {
		if (fs.existsSync(paths.sessionKeyFile)) {
			const raw = fs.readFileSync(paths.sessionKeyFile);
			if (raw.length === 32) return raw;
		}
		const key = crypto.randomBytes(32);
		fs.mkdirSync(paths.root, { recursive: true });
		fs.writeFileSync(paths.sessionKeyFile, key, { mode: 0o600 });
		return key;
	} catch (e) {
		logger.error('会话密钥初始化失败，使用临时密钥', e);
		return crypto.randomBytes(32);
	}
}

function saveRecord(next: AuthRecord): void {
	record = next;
	try {
		fs.mkdirSync(paths.root, { recursive: true });
		fs.writeFileSync(paths.authFile, JSON.stringify(next, null, 2), { mode: 0o600 });
	} catch (e) {
		logger.error('保存 auth.json 失败', e);
	}
}

export function setPassword(password: string, user = env.adminUser): void {
	if (!password || password.length < 6) {
		throw new Error('密码至少 6 位');
	}
	const salt = crypto.randomBytes(16);
	const hash = hashPassword(password, salt);
	saveRecord({
		user,
		salt: salt.toString('base64'),
		hash: hash.toString('base64'),
		epoch: (record?.epoch || 0) + 1,
		createdAt: Date.now()
	});
	setupRequired = false;
	logger.info(`管理员密码已更新（用户 ${user}）`);
}

export function initAuth(): void {
	sessionSecret = loadSessionSecret();
	try {
		if (fs.existsSync(paths.authFile)) {
			record = JSON.parse(fs.readFileSync(paths.authFile, 'utf-8'));
		}
	} catch (e) {
		logger.error('读取 auth.json 失败', e);
	}

	if (env.adminPasswordHash) {
		// 允许外部提供完整哈希（格式 salt:hash base64）
		const [salt, hash] = env.adminPasswordHash.split(':');
		if (salt && hash) {
			saveRecord({
				user: env.adminUser,
				salt,
				hash,
				epoch: (record?.epoch || 0) + 1,
				createdAt: Date.now()
			});
			setupRequired = false;
			return;
		}
		logger.warn('OCS_ADMIN_PASSWORD_HASH 格式应为 salt:hash（base64）');
	}

	if (env.adminPassword) {
		// 密码未变化时保留现有 epoch，避免每次重启都让所有会话失效
		if (record) {
			try {
				const expected = Buffer.from(record.hash, 'base64');
				const actual = hashPassword(env.adminPassword, Buffer.from(record.salt, 'base64'));
				if (expected.length === actual.length && crypto.timingSafeEqual(expected, actual)) {
					setupRequired = false;
					return;
				}
			} catch {}
		}
		const salt = crypto.randomBytes(16);
		const hash = hashPassword(env.adminPassword, salt);
		saveRecord({
			user: env.adminUser,
			salt: salt.toString('base64'),
			hash: hash.toString('base64'),
			epoch: (record?.epoch || 0) + 1,
			createdAt: Date.now()
		});
		setupRequired = false;
		return;
	}

	if (!record) {
		setupRequired = true;
		logger.warn('首次启动：请访问 /setup 设置管理员密码，或设置环境变量 OCS_ADMIN_PASSWORD');
	}
}

export function verifyPassword(user: string, password: string): boolean {
	if (!record) return false;
	if (user !== record.user) return false;
	try {
		const salt = Buffer.from(record.salt, 'base64');
		const expected = Buffer.from(record.hash, 'base64');
		const actual = hashPassword(password, salt);
		return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
	} catch {
		return false;
	}
}

export function createSession(user: string): string {
	if (!sessionSecret) sessionSecret = loadSessionSecret();
	const payload = {
		u: user,
		iat: Date.now(),
		exp: Date.now() + env.sessionTtlMs,
		epoch: record?.epoch || 0
	};
	const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
	const sig = crypto.createHmac('sha256', sessionSecret).update(body).digest('base64url');
	return `${body}.${sig}`;
}

export function verifySession(token: string | undefined): { u: string } | null {
	if (!token || !sessionSecret) return null;
	const dot = token.lastIndexOf('.');
	if (dot <= 0) return null;
	const body = token.slice(0, dot);
	const sig = token.slice(dot + 1);
	const expected = crypto.createHmac('sha256', sessionSecret).update(body).digest('base64url');
	if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
	try {
		const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
		if (!payload || payload.exp < Date.now()) return null;
		if (record && payload.epoch !== record.epoch) return null;
		return { u: String(payload.u) };
	} catch {
		return null;
	}
}

export function parseCookies(header: string | undefined): Record<string, string> {
	const result: Record<string, string> = {};
	if (!header) return result;
	for (const part of header.split(';')) {
		const index = part.indexOf('=');
		if (index === -1) continue;
		const key = part.slice(0, index).trim();
		const value = part.slice(index + 1).trim();
		if (key) result[key] = decodeURIComponent(value);
	}
	return result;
}

export function sessionFromRequest(req: any): { u: string } | null {
	const cookies = parseCookies(req.headers?.cookie);
	return verifySession(cookies[COOKIE_NAME]);
}

export function sessionCookie(token: string): string {
	const attrs = [
		`${COOKIE_NAME}=${encodeURIComponent(token)}`,
		'Path=/',
		'HttpOnly',
		'SameSite=Strict',
		`Max-Age=${Math.floor(env.sessionTtlMs / 1000)}`
	];
	if (env.cookieSecure) attrs.push('Secure');
	return attrs.join('; ');
}

export function clearSessionCookie(): string {
	return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${env.cookieSecure ? '; Secure' : ''}`;
}

export function requireAuth(req: any, res: any, next: any): void {
	const session = sessionFromRequest(req);
	if (!session) {
		res.status(401).json({ error: { code: 'UNAUTHORIZED', message: '未登录或会话已过期' } });
		return;
	}
	(req as any).session = session;
	next();
}

/** 登录失败限流：每 IP 5 次/分钟 */
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

export function checkLoginRate(ip: string): boolean {
	const now = Date.now();
	const item = loginAttempts.get(ip);
	if (!item || item.resetAt < now) {
		loginAttempts.set(ip, { count: 1, resetAt: now + 60_000 });
		return true;
	}
	if (item.count >= 5) return false;
	item.count += 1;
	return true;
}

export function resetLoginRate(ip: string): void {
	loginAttempts.delete(ip);
}

export { COOKIE_NAME };

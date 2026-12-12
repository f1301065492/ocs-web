import crypto from 'crypto';
import fs from 'fs';
import { env } from '../env';
import { paths } from './paths';
import { createLogger } from '../util/logger';

const logger = createLogger('crypto');

const KEY_PREFIX_PLAIN = 'v1:plain:';
const EXPORT_PREFIX = 'v1:scrypt';
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 };

let masterKey: Buffer | null = null;

function toBytes(buf: Buffer): Uint8Array {
	return new Uint8Array(buf);
}

/** 初始化主密钥：环境变量 > 文件 > 生成新密钥 */
export function initCrypto(): void {
	if (masterKey) return;
	try {
		if (env.masterKey) {
			// 支持 hex 或 base64
			const raw = /^[0-9a-f]{64}$/i.test(env.masterKey)
				? Buffer.from(env.masterKey, 'hex')
				: Buffer.from(env.masterKey, 'base64');
			if (raw.length === 32) {
				masterKey = raw;
				logger.info('使用环境变量 OCS_MASTER_KEY 作为主密钥');
				return;
			}
			logger.warn('OCS_MASTER_KEY 长度不是 32 字节，忽略');
		}
		if (fs.existsSync(paths.secretKeyFile)) {
			const content = fs.readFileSync(paths.secretKeyFile, 'utf-8').trim();
			const hex = content.startsWith(KEY_PREFIX_PLAIN) ? content.slice(KEY_PREFIX_PLAIN.length) : content;
			const raw = Buffer.from(hex, 'hex');
			if (raw.length === 32) {
				masterKey = raw;
				logger.info('从 secret.key 读取主密钥');
				return;
			}
			logger.warn('secret.key 格式无效，将重新生成');
		}
		masterKey = crypto.randomBytes(32);
		fs.mkdirSync(paths.root, { recursive: true });
		fs.writeFileSync(paths.secretKeyFile, KEY_PREFIX_PLAIN + masterKey.toString('hex'), { mode: 0o600 });
		logger.info('已生成新的主密钥 secret.key');
	} catch (e) {
		logger.error('主密钥初始化失败，使用临时内存密钥', e);
		masterKey = crypto.randomBytes(32);
	}
}

export function isCryptoReady(): boolean {
	return masterKey !== null;
}

function getMasterKey(): Buffer {
	if (!masterKey) initCrypto();
	if (!masterKey) throw new Error('主密钥不可用');
	return masterKey;
}

export function encryptAes(plaintext: string): string {
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv('aes-256-gcm', toBytes(getMasterKey()), toBytes(iv));
	let encrypted = cipher.update(plaintext, 'utf8', 'base64');
	encrypted += cipher.final('base64');
	const authTag = cipher.getAuthTag();
	return iv.toString('base64') + ':' + authTag.toString('base64') + ':' + encrypted;
}

export function decryptAes(ciphertext: string): string {
	const parts = ciphertext.split(':');
	const iv = Buffer.from(parts[0], 'base64');
	const authTag = Buffer.from(parts[1], 'base64');
	const data = parts.slice(2).join(':');
	const decipher = crypto.createDecipheriv('aes-256-gcm', toBytes(getMasterKey()), toBytes(iv));
	decipher.setAuthTag(toBytes(authTag));
	let decrypted = decipher.update(data, 'base64', 'utf8');
	decrypted += decipher.final('utf8');
	return decrypted;
}

export function encryptRenderString(plaintext: string): string {
	return encryptAes(plaintext);
}

/**
 * 解密渲染数据。兼容 AES 格式与历史重复加密；旧 safeStorage 直通格式无法在本机解密，
 * 返回空对象（迁移请使用桌面版导出的 .ocsdata）。
 */
export function decryptRenderString(encrypted: string): string {
	let current = encrypted;
	for (let layer = 1; layer <= 5; layer++) {
		let decrypted: string;
		try {
			if (!current.includes(':')) {
				logger.warn('检测到旧版 safeStorage 格式数据，无法在 Web 版解密，按空数据处理');
				return '{}';
			}
			decrypted = decryptAes(current);
		} catch (e) {
			logger.error(`渲染数据解密失败（第 ${layer} 层），按空数据处理`, e);
			return '{}';
		}
		try {
			const parsed = JSON.parse(decrypted);
			if (typeof parsed === 'string') {
				current = parsed;
				continue;
			}
			return decrypted;
		} catch {
			return decrypted;
		}
	}
	return '{}';
}

export function encryptWithPassword(plaintext: string, password: string): string {
	const salt = crypto.randomBytes(16);
	const key = crypto.scryptSync(password, toBytes(salt), 32, SCRYPT_PARAMS);
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv('aes-256-gcm', toBytes(key), toBytes(iv));
	let ct = cipher.update(plaintext, 'utf8', 'base64');
	ct += cipher.final('base64');
	const { N, r, p } = SCRYPT_PARAMS;
	return [
		EXPORT_PREFIX,
		N,
		r,
		p,
		salt.toString('base64'),
		iv.toString('base64'),
		cipher.getAuthTag().toString('base64'),
		ct
	].join(':');
}

export function decryptWithPassword(payload: string, password: string): string {
	const parts = payload.split(':');
	if (parts[0] + ':' + parts[1] !== EXPORT_PREFIX || parts.length !== 9) {
		throw new Error('不是密码加密的导出数据');
	}
	const [, , n, r, p, salt, iv, tag, ct] = parts;
	const key = crypto.scryptSync(password, toBytes(Buffer.from(salt, 'base64')), 32, {
		N: Number(n),
		r: Number(r),
		p: Number(p)
	});
	const decipher = crypto.createDecipheriv('aes-256-gcm', toBytes(key), toBytes(Buffer.from(iv, 'base64')));
	decipher.setAuthTag(toBytes(Buffer.from(tag, 'base64')));
	let decrypted = decipher.update(ct, 'base64', 'utf8');
	decrypted += decipher.final('utf8');
	return decrypted;
}

export function isPasswordEncrypted(payload: string): boolean {
	return typeof payload === 'string' && payload.startsWith(EXPORT_PREFIX + ':');
}

import crypto from 'crypto';

/**
 * 可移植加密（导出 / 导入跨机器）。
 * 格式：`ocsdata:v2:<salt>:<iv>:<tag>:<ciphertext>`（base64）
 */
export const PORTABLE_PREFIX = 'ocsdata:v2:';

function toBytes(buf: Buffer): Uint8Array {
	return new Uint8Array(buf);
}

export function encryptPortable(plaintext: string, password: string): string {
	const salt = crypto.randomBytes(16);
	const iv = crypto.randomBytes(12);
	const key = crypto.scryptSync(password, salt, 32);
	const cipher = crypto.createCipheriv('aes-256-gcm', toBytes(key), toBytes(iv));
	let data = cipher.update(plaintext, 'utf8', 'base64');
	data += cipher.final('base64');
	const tag = cipher.getAuthTag();
	return PORTABLE_PREFIX + [salt, iv, tag].map((item) => item.toString('base64')).join(':') + ':' + data;
}

export function isPortableData(value: unknown): boolean {
	return typeof value === 'string' && value.startsWith(PORTABLE_PREFIX);
}

export function decryptPortable(payload: string, password: string): string {
	if (!isPortableData(payload)) {
		throw new Error('不是可移植格式的数据');
	}
	const parts = String(payload).slice(PORTABLE_PREFIX.length).split(':');
	if (parts.length < 4) {
		throw new Error('可移植数据格式不完整');
	}
	const salt = Buffer.from(parts[0], 'base64');
	const iv = Buffer.from(parts[1], 'base64');
	const tag = Buffer.from(parts[2], 'base64');
	const data = parts.slice(3).join(':');
	const key = crypto.scryptSync(password, salt, 32);
	const decipher = crypto.createDecipheriv('aes-256-gcm', toBytes(key), toBytes(iv));
	decipher.setAuthTag(toBytes(tag));
	return decipher.update(data, 'base64', 'utf8') + decipher.final('utf8');
}

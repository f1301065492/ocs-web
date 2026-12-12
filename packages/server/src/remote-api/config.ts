import crypto from 'crypto';
import defaultsDeep from 'lodash/defaultsDeep';
import { serverStore } from '../store';
import { encryptRenderString, decryptRenderString } from '../store/crypto';
import { env } from '../env';

export interface RemoteApiConfig {
	enabled: boolean;
	port: number;
	bindAddress: string;
	launchTimeoutMs: number;
	closeTimeoutMs: number;
	maxConcurrentLaunches: number;
	keyAlgo?: string;
	keySalt?: string;
	keyHash?: string;
	keyEnc?: string;
	keyCreatedAt?: number;
}

const DEFAULT_CONFIG: RemoteApiConfig = {
	enabled: env.apiEnabled,
	port: env.apiPort,
	bindAddress: '0.0.0.0',
	launchTimeoutMs: 600_000,
	closeTimeoutMs: 30_000,
	maxConcurrentLaunches: env.maxLaunchConcurrent
};

const SCRYPT_KEYLEN = 64;
const VERIFY_CACHE_TTL = 5 * 60 * 1000;
const VERIFY_CACHE_MAX = 64;
const verifyCache = new Map<string, number>();

export function getRemoteApiConfig(): RemoteApiConfig {
	return defaultsDeep({}, serverStore.data.remoteApi ?? {}, DEFAULT_CONFIG) as RemoteApiConfig;
}

export function updateRemoteApiConfig(patch: Partial<RemoteApiConfig>): RemoteApiConfig {
	const next = { ...getRemoteApiConfig(), ...patch };
	serverStore.data.remoteApi = next;
	serverStore.persistDebounced();
	return next;
}

export function hasApiKey(): boolean {
	const config = getRemoteApiConfig();
	return Boolean(config.keySalt && config.keyHash);
}

function encryptKeyQuietly(plaintext: string): string {
	try {
		return encryptRenderString(plaintext);
	} catch {
		return '';
	}
}

export function setApiKey(plaintext: string): RemoteApiConfig {
	const salt = crypto.randomBytes(32);
	const hash = crypto.scryptSync(plaintext, salt, SCRYPT_KEYLEN);
	verifyCache.clear();
	return updateRemoteApiConfig({
		keyAlgo: 'scrypt',
		keySalt: salt.toString('base64'),
		keyHash: hash.toString('base64'),
		keyEnc: encryptKeyQuietly(plaintext),
		keyCreatedAt: Date.now()
	});
}

export function generateApiKey(): { apiKey: string; config: RemoteApiConfig } {
	const apiKey = crypto.randomBytes(32).toString('base64url');
	return { apiKey, config: setApiKey(apiKey) };
}

export function clearApiKey(): RemoteApiConfig {
	verifyCache.clear();
	return updateRemoteApiConfig({ keySalt: '', keyHash: '', keyEnc: '', keyCreatedAt: 0 });
}

export function revealApiKey(): string {
	const config = getRemoteApiConfig();
	if (!config.keyEnc) return '';
	try {
		return decryptRenderString(config.keyEnc);
	} catch {
		return '';
	}
}

export async function rememberApiKey(plaintext: string): Promise<boolean> {
	const value = String(plaintext || '');
	if (!value || !(await verifyApiKey(value))) return false;
	const keyEnc = encryptKeyQuietly(value);
	if (!keyEnc) return false;
	updateRemoteApiConfig({ keyEnc });
	return true;
}

function derive(plaintext: string, salt: Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		crypto.scrypt(plaintext, salt, SCRYPT_KEYLEN, (err, derivedKey) => {
			if (err) reject(err);
			else resolve(derivedKey);
		});
	});
}

function cacheKeyOf(plaintext: string): string {
	return crypto.createHash('sha256').update(plaintext).digest('base64');
}

function readCache(plaintext: string): boolean {
	const expiresAt = verifyCache.get(cacheKeyOf(plaintext));
	if (expiresAt === undefined) return false;
	if (expiresAt <= Date.now()) {
		verifyCache.delete(cacheKeyOf(plaintext));
		return false;
	}
	return true;
}

function writeCache(plaintext: string): void {
	if (verifyCache.size >= VERIFY_CACHE_MAX) {
		const now = Date.now();
		for (const [key, expiresAt] of verifyCache) {
			if (expiresAt <= now) verifyCache.delete(key);
		}
		if (verifyCache.size >= VERIFY_CACHE_MAX) verifyCache.clear();
	}
	verifyCache.set(cacheKeyOf(plaintext), Date.now() + VERIFY_CACHE_TTL);
}

export async function verifyApiKey(provided: unknown): Promise<boolean> {
	try {
		if (typeof provided !== 'string' || provided.length === 0) return false;
		if (readCache(provided)) return true;
		const config = getRemoteApiConfig();
		if (!config.keySalt || !config.keyHash) return false;
		const expected = Buffer.from(config.keyHash, 'base64');
		const actual = await derive(provided, Buffer.from(config.keySalt, 'base64'));
		if (actual.length !== expected.length) return false;
		const matched = crypto.timingSafeEqual(actual, expected);
		if (matched) writeCache(provided);
		return matched;
	} catch {
		return false;
	}
}

export function getRemoteApiPublicConfig() {
	const config = getRemoteApiConfig();
	return {
		enabled: config.enabled,
		port: config.port,
		bindAddress: config.bindAddress,
		hasKey: hasApiKey(),
		keyCreatedAt: config.keyCreatedAt
	};
}

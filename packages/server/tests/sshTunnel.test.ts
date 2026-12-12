import { describe, it, expect } from 'vitest';
import {
	isValidHost,
	isValidUser,
	normalizePort,
	hostKeyName,
	fingerprintOfBlob,
	parseKeyscanOutput,
	keyBodyOf,
	isPermanentError
} from '../src/ext/ssh-tunnel';

describe('isValidHost', () => {
	it('接受 IP 与域名', () => {
		expect(isValidHost('68.64.181.93')).toBe(true);
		expect(isValidHost('vps.example.com')).toBe(true);
		expect(isValidHost('2001:db8::1')).toBe(true);
	});

	it('拒绝空值、以短横线开头的值和非法字符', () => {
		expect(isValidHost('')).toBe(false);
		expect(isValidHost('-oProxyCommand=calc')).toBe(false);
		expect(isValidHost('host name')).toBe(false);
		expect(isValidHost('host;rm -rf /')).toBe(false);
	});
});

describe('isValidUser', () => {
	it('接受常见用户名', () => {
		expect(isValidUser('root')).toBe(true);
		expect(isValidUser('ops.user_1')).toBe(true);
	});

	it('拒绝以短横线开头或含空格的值', () => {
		expect(isValidUser('-R')).toBe(false);
		expect(isValidUser('a b')).toBe(false);
		expect(isValidUser('')).toBe(false);
	});
});

describe('normalizePort', () => {
	it('接受合法端口', () => {
		expect(normalizePort(22)).toBe(22);
		expect(normalizePort('20998')).toBe(20998);
	});

	it('拒绝越界与非整数', () => {
		expect(normalizePort(0)).toBe(null);
		expect(normalizePort(70000)).toBe(null);
		expect(normalizePort('abc')).toBe(null);
		expect(normalizePort(22.5)).toBe(null);
	});
});

describe('hostKeyName', () => {
	// 写成 host 会让非 22 端口的指纹校验永远失败
	it('22 端口用裸 host', () => {
		expect(hostKeyName('1.2.3.4', 22)).toBe('1.2.3.4');
	});

	it('非 22 端口用 [host]:port', () => {
		expect(hostKeyName('1.2.3.4', 20998)).toBe('[1.2.3.4]:20998');
		expect(hostKeyName('vps.example.com', 2222)).toBe('[vps.example.com]:2222');
	});
});

describe('fingerprintOfBlob', () => {
	const blob = Buffer.from('not-a-real-key-blob').toString('base64');

	it('输出 OpenSSH 风格的 SHA256 指纹', () => {
		const fp = fingerprintOfBlob(blob);
		expect(fp.startsWith('SHA256:')).toBe(true);
		// ssh-keygen -lf 的输出不带 base64 补位
		expect(fp.endsWith('=')).toBe(false);
		expect(fp).not.toContain('\n');
	});

	it('同一 blob 稳定，不同 blob 不同', () => {
		expect(fingerprintOfBlob(blob)).toBe(fingerprintOfBlob(blob));
		const other = Buffer.from('another-blob').toString('base64');
		expect(fingerprintOfBlob(blob)).not.toBe(fingerprintOfBlob(other));
	});
});

describe('parseKeyscanOutput', () => {
	const blobA = Buffer.from('key-a').toString('base64');
	const blobB = Buffer.from('key-b').toString('base64');

	it('忽略注释行，解析出密钥', () => {
		const out = ['# 1.2.3.4:22 SSH-2.0-OpenSSH_9.2', `[1.2.3.4]:22 ssh-ed25519 ${blobA}`].join('\n');
		const keys = parseKeyscanOutput(out);
		expect(keys).toHaveLength(1);
		expect(keys[0].keyType).toBe('ssh-ed25519');
		expect(keys[0].line).toBe(`[1.2.3.4]:22 ssh-ed25519 ${blobA}`);
	});

	it('优先 ed25519，其次 ecdsa，最后 rsa', () => {
		const out = [
			`1.2.3.4 ssh-rsa ${blobA}`,
			`1.2.3.4 ecdsa-sha2-nistp256 ${blobB}`,
			`1.2.3.4 ssh-ed25519 ${blobA}`
		].join('\n');
		const keys = parseKeyscanOutput(out);
		expect(keys.map((k) => k.keyType)).toEqual(['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ssh-rsa']);
	});

	it('同一类型出现不同指纹时报错（可能被中间人劫持）', () => {
		const out = [`1.2.3.4 ssh-ed25519 ${blobA}`, `5.6.7.8 ssh-ed25519 ${blobB}`].join('\n');
		expect(() => parseKeyscanOutput(out)).toThrow(/中间人/);
	});

	it('同一类型同一指纹的多个地址只保留一条', () => {
		const out = [`1.2.3.4 ssh-ed25519 ${blobA}`, `5.6.7.8 ssh-ed25519 ${blobA}`].join('\n');
		expect(parseKeyscanOutput(out)).toHaveLength(1);
	});

	it('空输出返回空数组', () => {
		expect(parseKeyscanOutput('')).toEqual([]);
		expect(parseKeyscanOutput('# only comments\n')).toEqual([]);
	});
});

describe('keyBodyOf', () => {
	it('只取 base64 主体，忽略注释差异', () => {
		const a = 'ssh-ed25519 AAAAC3Nza ocs-web-tunnel';
		const b = 'ssh-ed25519 AAAAC3Nza other-comment';
		expect(keyBodyOf(a)).toBe('AAAAC3Nza');
		expect(keyBodyOf(a)).toBe(keyBodyOf(b));
	});

	it('只有类型没有主体时返回空串', () => {
		expect(keyBodyOf('ssh-ed25519')).toBe('');
	});
});

describe('isPermanentError', () => {
	it('认证失败与主机指纹变化不重试', () => {
		expect(isPermanentError('Permission denied (publickey).')).toBe(true);
		expect(isPermanentError('Host key verification failed.')).toBe(true);
		expect(isPermanentError('REMOTE HOST IDENTIFICATION HAS CHANGED!')).toBe(true);
	});

	it('普通断线可以重试', () => {
		expect(isPermanentError('Connection reset by peer')).toBe(false);
		expect(isPermanentError('Timeout, server not responding.')).toBe(false);
	});
});

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
	yamlString,
	renderManagedBlock,
	renderOcsCommandBlock,
	upsertManagedBlock,
	DSH_MARK_START,
	DSH_MARK_END
} from '../src/ext/dsh/bridge';
import { isIgnoredNotifyLine, notifyDedupeKey, shouldPush } from '../src/ext/dsh/notify';

describe('yamlString', () => {
	it('用单引号包住并转义内部单引号', () => {
		expect(yamlString('abc')).toBe("'abc'");
		expect(yamlString("a'b")).toBe("'a''b'");
	});

	it('空串也产出合法标量', () => {
		expect(yamlString('')).toBe("''");
	});
});

describe('renderManagedBlock', () => {
	const opts = { bridgeDir: '/root/.dsh/ocs-bridge', ocsBase: 'https://192.168.1.2:15320', apiKey: 'k1' };

	it('包含受管标记与必要字段', () => {
		const block = renderManagedBlock(opts);
		expect(block.startsWith(DSH_MARK_START)).toBe(true);
		expect(block.trimEnd().endsWith(DSH_MARK_END)).toBe(true);
		expect(block).toContain('serverName: ocs');
		expect(block).toContain("args: ['/root/.dsh/ocs-bridge/ocs-mcp-server.mjs']");
		expect(block).toContain("cwd: '/root/.dsh/ocs-bridge'");
		expect(block).toContain("OCS_BASE: 'https://192.168.1.2:15320'");
		expect(block).toContain("OCS_API_KEY: 'k1'");
	});

	it('指纹可选，basic 工具集才写 OCS_MCP_TOOLSET', () => {
		expect(renderManagedBlock(opts)).not.toContain('OCS_CERT_SHA256');
		expect(renderManagedBlock(opts)).not.toContain('OCS_MCP_TOOLSET');
		const full = renderManagedBlock({ ...opts, certFingerprint: 'AA:BB', toolset: 'basic' });
		expect(full).toContain("OCS_CERT_SHA256: 'AA:BB'");
		expect(full).toContain('OCS_MCP_TOOLSET: "basic"');
	});

	it('密钥里的单引号不会破坏 YAML', () => {
		const block = renderManagedBlock({ ...opts, apiKey: "a'b" });
		expect(block).toContain("OCS_API_KEY: 'a''b'");
	});
});

describe('upsertManagedBlock', () => {
	const block = renderManagedBlock({ bridgeDir: '/b', ocsBase: 'https://h:1', apiKey: 'k' });

	it('空文件直接写入受管块', () => {
		expect(upsertManagedBlock('', block)).toBe(block);
	});

	it('保留用户原有内容', () => {
		const out = upsertManagedBlock('- id: other\n  disabled: false\n', block);
		expect(out.startsWith('- id: other')).toBe(true);
		expect(out).toContain(DSH_MARK_START);
	});

	it('重复写入不会叠加出第二份', () => {
		const once = upsertManagedBlock('', block);
		const twice = upsertManagedBlock(once, block);
		expect(twice).toBe(once);
		expect(twice.split(DSH_MARK_START).length - 1).toBe(1);
	});

	it('能清掉别的来源写的受管块（起始标记后缀不同）', () => {
		const legacy = ['# >>> ocs-mcp (setup by script) >>>', '    - id: ocs-mcp', '# <<< ocs-mcp <<<'].join('\n');
		const out = upsertManagedBlock(`${legacy}\n- id: keep\n`, block);
		expect(out).not.toContain('setup by script');
		expect(out).toContain('- id: keep');
		expect(out.split('serverName: ocs').length - 1).toBe(1);
	});

	it('新块总是追加在末尾', () => {
		const out = upsertManagedBlock('- id: a\n', block);
		expect(out.endsWith(block)).toBe(true);
		expect(out.indexOf('- id: a')).toBeLessThan(out.indexOf(DSH_MARK_START));
	});
});

describe('renderOcsCommandBlock', () => {
	it('生成 /ocs 命令插件的配置段', () => {
		const block = renderOcsCommandBlock({ base: 'https://192.168.1.2:15320', apiKey: 'k1', certFingerprint: 'AA' });
		expect(block).toContain('# >>> ocs-command');
		expect(block).toContain('id: ocs-command');
		expect(block).toContain('name: ocs-command');
		expect(block).toContain("base: 'https://192.168.1.2:15320'");
		expect(block).toContain("apiKey: 'k1'");
		expect(block).toContain("certFingerprint: 'AA'");
		expect(block).toContain('# <<< ocs-command <<<');
	});

	it('没有指纹时写空串，保持 YAML 合法', () => {
		const block = renderOcsCommandBlock({ base: 'https://h:1', apiKey: 'k' });
		expect(block).toContain("certFingerprint: ''");
	});
});

describe('notifyDedupeKey', () => {
	it('忽略空白与标点，大小写归一', () => {
		expect(notifyDedupeKey('登录成功！')).toBe(notifyDedupeKey('登录成功'));
		expect(notifyDedupeKey(' 登录 成功 ')).toBe('登录成功');
		expect(notifyDedupeKey('ABC')).toBe(notifyDedupeKey('abc'));
	});

	it('内容不同则键不同', () => {
		expect(notifyDedupeKey('登录成功')).not.toBe(notifyDedupeKey('登录失败'));
	});
});

describe('shouldPush 去重窗口', () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it('TTL 内拦截同键，超过 30 秒后允许再次推送', () => {
		vi.useFakeTimers();
		const key = 'dedupe-expiry-test|当前检测到验证码';
		expect(shouldPush(key)).toBe(true);
		expect(shouldPush(key)).toBe(false);
		vi.advanceTimersByTime(31_000);
		expect(shouldPush(key)).toBe(true);
	});
});

describe('isIgnoredNotifyLine', () => {
	it('正在搜题提示即使题面包含其他推送关键词也不推送', () => {
		expect(isIgnoredNotifyLine('[页面通知] 正在搜题 在内燃机曲轴滑块机构中')).toBe(true);
		expect(isIgnoredNotifyLine('正在搜题中...')).toBe(true);
		expect(isIgnoredNotifyLine('[页面通知] 当前检测到验证码，请输入后方可继续运行。')).toBe(false);
	});
});

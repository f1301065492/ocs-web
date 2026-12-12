import { describe, it, expect } from 'vitest';
import path from 'path';
import { isAllowedUserscriptPath } from '../src/util/server.security';

describe('isAllowedUserscriptPath', () => {
	const predownload = path.resolve('/data/userscripts');
	const script = path.join(predownload, 'abc.user.js');

	it('允许预下载目录内的 .user.js', () => {
		expect(isAllowedUserscriptPath(script, predownload, [])).toBe(true);
	});

	it('拒绝上级目录穿越', () => {
		expect(isAllowedUserscriptPath(path.join(predownload, '..', 'secret.user.js'), predownload, [])).toBe(false);
	});

	it('拒绝非 .user.js 文件', () => {
		expect(isAllowedUserscriptPath(path.join(predownload, 'config.json'), predownload, [])).toBe(false);
	});

	it('允许用户显式注册的本地脚本', () => {
		const custom = path.resolve('/data/custom/my.user.js');
		expect(
			isAllowedUserscriptPath(custom, predownload, [{ isLocalScript: true, url: custom }])
		).toBe(true);
	});
});

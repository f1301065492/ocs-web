import { existsSync } from 'fs';
import { join } from 'path';
import { ValidBrowser } from '../interface';
import { BUILTIN_CHROME_FILENAME, getBuiltinChromeRoot, getBuiltinChromeRuntimePath } from './chrome.path';

/** 获取可用浏览器路径（Web/Docker 版：内置 Chrome + 系统 Chromium/Chrome） */
export function getValidBrowsers(): ValidBrowser[] {
	const candidates: ValidBrowser[] = [
		{ name: '软件内置浏览器-谷歌(Chrome)', path: getBuiltinChromeRuntimePath() },
		{ name: '内置 Chrome 根目录', path: join(getBuiltinChromeRoot(), 'chrome', BUILTIN_CHROME_FILENAME) },
		{ name: '系统 Chromium', path: '/usr/bin/chromium' },
		{ name: '系统 Chromium (chromium-browser)', path: '/usr/bin/chromium-browser' },
		{ name: '系统谷歌浏览器(Chrome)', path: '/usr/bin/google-chrome' },
		{ name: '系统谷歌浏览器(Chrome stable)', path: '/usr/bin/google-chrome-stable' }
	];
	const seen = new Set<string>();
	return candidates.filter((item) => {
		if (!item.path || seen.has(item.path) || !existsSync(item.path)) return false;
		seen.add(item.path);
		return true;
	});
}

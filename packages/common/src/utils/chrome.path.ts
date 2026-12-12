import path from 'path';

/**
 * 内置 Chrome 路径（Web 版：解压到 /data/bin/chrome）。
 */
export const BUILTIN_CHROME_FILENAME = 'chrome';

export function getBuiltinChromeRoot(): string {
	const dataDir = process.env.OCS_DATA_DIR || path.join(process.cwd(), 'data');
	return path.join(dataDir, 'bin', 'chrome');
}

export function getBuiltinChromeRuntimePath(): string {
	return path.join(getBuiltinChromeRoot(), 'chrome', BUILTIN_CHROME_FILENAME);
}

import fs from 'fs';
import path from 'path';

function bool(value: string | undefined): boolean {
	return value === '1' || value === 'true' || value === 'yes';
}

/** 镜像版本以 package.json 为准，避免环境/旧数据残留导致页面显示 0.1.0 */
function packageVersion(): string {
	for (const file of [
		path.resolve(__dirname, '../../../package.json'),
		path.resolve(process.cwd(), '../../package.json'),
		path.resolve(process.cwd(), 'package.json')
	]) {
		try {
			const version = JSON.parse(fs.readFileSync(file, 'utf-8'))?.version;
			if (typeof version === 'string' && version.trim()) return version.trim();
		} catch {}
	}
	return process.env.OCS_VERSION || '0.1.0';
}

/** 外部 Chrome 服务地址（配置后由独立 ocs-chrome 容器提供浏览器） */
const chromeApiUrl = String(process.env.OCS_CHROME_API_URL || '').trim();

/** 从 OCS 容器内部看，外部 Chrome 服务的主机名（用于拼 CDP / VNC 地址） */
function chromeHost(): string {
	if (process.env.OCS_CHROME_HOST) return process.env.OCS_CHROME_HOST;
	if (!chromeApiUrl) return '';
	try {
		return new URL(chromeApiUrl).hostname;
	} catch {
		return '';
	}
}

export const env = {
	dataDir: path.resolve(process.env.OCS_DATA_DIR || path.join(process.cwd(), 'data')),
	webPort: Number(process.env.OCS_WEB_PORT || process.env.PORT || 8080),
	apiPort: Number(process.env.OCS_API_PORT || 15320),
	apiEnabled: bool(process.env.OCS_API_ENABLED),
	innerPort: Number(process.env.OCS_INNER_PORT || 15319),
	/** 内部服务监听地址：远程 Chrome 模式下需允许 Chrome 容器访问 */
	innerHost: process.env.OCS_INNER_HOST || (chromeApiUrl ? '0.0.0.0' : '127.0.0.1'),
	/** 浏览器（远程 Chrome）访问 OCS 内部服务时用的主机名，如 ocs-web */
	browserServerHost: process.env.OCS_BROWSER_SERVER_HOST || '127.0.0.1',
	/** 外部 Chrome 服务地址；为空时使用本地 launchPersistentContext（桌面版/旧部署） */
	chromeApiUrl,
	/** 外部 Chrome 服务主机名（CDP webSocket / VNC 代理用） */
	chromeHost: chromeHost(),
	/** VNC（websockify）代理目标，默认与 Chrome 服务同主机 */
	vncHost: process.env.OCS_VNC_HOST || chromeHost() || '127.0.0.1',
	vncPort: Number(process.env.OCS_VNC_PORT || 6080),
	adminUser: process.env.OCS_ADMIN_USER || 'admin',
	adminPassword: process.env.OCS_ADMIN_PASSWORD || '',
	adminPasswordHash: process.env.OCS_ADMIN_PASSWORD_HASH || '',
	sessionSecret: process.env.OCS_SESSION_SECRET || '',
	sessionTtlMs: Number(process.env.OCS_SESSION_TTL_MS || 7 * 24 * 60 * 60 * 1000),
	cookieSecure: bool(process.env.OCS_COOKIE_SECURE),
	trustProxy: bool(process.env.OCS_TRUST_PROXY),
	masterKey: process.env.OCS_MASTER_KEY || '',
	maxBrowsers: Number(process.env.OCS_MAX_BROWSERS || 4),
	maxLaunchConcurrent: Number(process.env.OCS_MAX_LAUNCH_CONCURRENT || 2),
	screen: process.env.SCREEN || '1920x1080x24',
	windowSize: process.env.OCS_WINDOW_SIZE || '1440x900',
	browserPath: process.env.OCS_BROWSER_PATH || '',
	ocrPath: process.env.OCS_OCR_PATH || '',
	/** 独立 OCR 服务地址（如 http://ocs-ocr:8000）。配置后 ocr/det 走 HTTP，否则回退本地 CLI。 */
	ocrApiUrl: process.env.OCS_OCR_API_URL || '',
	isDev: process.env.NODE_ENV !== 'production',
	webDist: path.resolve(process.env.OCS_WEB_DIST || path.join(__dirname, '../../web/dist')),
	/** 随镜像发布的桥接脚本目录（ocs-mcp-server.mjs / ocs-watch.mjs） */
	toolsDir: process.env.OCS_TOOLS_DIR || '/app/tools/ocs-openclaw',
	/** DSH 网关地址：容器里访问宿主上的 DSH */
	dshGateway: process.env.OCS_DSH_GATEWAY || 'http://host.docker.internal:8085',
	/** DSH 容器内看到的 ~/.dsh 路径，写进 MCP 配置的脚本路径要用它 */
	dshHomeInDsh: process.env.OCS_DSH_HOME_IN_DSH || '/root/.dsh',
	version: packageVersion()
};

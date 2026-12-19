import path from 'path';

function bool(value: string | undefined): boolean {
	return value === '1' || value === 'true' || value === 'yes';
}

export const env = {
	dataDir: path.resolve(process.env.OCS_DATA_DIR || path.join(process.cwd(), 'data')),
	webPort: Number(process.env.OCS_WEB_PORT || process.env.PORT || 8080),
	apiPort: Number(process.env.OCS_API_PORT || 15320),
	apiEnabled: bool(process.env.OCS_API_ENABLED),
	innerPort: Number(process.env.OCS_INNER_PORT || 15319),
	innerHost: '127.0.0.1',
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
	version: process.env.OCS_VERSION || '0.1.0'
};

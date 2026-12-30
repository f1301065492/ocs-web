import fs from 'fs';
import path from 'path';
import express from 'express';
import multer from 'multer';
import axios from 'axios';
import { env } from '../env';
import { paths, FS_ALLOWED_ROOTS } from '../store/paths';
import { serverStore } from '../store';
import {
	checkLoginRate,
	clearSessionCookie,
	createSession,
	requireAuth,
	sessionCookie,
	sessionFromRequest,
	setPassword,
	setupRequired,
	verifyPassword
} from '../auth';
import { processManager } from '../runtime/ProcessManager';
import { findBrowser } from '../domain/tree';
import { AutomationScripts } from '../automation';
import { csrfTokenMatches, ensureCsrfToken } from './csrf';
import { createLogger } from '../util/logger';

const logger = createLogger('http');

const upload = multer({
	storage: multer.diskStorage({
		destination: (req, _file, cb) => {
			try {
				const requested = typeof req.query.dir === 'string' ? req.query.dir : '';
				const dir = requested ? assertAllowed(requested) : path.join(paths.tmp, 'uploads');
				if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) {
					cb(new Error('上传目标不是目录'), '');
					return;
				}
				fs.mkdirSync(dir, { recursive: true });
				cb(null, dir);
			} catch (e: any) {
				cb(e instanceof Error ? e : new Error(String(e)), '');
			}
		},
		filename: (_req, file, cb) => {
			const safe = path.basename(file.originalname).replace(/[\\/:*?"<>|]/g, '_');
			cb(null, `${Date.now()}-${safe}`);
		}
	}),
	limits: { fileSize: 1024 * 1024 * 512 }
});

function isInside(root: string, target: string): boolean {
	const r = path.resolve(root);
	const t = path.resolve(target);
	return t === r || t.startsWith(r + path.sep);
}

function assertAllowed(input: string): string {
	const resolved = path.resolve(input);
	const allowed = (p: string) => FS_ALLOWED_ROOTS.some((root) => isInside(root, p));
	if (!allowed(resolved)) {
		throw new Error('路径不在允许范围内');
	}
	try {
		const real = fs.existsSync(resolved) ? fs.realpathSync(resolved) : fs.realpathSync(path.dirname(resolved));
		if (!allowed(real)) throw new Error('路径不在允许范围内');
	} catch (e: any) {
		if (e?.code !== 'ENOENT') throw e;
	}
	return resolved;
}

function isPrivateHost(hostname: string): boolean {
	const host = hostname.toLowerCase();
	if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
	if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
	if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
	if (/^169\.254\./.test(host)) return true;
	return host.endsWith('.local') || host.endsWith('.internal');
}

function assertPublicHttpUrl(raw: string): URL {
	const url = new URL(raw);
	if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('仅允许 http/https');
	if (isPrivateHost(url.hostname)) throw new Error('不允许访问内网地址');
	return url;
}

function loginPage(csrf: string, error?: string): string {
	return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>OCS - 登录</title>
<style>
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f2f3f5;display:flex;min-height:100vh;align-items:center;justify-content:center}
.card{width:min(360px,calc(100vw - 32px));box-sizing:border-box;background:#fff;border-radius:12px;padding:32px;box-shadow:0 8px 30px rgba(0,0,0,.08)}
h1{font-size:20px;margin:0 0 6px}p{color:#86909c;font-size:13px;margin:0 0 22px}
label{display:block;font-size:13px;color:#4e5969;margin:14px 0 6px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #e5e6eb;border-radius:8px;font-size:14px;outline:none}
input:focus{border-color:#165dff}
button{width:100%;margin-top:22px;padding:11px;border:0;border-radius:8px;background:#165dff;color:#fff;font-size:14px;cursor:pointer}
button:hover{background:#4080ff}
.err{color:#f53f3f;font-size:13px;margin-top:12px;min-height:18px}
@media (max-width:480px){.card{padding:24px}}
</style></head><body>
<form class="card" method="post" action="/api/login">
<input type="hidden" name="_csrf" value="${csrf}"/>
<h1>OCS Web</h1><p>浏览器管理控制台</p>
<label>用户名</label><input name="user" autocomplete="username" value="admin" required/>
<label>密码</label><input name="password" type="password" autocomplete="current-password" required/>
<button type="submit">登录</button>
<div class="err">${error || ''}</div>
</form></body></html>`;
}

function setupPage(csrf: string): string {
	return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>OCS - 初始化</title>
<style>
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f2f3f5;display:flex;min-height:100vh;align-items:center;justify-content:center}
.card{width:min(380px,calc(100vw - 32px));box-sizing:border-box;background:#fff;border-radius:12px;padding:32px;box-shadow:0 8px 30px rgba(0,0,0,.08)}
h1{font-size:20px;margin:0 0 6px}p{color:#86909c;font-size:13px;margin:0 0 18px}
label{display:block;font-size:13px;color:#4e5969;margin:14px 0 6px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #e5e6eb;border-radius:8px;font-size:14px;outline:none}
button{width:100%;margin-top:22px;padding:11px;border:0;border-radius:8px;background:#165dff;color:#fff;font-size:14px;cursor:pointer}
.err{color:#f53f3f;font-size:13px;margin-top:12px;min-height:18px}
@media (max-width:480px){.card{padding:24px}}
</style></head><body>
<form class="card" method="post" action="/api/setup">
<input type="hidden" name="_csrf" value="${csrf}"/>
<h1>首次初始化</h1><p>设置管理员密码后即可登录。密码至少 6 位。</p>
<label>用户名</label><input name="user" value="admin" required/>
<label>密码</label><input name="password" type="password" minlength="6" required/>
<label>确认密码</label><input name="confirm" type="password" minlength="6" required/>
<button type="submit">完成初始化</button>
<div class="err"></div>
</form></body></html>`;
}

function headerString(value: string | string[] | undefined): string {
	return Array.isArray(value) ? value[0] || '' : value || '';
}

/**
 * CSRF 同源校验：
 * - 优先信任浏览器提供的 Sec-Fetch-Site（same-origin / none）；
 * - 再比较 Origin 与 Host（含反向代理的 X-Forwarded-Host）；
 * - 允许同一主机名不同端口，兼容“路由器 IP 的 80 端口反代到 8080”；
 * - 可通过 OCS_PUBLIC_ORIGIN 追加允许的外部 Origin（逗号分隔）。
 */
function originAllowed(req: express.Request): boolean {
	const origin = headerString(req.headers.origin);
	if (!origin) return true;
	const site = headerString(req.headers['sec-fetch-site']).toLowerCase();
	if (site === 'same-origin' || site === 'none') return true;
	if (site === 'cross-site') return false;

	let originUrl: URL;
	try {
		originUrl = new URL(origin);
	} catch {
		return false;
	}
	if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;

	const forwardedHost = headerString(req.headers['x-forwarded-host']);
	const hostHeader = (
		env.trustProxy && forwardedHost ? forwardedHost : headerString(req.headers.host)
	).toLowerCase();
	const originHost = originUrl.host.toLowerCase();
	if (originHost === hostHeader) return true;

	const hostnameOf = (value: string) => value.replace(/:\d+$/, '');
	if (hostnameOf(originHost) === hostnameOf(hostHeader)) return true;

	const publicOrigins = (process.env.OCS_PUBLIC_ORIGIN || '')
		.split(',')
		.map((item) => item.trim().replace(/\/$/, ''))
		.filter(Boolean);
	return publicOrigins.includes(origin.replace(/\/$/, ''));
}

export function createPublicApp(): express.Express {
	const app = express();
	app.disable('x-powered-by');
	if (env.trustProxy) app.set('trust proxy', true);

	app.use((req, res, next) => {
		// noVNC 桌面由同源包装页 ocs-vnc.html 通过 iframe 嵌入，仅 /vnc 允许同源嵌入
		res.setHeader('X-Frame-Options', req.path === '/vnc' || req.path.startsWith('/vnc/') ? 'SAMEORIGIN' : 'DENY');
		res.setHeader('X-Content-Type-Options', 'nosniff');
		res.setHeader('Referrer-Policy', 'no-referrer');
		if (req.path.startsWith('/api/') || req.path === '/ws') {
			res.setHeader(
				'Content-Security-Policy',
				"default-src 'self'; img-src 'self' data: blob: https:; connect-src 'self' ws: wss:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'unsafe-eval'"
			);
		}
		next();
	});

	app.use(express.json({ limit: '10mb' }));
	app.use(express.urlencoded({ extended: false, limit: '2mb' }));
	app.use(express.text({ type: 'text/plain', limit: '10mb' }));

	// 简单 CSRF：变更请求要求同源；跨站拦截。
	// 部分浏览器/隐私扩展会把 Origin 发成 "null" 或直接省略，此时改用双提交令牌。
	app.use((req, res, next) => {
		if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
		if (originAllowed(req)) return next();

		const origin = headerString(req.headers.origin).trim();
		const originUnknown = !origin || origin === 'null';
		// 登录/初始化本身依赖密码且有限流，Origin 不可用时不再额外要求令牌
		if (originUnknown && (req.path === '/api/login' || req.path === '/api/setup')) return next();

		const body: any = req.body;
		if (
			csrfTokenMatches(req, headerString(req.headers['x-ocs-csrf'])) ||
			csrfTokenMatches(req, typeof req.query.csrf === 'string' ? req.query.csrf : '') ||
			csrfTokenMatches(req, body?._csrf)
		) {
			return next();
		}

		logger.warn('CSRF 请求被拒绝', {
			method: req.method,
			path: req.path,
			origin: headerString(req.headers.origin),
			host: headerString(req.headers.host),
			forwardedHost: headerString(req.headers['x-forwarded-host']),
			secFetchSite: headerString(req.headers['sec-fetch-site'])
		});
		res.status(403).json({ error: { code: 'FORBIDDEN', message: '跨站请求被拒绝' } });
	});

	app.get('/healthz', (_req, res) => res.json({ ok: true }));
	app.get('/api/health', (_req, res) =>
		res.json({ ok: true, version: env.version, setupRequired, remoteApiEnabled: serverStore.data.remoteApi?.enabled })
	);

	app.get('/login', (req, res) => {
		if (setupRequired) {
			res.redirect('/setup');
			return;
		}
		if (sessionFromRequest(req)) {
			res.redirect('/');
			return;
		}
		res.type('html').send(loginPage(ensureCsrfToken(req, res)));
	});

	app.get('/setup', (req, res) => {
		if (!setupRequired) {
			res.redirect('/login');
			return;
		}
		res.type('html').send(setupPage(ensureCsrfToken(req, res)));
	});

	app.post('/api/setup', (req, res) => {
		if (!setupRequired) {
			res.status(409).json({ error: { code: 'ALREADY_SETUP', message: '已完成初始化' } });
			return;
		}
		const { user, password, confirm } = req.body || {};
		if (!password || password !== confirm || String(password).length < 6) {
			res.status(400).json({ error: { code: 'INVALID_ARGUMENT', message: '密码至少 6 位且两次一致' } });
			return;
		}
		try {
			setPassword(String(password), String(user || env.adminUser));
			res.setHeader('Set-Cookie', sessionCookie(createSession(String(user || env.adminUser))));
			res.json({ ok: true });
		} catch (e: any) {
			res.status(400).json({ error: { code: 'INVALID_ARGUMENT', message: e?.message || String(e) } });
		}
	});

	app.post('/api/login', (req, res) => {
		const ip = (req.socket.remoteAddress || 'unknown').replace(/^::ffff:/, '');
		if (!checkLoginRate(ip)) {
			res.status(429).json({ error: { code: 'TOO_MANY_REQUESTS', message: '尝试次数过多，请稍后再试' } });
			return;
		}
		const { user, password } = req.body || {};
		if (!verifyPassword(String(user || ''), String(password || ''))) {
			res.status(401).json({ error: { code: 'UNAUTHORIZED', message: '用户名或密码错误' } });
			return;
		}
		res.setHeader('Set-Cookie', sessionCookie(createSession(String(user))));
		res.json({ ok: true, user });
	});

	app.post('/api/logout', (_req, res) => {
		res.setHeader('Set-Cookie', clearSessionCookie());
		res.json({ ok: true });
	});

	app.get('/api/bootstrap', requireAuth, (req, res) => {
		res.json({
			store: serverStore.getClientStore(),
			paths: serverStore.data.paths,
			platform: process.platform,
			sep: path.sep,
			isDevMode: env.isDev,
			isEncryptionAvailable: true,
			rawScripts: JSON.parse(JSON.stringify(AutomationScripts)),
			user: (req as any).session?.u,
			setupRequired
		});
	});

	app.get('/api/session', requireAuth, (req, res) => {
		res.json({ user: (req as any).session?.u });
	});

	app.post('/api/store', (req, res) => {
		const session = sessionFromRequest(req);
		if (!session) {
			res.status(401).json({ error: { code: 'UNAUTHORIZED', message: '未登录' } });
			return;
		}
		try {
			const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
			const data = body?.store || body;
			// sendBeacon 可能发送整份 store 或只有 render
			if (data && data.render) serverStore.saveFromClient(data);
			else if (data) serverStore.replaceRender(data);
			res.json({ ok: true, rev: serverStore.storeRev });
		} catch (e: any) {
			res.status(400).json({ error: { code: 'INVALID_JSON', message: e?.message || String(e) } });
		}
	});

	app.get('/api/tree', requireAuth, (_req, res) => res.json(serverStore.getTree()));
	app.post('/api/tree', requireAuth, (req, res) => {
		const result = serverStore.saveTree(req.body?.root, req.body?.rev);
		res.json(result);
	});

	app.get('/api/previews/:uid.jpg', requireAuth, (req, res) => {
		const uid = String(req.params.uid);
		const file = path.join(paths.previews, `${uid}.jpg`);
		if (!fs.existsSync(file)) {
			res.status(404).end();
			return;
		}
		res.setHeader('Cache-Control', 'no-store');
		res.sendFile(file);
	});

	// 文件管理
	app.get('/api/files/list', requireAuth, (req, res) => {
		try {
			const dir = assertAllowed(String(req.query.path || paths.downloads));
			const entries = fs.readdirSync(dir, { withFileTypes: true }).map((entry) => {
				const full = path.join(dir, entry.name);
				let size = 0;
				let mtimeMs = 0;
				try {
					const stat = fs.statSync(full);
					size = stat.size;
					mtimeMs = stat.mtimeMs;
				} catch {}
				return { name: entry.name, path: full, isDirectory: entry.isDirectory(), size, mtimeMs };
			});
			res.json({ path: dir, entries });
		} catch (e: any) {
			res.status(400).json({ error: { code: 'INVALID_PATH', message: e?.message || String(e) } });
		}
	});

	app.get('/api/files/download', requireAuth, (req, res) => {
		try {
			const file = assertAllowed(String(req.query.path || ''));
			if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
				res.status(404).end();
				return;
			}
			res.download(file, path.basename(file));
		} catch (e: any) {
			res.status(400).json({ error: { code: 'INVALID_PATH', message: e?.message || String(e) } });
		}
	});

	app.post('/api/files/upload', requireAuth, upload.array('files', 20), (req, res) => {
		const files = (req.files as Express.Multer.File[]) || [];
		res.json({
			files: files.map((file) => ({ name: file.originalname, path: file.path, size: file.size }))
		});
	});

	app.delete('/api/files/delete', requireAuth, (req, res) => {
		try {
			const target = assertAllowed(String(req.query.path || ''));
			fs.rmSync(target, { recursive: true, force: true });
			res.json({ ok: true });
		} catch (e: any) {
			res.status(400).json({ error: { code: 'INVALID_PATH', message: e?.message || String(e) } });
		}
	});

	// 图标代理（书签页/管理端使用）
	const iconCache = new Map<string, { data: Buffer; contentType: string; time: number }>();
	app.get('/icon', async (req, res) => {
		const raw = String(req.query.url || '');
		if (!raw) {
			res.status(400).end();
			return;
		}
		const cached = iconCache.get(raw);
		if (cached && Date.now() - cached.time < 24 * 3600 * 1000) {
			res.setHeader('Content-Type', cached.contentType);
			res.setHeader('Cache-Control', 'public, max-age=86400');
			res.send(cached.data);
			return;
		}
		try {
			const safeUrl = assertPublicHttpUrl(raw);
			const response = await axios.get(safeUrl.toString(), { responseType: 'arraybuffer', timeout: 5000, maxRedirects: 3 });
			const contentType = String(response.headers['content-type'] || 'image/png');
			const data = Buffer.from(response.data);
			if (data.length > 4 && !String(contentType).includes('text/html')) {
				iconCache.set(raw, { data, contentType, time: Date.now() });
				res.setHeader('Content-Type', contentType);
				res.setHeader('Cache-Control', 'public, max-age=86400');
				res.send(data);
				return;
			}
		} catch {}
		const fallback = Buffer.from(
			'<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#86909c" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><line x1="3" y1="12" x2="21" y2="12"/></svg>'
		);
		res.setHeader('Content-Type', 'image/svg+xml');
		res.setHeader('Cache-Control', 'public, max-age=3600');
		res.send(fallback);
	});

	app.get('/api/remote-infos', requireAuth, async (_req, res) => {
		try {
			const { OCS_API } = await import('@ocs-desktop/common');
			const { data } = await axios.get(OCS_API.infos + '?t=' + Date.now(), { timeout: 15000 });
			res.json(data);
		} catch (e: any) {
			res.status(502).json({ error: { code: 'UPSTREAM_ERROR', message: e?.message || String(e) } });
		}
	});

	app.get('/api/bookmark/browser-info', requireAuth, (req, res) => {
		const uid = String(req.query.uid || '');
		if (!uid) {
			res.status(400).json({ error: { code: 'INVALID_ARGUMENT', message: '缺少 uid' } });
			return;
		}
		const browser = findBrowser(serverStore.render.browser.root, uid);
		if (!browser) {
			res.json(null);
			return;
		}
		res.json({ uid: browser.uid, name: browser.name || '', notes: browser.notes || '', tags: browser.tags || [] });
	});

	app.get('/api/bookmark/page-settings', requireAuth, (_req, res) => {
		const page = serverStore.render?.setting?.browser?.bookmarkPage || {};
		res.json({
			enableSearch: page.enableSearch !== false,
			enableQuickAccess: page.enableQuickAccess !== false,
			customSites: Array.isArray(page.customSites) ? page.customSites : []
		});
	});

	app.get('/api/bookmark/show-browser-in-app', requireAuth, (req, res) => {
		const uid = String(req.query.uid || '');
		processManager.emit('show-browser-in-app', uid, {});
		res.json({ ok: true });
	});

	// OCS 配置脚本（同源加载，供设置页注入）
	app.get('/internal/ocs-assets/:name', requireAuth, async (req, res) => {
		const name = String(req.params.name);
		const map: Record<string, { url: string; type: string }> = {
			'index.js': { url: 'https://cdn.ocsjs.com/index.js', type: 'application/javascript; charset=utf-8' },
			'easy-us.js': { url: 'https://cdn.ocsjs.com/easy-us.js', type: 'application/javascript; charset=utf-8' },
			'style.css': { url: 'https://cdn.ocsjs.com/style.css', type: 'text/css; charset=utf-8' }
		};
		const item = map[name];
		if (!item) {
			res.status(404).end();
			return;
		}
		try {
			fs.mkdirSync(paths.ocsCache, { recursive: true });
			const cacheFile = path.join(paths.ocsCache, name);
			const metaFile = cacheFile + '.time';
			const fresh = fs.existsSync(cacheFile) && fs.existsSync(metaFile) && Date.now() - Number(fs.readFileSync(metaFile, 'utf-8')) < 6 * 3600 * 1000;
			if (!fresh) {
				const { data } = await axios.get(item.url, { timeout: 30000, responseType: 'text' });
				fs.writeFileSync(cacheFile, typeof data === 'string' ? data : JSON.stringify(data));
				fs.writeFileSync(metaFile, String(Date.now()));
			}
			res.setHeader('Content-Type', item.type);
			res.setHeader('Cache-Control', 'no-store');
			res.send(fs.readFileSync(cacheFile));
		} catch (e: any) {
			res.status(502).send('OCS 资源加载失败：' + (e?.message || String(e)));
		}
	});

	// noVNC 桌面静态资源：与 CDP 预览并存，走 OCS 会话鉴权；
	// WebSocket 由 ws 层代理到容器内的 websockify（5900/6080 不对宿主机暴露）
	app.use('/vnc', requireAuth, express.static('/usr/share/novnc', { index: false }));

	// 静态资源：index.html 需要登录，其余静态文件放行
	app.get('/', (req, res) => {
		if (setupRequired) {
			res.redirect('/setup');
			return;
		}
		if (!sessionFromRequest(req)) {
			res.redirect('/login');
			return;
		}
		ensureCsrfToken(req, res);
		res.sendFile(path.join(env.webDist, 'index.html'));
	});
	app.get('/index.html', (req, res) => {
		if (setupRequired) {
			res.redirect('/setup');
			return;
		}
		if (!sessionFromRequest(req)) {
			res.redirect('/login');
			return;
		}
		ensureCsrfToken(req, res);
		res.sendFile(path.join(env.webDist, 'index.html'));
	});
	app.get('/bookmarks.html', (_req, res) => res.sendFile(path.join(env.webDist, 'bookmarks.html')));
	app.use(express.static(env.webDist, { index: false }));

	app.use((req, res) => {
		if (req.path.startsWith('/api/')) {
			res.status(404).json({ error: { code: 'NOT_FOUND', message: '接口不存在' } });
			return;
		}
		res.status(404).send('Not Found');
	});

	app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
		logger.error('HTTP 未处理错误', err);
		if (res.headersSent) return;
		res.status(500).json({ error: { code: 'INTERNAL', message: err?.message || '服务器内部错误' } });
	});

	return app;
}

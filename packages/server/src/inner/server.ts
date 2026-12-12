import fs from 'fs';
import path from 'path';
import express from 'express';
import axios from 'axios';
import { OCS_API } from '@ocs-desktop/common';
import { env } from '../env';
import { paths } from '../store/paths';
import { serverStore } from '../store';
import { processManager } from '../runtime/ProcessManager';
import { isAllowedUserscriptPath } from '../util/server.security';
import { canOCR, det, ocr } from '../util/ocr';
import { findBrowser } from '../domain/tree';
import { createLogger } from '../util/logger';

const logger = createLogger('inner');

function iconUrlOf(raw: string): string | undefined {
	try {
		const url = new URL(raw);
		return url.protocol === 'http:' || url.protocol === 'https:' ? raw : undefined;
	} catch {
		return undefined;
	}
}

export function createInnerApp(): express.Express {
	const app = express();
	app.disable('x-powered-by');
	app.use((req, res, next) => {
		const origin = req.headers.origin;
		if (origin) {
			try {
				const host = new URL(origin).hostname;
				if (['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) {
					res.setHeader('Access-Control-Allow-Origin', origin);
					res.setHeader('Vary', 'Origin');
					res.setHeader('Access-Control-Allow-Headers', 'Content-Type, request-id, if-none-match, auth-token');
					res.setHeader('Access-Control-Allow-Methods', '*');
				}
			} catch {}
		}
		if (req.method === 'OPTIONS') {
			res.sendStatus(204);
			return;
		}
		next();
	});
	app.use(express.json({ limit: '10mb' }));
	app.use(express.urlencoded({ extended: false, limit: '10mb' }));

	app.get('/state', (_req, res) => res.json({ public: env.webDist, project: env.dataDir }));
	app.get('/api/init/status', (_req, res) => res.json({ status: 'ready' }));

	// OCS 配置同步：受控浏览器内的用户脚本读取
	app.get('/browser', (req, res) => {
		if (req.headers['auth-token'] !== processManager.internalToken) {
			logger.warn(`/browser 缺少有效 auth-token：${req.ip}`);
		}
		const render = serverStore.render;
		const data = render?.setting?.ocs?.openSync ? render?.setting?.ocs?.store : {};
		res.json(data || {});
	});
	app.get('/is-browser-config-sync', (_req, res) => {
		res.end(String(Boolean(serverStore.render?.setting?.ocs?.openSync)));
	});
	app.get('/ocs-script-actions', (_req, res) => res.json({ allow: true }));
	app.get('/get-actions-key', (_req, res) => res.send(processManager.internalToken));

	app.get('/api/bookmark/browser-info', (req, res) => {
		const uid = String(req.query.uid || '');
		if (!uid) {
			res.status(400).json({ error: '缺少 uid 参数' });
			return;
		}
		const browser = findBrowser(serverStore.render.browser.root, uid);
		res.json(
			browser
				? { uid: browser.uid, name: browser.name || '', notes: browser.notes || '', tags: browser.tags || [] }
				: null
		);
	});

	app.get('/api/bookmark/page-settings', (_req, res) => {
		const page = serverStore.render?.setting?.browser?.bookmarkPage || {};
		res.json({
			enableSearch: page.enableSearch !== false,
			enableQuickAccess: page.enableQuickAccess !== false,
			customSites: Array.isArray(page.customSites) ? page.customSites : []
		});
	});

	app.get('/api/bookmark/show-browser-in-app', (req, res) => {
		processManager.emit('show-browser-in-app', String(req.query.uid || ''), {});
		res.json({ ok: true });
	});

	// 图标代理（导航页使用，多源降级）
	app.get('/icon', async (req, res) => {
		const raw = String(req.query.url || '');
		const icon = iconUrlOf(raw);
		if (!icon) {
			res.status(400).end();
			return;
		}
		const candidates = [icon];
		try {
			const domain = new URL(icon).hostname;
			candidates.push(`https://${domain}/favicon.ico`, `https://icons.duckduckgo.com/ip3/${domain}.png`);
		} catch {}
		for (const url of candidates) {
			try {
				const response = await axios.get(url, {
					responseType: 'arraybuffer',
					timeout: 4000,
					headers: {
						'User-Agent':
							'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36'
					}
				});
				const data = Buffer.from(response.data);
				const contentType = String(response.headers['content-type'] || '');
				if (data.length > 4 && !contentType.includes('text/html')) {
					res.setHeader('Content-Type', contentType || 'image/png');
					res.setHeader('Cache-Control', 'public, max-age=86400');
					res.send(data);
					return;
				}
			} catch {}
		}
		const fallback = Buffer.from(
			'<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="#86909c" stroke-width="1.6"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><line x1="3" y1="12" x2="21" y2="12"/></svg>'
		);
		res.setHeader('Content-Type', 'image/svg+xml');
		res.setHeader('Cache-Control', 'public, max-age=3600');
		res.send(fallback);
	});

	// OCR：worker 为纯 Node 进程，经 HTTP 调用
	app.post('/ocr', async (req, res) => {
		const base64 = req.body?.image?.toString();
		const detTarget = req.body?.det_target?.toString();
		const detBg = req.body?.det_bg?.toString();
		if (!canOCR()) {
			res.json({ canOCR: false });
			return;
		}
		try {
			if (base64) res.json({ canOCR: true, code: await ocr(base64) });
			else if (detTarget && detBg) res.json({ canOCR: true, det: await det(detTarget, detBg) });
			else res.json({ canOCR: true, error: '参数缺失' });
		} catch (e: any) {
			res.json({ canOCR: true, error: e instanceof Error ? e.message : String(e) });
		}
	});

	// 本地用户脚本：仅放行预下载目录与用户显式注册的本地脚本
	app.get('/api/local-userscript', (req, res) => {
		const filePath = String(req.query.path || '');
		const scripts = serverStore.render?.scripts || [];
		if (!isAllowedUserscriptPath(filePath, paths.userscripts, scripts) || !fs.existsSync(path.resolve(filePath))) {
			res.status(403).send('Forbidden');
			return;
		}
		res.setHeader('Content-Type', 'application/javascript');
		res.sendFile(path.resolve(filePath));
	});

	app.get(/\/ocs-action_.+/, (req, res) => {
		res.send('正在执行脚本 : ' + req.path + ' 请勿操作。');
	});

	app.get('/api/remote-infos', async (_req, res) => {
		try {
			const { data } = await axios.get(OCS_API.infos + '?t=' + Date.now(), { timeout: 15000 });
			res.json(data);
		} catch (e: any) {
			res.status(502).json({ error: e?.message || String(e) });
		}
	});

	// 静态资源与导航页（不向受控浏览器暴露管理端 SPA 入口）
	app.get('/bookmarks.html', (_req, res) => res.sendFile(path.join(env.webDist, 'bookmarks.html')));
	app.use((req, res, next) => {
		if (req.path === '/' || req.path === '/index.html') {
			res.status(404).send('Not Found');
			return;
		}
		next();
	});
	app.use(express.static(env.webDist, { index: false }));

	app.use((_req, res) => res.status(404).send('Not Found'));
	app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
		logger.error('内部服务错误', err);
		if (!res.headersSent) res.status(500).json({ error: err?.message || '内部错误' });
	});
	return app;
}

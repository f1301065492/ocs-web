import express, { Request, Response, NextFunction } from 'express';
import https from 'https';
import crypto from 'crypto';
import { env } from '../env';
import { createLogger } from '../util/logger';
import { getRemoteApiConfig, getRemoteApiPublicConfig } from './config';
import { ApiError, fail, ok, toApiError } from './errors';
import { requireApiKey } from './auth';
import {
	parseCreateBrowserInput,
	parseUpdateBrowserInput,
	parseAddScriptsInput,
	parseScriptName,
	parseUid,
	parseClientTokenFilter,
	parseWaitSeconds,
	parseQuality,
	parseLogLines
} from './validate';
import { maskSecrets } from './mask';
import { createTask, getInflightTaskId, getTask, setTaskProgress, waitForTask } from './tasks';
import { browserService } from '../domain/BrowserService';
import { processManager } from '../runtime/ProcessManager';
import { ensureTlsMaterial, listLocalAddresses } from './tls';
import { addClient, removeClient, broadcast, closeAllClients } from './events';

const logger = createLogger('remote-api');

let server: https.Server | null = null;
let listening = false;
let lastError: string | null = null;
let fingerprint = '';
let wired = false;

type AsyncHandler = (req: Request, res: Response) => Promise<void>;

function asyncRoute(handler: AsyncHandler) {
	return (req: Request, res: Response, next: NextFunction) => {
		handler(req, res).catch(next);
	};
}

function requestIdOf(req: Request): string {
	return (req as Request & { requestId?: string }).requestId ?? '';
}

function translateError(err: unknown): ApiError {
	if (err instanceof ApiError) return err;
	const code = (err as { code?: unknown })?.code;
	const message = err instanceof Error ? err.message : String(err);
	if (typeof code === 'string' && code) {
		return new ApiError(code as ApiError['code'], message);
	}
	return new ApiError('INTERNAL', message);
}

function getBrowserOrThrow(uid: string) {
	const browser = browserService.get(uid);
	if (!browser) throw new ApiError('BROWSER_NOT_FOUND', `浏览器不存在: ${uid}`);
	return browser as any;
}

function assertMutable(uid: string, status: string | undefined): void {
	if (status === 'launching' || status === 'closing') {
		throw new ApiError('BROWSER_BUSY', `浏览器 ${uid} 正在${status === 'launching' ? '启动' : '关闭'}中，请稍后重试`);
	}
}

function scheduleRelaunch(uid: string, status: string | undefined): { taskId: string } | null {
	if (status !== 'launched') return null;
	const task = createTask('relaunch', uid);
	return { taskId: task.taskId };
}

function createApp(): express.Express {
	const app = express();
	app.use((req, res, next) => {
		const requestId = crypto.randomUUID();
		(req as Request & { requestId?: string }).requestId = requestId;
		res.setHeader('X-Request-Id', requestId);
		const startedAt = Date.now();
		res.on('finish', () => {
			logger.info(`${req.method} ${req.path} ${res.statusCode} ${Date.now() - startedAt}ms [${requestId}]`);
		});
		next();
	});

	app.use(express.json({ limit: '256kb' }));
	app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
		if (err && err.type === 'entity.parse.failed') {
			res.status(400).json(fail(new ApiError('INVALID_JSON', '请求体不是合法的 JSON'), requestIdOf(_req)));
			return;
		}
		if (err && err.type === 'entity.too.large') {
			res.status(400).json(fail(new ApiError('INVALID_ARGUMENT', '请求体过大'), requestIdOf(_req)));
			return;
		}
		next(err);
	});

	app.get('/api/v1/health', (req, res) => {
		res.json(
			ok(
				{
					ok: true,
					version: env.version,
					panel: getRemoteApiPublicConfig(),
					listening,
					rendererReady: true,
					certFingerprint: fingerprint,
					addresses: listLocalAddresses()
				},
				requestIdOf(req)
			)
		);
	});

	const api = express.Router();
	api.use((req, res, next) => {
		requireApiKey(req, res, next).catch(next);
	});

	api.get('/automation-scripts', (req, res) => {
		res.json(ok(browserService.automationScripts(), requestIdOf(req)));
	});

	api.post(
		'/browsers',
		asyncRoute(async (req, res) => {
			try {
				const input = parseCreateBrowserInput(req.body ?? {});
				const result = browserService.create(input);
				res.status(result.created ? 201 : 200).json(ok(result, requestIdOf(req)));
			} catch (err) {
				throw translateError(err);
			}
		})
	);

	api.get(
		'/browsers',
		asyncRoute(async (req, res) => {
			const clientToken = parseClientTokenFilter(req.query.clientToken);
			const parentUid = req.query.parentUid ? parseUid(req.query.parentUid) : undefined;
			const running = req.query.running === undefined ? undefined : String(req.query.running).toLowerCase() === 'true';
			const result = browserService.list({ clientToken, parentUid, running });
			res.json(ok(result, requestIdOf(req)));
		})
	);

	api.get(
		'/browsers/:uid',
		asyncRoute(async (req, res) => {
			const uid = parseUid(req.params.uid);
			const result = browserService.get(uid);
			if (!result) throw new ApiError('BROWSER_NOT_FOUND', `浏览器不存在: ${uid}`);
			res.json(ok(result, requestIdOf(req)));
		})
	);

	api.post(
		'/browsers/:uid/launch',
		asyncRoute(async (req, res) => {
			const uid = parseUid(req.params.uid);
			const browser = getBrowserOrThrow(uid);
			if (browser.status === 'launching' || browser.status === 'launched' || browser.status === 'closing') {
				throw new ApiError('ALREADY_RUNNING', `浏览器 ${uid} 已在运行或正在启动中`);
			}
			const inflight = getInflightTaskId(uid);
			if (inflight) throw new ApiError('BROWSER_BUSY', `浏览器 ${uid} 已有进行中的任务: ${inflight}`);
			const task = createTask('launch', uid);
			res.status(202).json(ok({ taskId: task.taskId, uid, state: task.state }, requestIdOf(req)));
		})
	);

	api.post(
		'/browsers/:uid/close',
		asyncRoute(async (req, res) => {
			const uid = parseUid(req.params.uid);
			const browser = getBrowserOrThrow(uid);
			if (browser.status === 'closed') {
				throw new ApiError('NOT_RUNNING', `浏览器 ${uid} 当前未在运行`);
			}
			const inflight = getInflightTaskId(uid);
			if (inflight) throw new ApiError('BROWSER_BUSY', `浏览器 ${uid} 已有进行中的任务: ${inflight}`);
			const task = createTask('close', uid);
			res.status(202).json(ok({ taskId: task.taskId, uid, state: task.state }, requestIdOf(req)));
		})
	);

	api.put(
		'/browsers/:uid',
		asyncRoute(async (req, res) => {
			const uid = parseUid(req.params.uid);
			const input = parseUpdateBrowserInput(req.body ?? {});
			const browser = getBrowserOrThrow(uid);
			assertMutable(uid, browser.status);
			try {
				const applied = browserService.update(uid, input);
				res.json(ok({ status: 'success', browser: applied }, requestIdOf(req)));
			} catch (err) {
				throw translateError(err);
			}
		})
	);

	api.post(
		'/browsers/:uid/scripts',
		asyncRoute(async (req, res) => {
			const uid = parseUid(req.params.uid);
			const input = parseAddScriptsInput(req.body ?? {});
			const browser = getBrowserOrThrow(uid);
			assertMutable(uid, browser.status);
			const inflight = getInflightTaskId(uid);
			if (inflight) throw new ApiError('BROWSER_BUSY', `浏览器 ${uid} 已有进行中的任务: ${inflight}`);
			let applied;
			try {
				applied = browserService.addScripts(uid, input.scripts);
			} catch (err) {
				throw translateError(err);
			}
			const restart = scheduleRelaunch(uid, browser.status);
			res.json(ok({ status: 'success', browser: applied, restart }, requestIdOf(req)));
		})
	);

	api.delete(
		'/browsers/:uid/scripts/:scriptName',
		asyncRoute(async (req, res) => {
			const uid = parseUid(req.params.uid);
			const scriptName = parseScriptName(req.params.scriptName);
			const browser = getBrowserOrThrow(uid);
			assertMutable(uid, browser.status);
			const inflight = getInflightTaskId(uid);
			if (inflight) throw new ApiError('BROWSER_BUSY', `浏览器 ${uid} 已有进行中的任务: ${inflight}`);
			let applied;
			try {
				applied = browserService.removeScript(uid, scriptName);
			} catch (err) {
				throw translateError(err);
			}
			const restart = scheduleRelaunch(uid, browser.status);
			res.json(ok({ status: 'success', browser: applied, restart }, requestIdOf(req)));
		})
	);

	api.get(
		'/tasks/:taskId',
		asyncRoute(async (req, res) => {
			const taskId = String(req.params.taskId);
			const waitSeconds = parseWaitSeconds(req.query.wait);
			const task = waitSeconds > 0 ? await waitForTask(taskId, waitSeconds * 1000) : getTask(taskId);
			if (!task) {
				throw new ApiError(
					'TASK_NOT_FOUND',
					'任务不存在。任务表不持久化，应用重启后请用 clientToken 调用 GET /api/v1/browsers 复核'
				);
			}
			res.json(ok(task, requestIdOf(req)));
		})
	);

	api.get(
		'/browsers/:uid/pages',
		asyncRoute(async (req, res) => {
			const uid = parseUid(req.params.uid);
			getBrowserOrThrow(uid);
			try {
				const result = await processManager.pages(uid);
				res.json(ok(result, requestIdOf(req)));
			} catch (err) {
				throw translateError(err);
			}
		})
	);

	api.get(
		'/browsers/:uid/screenshot',
		asyncRoute(async (req, res) => {
			const uid = parseUid(req.params.uid);
			getBrowserOrThrow(uid);
			const format = req.query.format === 'png' ? 'png' : 'jpeg';
			const quality = parseQuality(req.query.quality);
			const pageUrl = typeof req.query.page === 'string' && req.query.page ? req.query.page : undefined;
			const fullPage = String(req.query.fullPage ?? '').toLowerCase() === 'true';
			let shot;
			try {
				shot = await processManager.screenshot(uid, { pageUrl, format, quality, fullPage });
			} catch (err) {
				throw translateError(err);
			}
			res.setHeader('Content-Type', shot.mimeType);
			res.setHeader('Content-Length', String(shot.size));
			res.setHeader('X-Page-Url', encodeURIComponent(shot.url));
			res.setHeader('X-Page-Title', encodeURIComponent(shot.title));
			res.setHeader('Cache-Control', 'no-store');
			res.send(Buffer.from(shot.base64, 'base64'));
		})
	);

	api.get(
		'/browsers/:uid/logs',
		asyncRoute(async (req, res) => {
			const uid = parseUid(req.params.uid);
			const browser = getBrowserOrThrow(uid);
			const lines = parseLogLines(req.query.lines);
			const text = browserService.logs(uid);
			const secrets: string[] = [processManager.internalToken];
			for (const script of browser.automationScripts || []) {
				for (const config of Object.values((script as any).configs || {}) as any[]) {
					if (config && typeof config.value === 'string') secrets.push(config.value);
				}
			}
			const masked = maskSecrets(text, secrets);
			const allLines = masked.text ? masked.text.split('\n') : [];
			const tail = lines > 0 ? allLines.slice(-lines) : allLines;
			res.json(
				ok(
					{
						text: tail.join('\n'),
						lineCount: tail.length,
						truncated: allLines.length > tail.length,
						status: browser.status,
						masked: masked.masked
					},
					requestIdOf(req)
				)
			);
		})
	);

	api.get(
		'/events',
		asyncRoute(async (req, res) => {
			res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
			res.setHeader('Cache-Control', 'no-cache, no-transform');
			res.setHeader('Connection', 'keep-alive');
			res.setHeader('X-Accel-Buffering', 'no');
			res.flushHeaders?.();
			res.write(`event: ready\ndata: ${JSON.stringify({ requestId: requestIdOf(req) })}\n\n`);
			addClient(res);
			req.on('close', () => removeClient(res));
		})
	);

	app.use('/api/v1', api);

	app.use((req, res) => {
		res
			.status(404)
			.json(fail(new ApiError('BROWSER_NOT_FOUND', `未知接口: ${req.method} ${req.path}`), requestIdOf(req)));
	});

	app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
		const apiErr = err instanceof ApiError ? err : toApiError(err);
		if (apiErr.code === 'INTERNAL') {
			logger.error(`未处理异常 [${requestIdOf(req)}]: ${err instanceof Error ? err.stack : String(err)}`);
		}
		if (res.headersSent) return;
		res.status(apiErr.status).json(fail(apiErr, requestIdOf(req)));
	});

	return app;
}

function wireProcessEvents(): void {
	if (wired) return;
	wired = true;
	processManager.onEvent((event) => {
		if (event.event === 'task-progress' && event.data?.taskId) {
			setTaskProgress(event.data.taskId, event.data.phase, event.data.message);
		}
		if (event.event === 'status' && event.uid) {
			broadcast('status', { uid: event.uid, status: event.data?.status });
		}
	});
}

export async function startRemoteApi(): Promise<{ close: () => Promise<void> }> {
	wireProcessEvents();
	const config = getRemoteApiConfig();
	if (!config.enabled) {
		logger.info('远程 API 未开启，跳过启动');
		return { close: async () => undefined };
	}
	if (server) return { close: stopRemoteApi };
	if (!config.keySalt || !config.keyHash) {
		listening = false;
		lastError = '未配置 API 密钥';
		logger.warn('远程 API 已开启但尚未配置密钥，拒绝启动');
		return { close: async () => undefined };
	}

	const tls = await ensureTlsMaterial();
	fingerprint = tls.fingerprint;
	const instance = https.createServer({ key: tls.key, cert: tls.cert }, createApp());
	server = instance;
	try {
		await new Promise<void>((resolve, reject) => {
			const onError = (err: Error) => reject(err);
			instance.once('error', onError);
			instance.listen(config.port, config.bindAddress, () => {
				instance.removeListener('error', onError);
				resolve();
			});
		});
	} catch (err) {
		server = null;
		listening = false;
		lastError = err instanceof Error ? err.message : String(err);
		throw err;
	}
	instance.on('error', (err) => logger.error(`远程 API 运行期错误: ${err.message}`));
	listening = true;
	lastError = null;
	logger.info(`远程 API 已启动 => https://${config.bindAddress}:${config.port}（证书指纹 ${fingerprint}）`);
	return { close: stopRemoteApi };
}

export async function stopRemoteApi(): Promise<void> {
	const instance = server;
	if (!instance) {
		listening = false;
		return;
	}
	server = null;
	listening = false;
	closeAllClients();
	await new Promise<void>((resolve) => {
		instance.close(() => resolve());
		(instance as any).closeAllConnections?.();
	});
}

export async function restartRemoteApi(): Promise<void> {
	await stopRemoteApi();
	await startRemoteApi();
}

export function getRemoteApiStatus() {
	return {
		...getRemoteApiPublicConfig(),
		listening,
		lastError,
		certFingerprint: fingerprint,
		rendererReady: true,
		addresses: listLocalAddresses()
	};
}

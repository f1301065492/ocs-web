/**
 * 独立 Chrome 服务（系统浏览器容器）。
 *
 * OCS 主容器不再内置 Chrome；每个 OCS 浏览器在这里启动一个独立的 Chrome 进程
 * （独立 user-data-dir / 扩展参数），由本服务通过 CDP 暴露给 OCS。
 *
 * 接口（仅容器网络内部使用）：
 *   GET  /healthz                  -> { ok, chrome }
 *   POST /launch  { uid, userDataDir, args, headless, tz, ignoreHTTPSErrors }
 *                                  -> { uid, port, wsPath }
 *   POST /close   { uid }          -> { ok }
 *   GET  /sessions                 -> { sessions: [...] }
 *
 * OCS 拿到 { port, wsPath } 后连接 ws://<broker-host>:<port><wsPath>。
 * 每会话的 port 是 broker 起的 TCP 代理端口，转发到 Chrome 只监听 127.0.0.1 的 CDP 端口。
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const PORT = Number(process.env.OCS_CHROME_BROKER_PORT || 9000);
const MAX_BODY = 8 * 1024 * 1024;
const DEVTOOLS_WAIT_MS = 30_000;

/** 与 playwright-core 1.65 的 chromiumSwitches 对齐（去掉 --disable-extensions，因为要加载脚本管理器扩展） */
const BASE_ARGS = [
	'--disable-field-trial-config',
	'--disable-background-networking',
	'--disable-background-timer-throttling',
	'--disable-backgrounding-occluded-windows',
	'--disable-back-forward-cache',
	'--disable-breakpad',
	'--disable-component-extensions-with-background-pages',
	'--disable-component-update',
	'--no-default-browser-check',
	'--disable-default-apps',
	'--disable-dev-shm-usage',
	'--disable-features=AvoidUnnecessaryBeforeUnloadCheckSync,DestroyProfileOnBrowserClose,HttpsUpgrades,HttpsFirstBalancedModeAutoEnable,LensOverlay,MediaRouter,PaintHolding,ThirdPartyStoragePartitioning,AvoidCorsURLLoaderRestartOnRedirect,TcpPortRandomizationWin,OptimizationHints,NetworkTimeServiceQuerying,AimEnabled,PreconnectToSearch,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion',
	'--enable-features=CDPScreenshotNewSurface,SkipListAccountsWithoutGaiaCookies',
	'--allow-pre-commit-input',
	'--disable-hang-monitor',
	'--disable-ipc-flooding-protection',
	'--disable-popup-blocking',
	'--disable-prompt-on-repost',
	'--disable-renderer-backgrounding',
	'--force-color-profile=srgb',
	'--metrics-recording-only',
	'--no-first-run',
	'--password-store=basic',
	'--use-mock-keychain',
	'--no-service-autorun',
	'--disable-search-engine-choice-screen',
	'--unsafely-disable-devtools-self-xss-warnings',
	'--enable-unsafe-swiftshader',
	'--disable-stack-profiler',
	'--disable-infobars',
	'--disable-sync',
	'--do-not-de-elevate'
];

/** uid -> session */
const sessions = new Map();

function detectChrome() {
	const candidates = [
		process.env.OCS_CHROME_BIN,
		'/opt/chrome/chrome/chrome',
		'/usr/bin/chromium',
		'/usr/bin/chromium-browser',
		'/usr/bin/google-chrome',
		'/usr/bin/google-chrome-stable'
	].filter(Boolean);
	for (const item of candidates) {
		try {
			if (fs.existsSync(item)) return item;
		} catch {}
	}
	return '';
}

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendJson(res, status, data) {
	const body = JSON.stringify(data);
	res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
	res.end(body);
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				reject(new Error('request body too large'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => {
			if (!chunks.length) return resolve({});
			try {
				resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
			} catch (err) {
				reject(new Error('invalid JSON body'));
			}
		});
		req.on('error', reject);
	});
}

function closeServer(server) {
	if (!server) return;
	try {
		server.close();
	} catch {}
}

/** 等待一个子进程退出（最多 timeoutMs），用于释放 profile 锁后再拉起新进程 */
function waitExit(proc, timeoutMs) {
	return new Promise((resolve) => {
		if (!proc || proc.exitCode !== null || proc.signalCode) {
			resolve();
			return;
		}
		let timer;
		const done = () => {
			clearTimeout(timer);
			resolve();
		};
		proc.once('exit', done);
		timer = setTimeout(done, timeoutMs);
		timer.unref?.();
	});
}

async function closeSession(uid) {
	const session = sessions.get(uid);
	if (!session) return;
	sessions.delete(uid);
	closeServer(session.proxy);
	const proc = session.proc;
	try {
		proc.kill('SIGTERM');
	} catch {}
	await waitExit(proc, 3000);
	if (proc.exitCode === null && !proc.signalCode) {
		try {
			proc.kill('SIGKILL');
		} catch {}
		await waitExit(proc, 2000);
	}
}

async function launchSession(params) {
	const uid = String(params?.uid || '').trim();
	const userDataDir = String(params?.userDataDir || '').trim();
	if (!uid) throw new Error('缺少 uid');
	if (!userDataDir || !path.isAbsolute(userDataDir)) throw new Error('userDataDir 必须是绝对路径');
	const chromeBin = detectChrome();
	if (!chromeBin) throw new Error('未找到 Chrome/Chromium 可执行文件');

	// 同 uid 旧会话先关闭，避免 profile 锁冲突
	await closeSession(uid);

	try {
		fs.mkdirSync(userDataDir, { recursive: true });
	} catch (err) {
		throw new Error('创建 userDataDir 失败：' + (err?.message || err));
	}
	// 清理上次异常退出遗留的 profile 锁（与 OCS cleanupOrphans 做的事情一致）
	for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie', 'DevToolsActivePort']) {
		try {
			fs.rmSync(path.join(userDataDir, name), { force: true });
		} catch {}
	}

	const extraArgs = Array.isArray(params?.args) ? params.args.filter((item) => typeof item === 'string') : [];
	const headless = params?.headless === true;
	const args = [
		...BASE_ARGS,
		`--user-data-dir=${userDataDir}`,
		'--remote-debugging-port=0',
		'--remote-allow-origins=*',
		'--no-sandbox',
		'--disable-setuid-sandbox',
		...(headless ? ['--headless', '--hide-scrollbars', '--mute-audio'] : []),
		...(params?.ignoreHTTPSErrors ? ['--ignore-certificate-errors'] : []),
		...extraArgs
	];

	const env = { ...process.env, DISPLAY: process.env.DISPLAY || ':99' };
	if (params?.tz) env.TZ = String(params.tz);

	const proc = spawn(chromeBin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
	let stderrTail = '';
	proc.stderr?.on('data', (chunk) => {
		stderrTail = (stderrTail + chunk.toString()).slice(-4000);
	});
	proc.stdout?.on('data', () => {});

	const session = { uid, proc, proxy: null, chromePort: 0, wsPath: '', userDataDir };
	sessions.set(uid, session);
	proc.on('exit', (code, signal) => {
		if (sessions.get(uid) === session) {
			sessions.delete(uid);
			closeServer(session.proxy);
		}
		console.log(`[chrome-broker] uid=${uid} 退出 code=${code} signal=${signal}`);
	});
	proc.on('error', (err) => {
		console.error(`[chrome-broker] uid=${uid} 启动失败：${err.message}`);
	});

	// Chrome 用 --remote-debugging-port=0 启动时会把实际端口写进 DevToolsActivePort
	const portFile = path.join(userDataDir, 'DevToolsActivePort');
	let devtools = null;
	const deadline = Date.now() + DEVTOOLS_WAIT_MS;
	while (Date.now() < deadline) {
		if (proc.exitCode !== null) {
			throw new Error(`Chrome 提前退出（code=${proc.exitCode}）：${stderrTail.slice(-800)}`);
		}
		try {
			const text = fs.readFileSync(portFile, 'utf8').trim();
			const [portText, wsPath] = text.split(/\r?\n/);
			const port = Number(portText);
			if (Number.isInteger(port) && port > 0 && wsPath) {
				devtools = { port, wsPath };
				break;
			}
		} catch {}
		await sleep(100);
	}
	if (!devtools) {
		await closeSession(uid);
		throw new Error(`Chrome 启动超时（未生成 DevToolsActivePort）：${stderrTail.slice(-800)}`);
	}

	// 每个会话一个 TCP 代理：Chrome 的 CDP 只监听 127.0.0.1，代理监听容器网络，
	// 这样不用让 Chrome 暴露端口，也避免 /json/version 里 127.0.0.1 的主机名问题。
	const proxy = net.createServer((client) => {
		const upstream = net.connect(devtools.port, '127.0.0.1');
		let headerDone = false;
		let pending = Buffer.alloc(0);
		client.on('data', (chunk) => {
			if (headerDone) {
				upstream.write(chunk);
				return;
			}
			pending = Buffer.concat([pending, chunk]);
			const end = pending.indexOf('\r\n\r\n');
			if (end === -1) return;
			// Chrome 的 DevTools 服务会校验 Host 头（要求 localhost 或 IP），
			// 代理在这里把 Host 改写成 127.0.0.1:<Chrome 端口>，WebSocket 握手后原样透传。
			const head = pending
				.slice(0, end)
				.toString('latin1')
				.replace(/^Host:[^\r\n]*/im, `Host: 127.0.0.1:${devtools.port}`);
			upstream.write(head + '\r\n\r\n');
			const rest = pending.slice(end + 4);
			if (rest.length) upstream.write(rest);
			headerDone = true;
			pending = Buffer.alloc(0);
		});
		upstream.pipe(client);
		client.on('error', () => upstream.destroy());
		upstream.on('error', () => client.destroy());
	});
	await new Promise((resolve, reject) => {
		proxy.once('error', reject);
		proxy.listen(0, '0.0.0.0', () => resolve());
	});
	const address = proxy.address();
	const proxyPort = typeof address === 'object' && address ? address.port : 0;
	if (!proxyPort) {
		await closeSession(uid);
		throw new Error('分配 CDP 代理端口失败');
	}
	session.proxy = proxy;
	session.chromePort = devtools.port;
	session.wsPath = devtools.wsPath;
	console.log(`[chrome-broker] uid=${uid} Chrome 就绪 cdp=${devtools.port} proxy=${proxyPort} headless=${headless}`);
	return { uid, port: proxyPort, wsPath: devtools.wsPath };
}

const server = http.createServer(async (req, res) => {
	const route = (req.url || '').split('?', 1)[0];
	if (req.method === 'GET' && route === '/healthz') {
		const chrome = detectChrome();
		sendJson(res, chrome ? 200 : 503, { ok: Boolean(chrome), chrome });
		return;
	}
	if (req.method === 'GET' && route === '/sessions') {
		sendJson(res, 200, {
			sessions: [...sessions.values()].map((item) => ({
				uid: item.uid,
				pid: item.proc.pid,
				chromePort: item.chromePort,
				running: item.proc.exitCode === null
			}))
		});
		return;
	}
	if (req.method === 'POST' && route === '/launch') {
		try {
			const body = await readBody(req);
			const result = await launchSession(body);
			sendJson(res, 200, result);
		} catch (err) {
			sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
		}
		return;
	}
	if (req.method === 'POST' && route === '/close') {
		try {
			const body = await readBody(req);
			const uid = String(body?.uid || '').trim();
			if (!uid) {
				sendJson(res, 400, { error: '缺少 uid' });
				return;
			}
			await closeSession(uid);
			sendJson(res, 200, { ok: true });
		} catch (err) {
			sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
		}
		return;
	}
	sendJson(res, 404, { error: 'not found' });
});

server.listen(PORT, '0.0.0.0', () => {
	console.log(`[chrome-broker] listening on 0.0.0.0:${PORT}, chrome=${detectChrome() || '(not found)'}`);
});

/**
 * 兼容用户脚本里硬编码的 http://localhost:15319/...（get-actions-key、/browser 等）。
 * 浏览器在 Chrome 容器里，localhost 指向本容器；这里把 15319 转发到 OCS 内部服务。
 * 只在本容器/容器网络内可达，15319 不映射到宿主机。
 */
const INNER_LISTEN_PORT = 15319;
const INNER_UPSTREAM_PORT = Number(process.env.OCS_INNER_PORT || 15319);
const OCS_BROWSER_SERVER_HOST = process.env.OCS_BROWSER_SERVER_HOST || 'ocs-web';
const innerProxy = net.createServer((client) => {
	const upstream = net.connect(INNER_UPSTREAM_PORT, OCS_BROWSER_SERVER_HOST);
	client.pipe(upstream);
	upstream.pipe(client);
	client.on('error', () => upstream.destroy());
	upstream.on('error', () => client.destroy());
});
innerProxy.on('error', (err) => {
	console.error(`[chrome-broker] localhost:${INNER_LISTEN_PORT} 转发启动失败：${err.message}`);
});
innerProxy.listen(INNER_LISTEN_PORT, '0.0.0.0', () => {
	console.log(
		`[chrome-broker] localhost:${INNER_LISTEN_PORT} -> ${OCS_BROWSER_SERVER_HOST}:${INNER_UPSTREAM_PORT}`
	);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
	process.on(signal, async () => {
		await Promise.allSettled([...sessions.keys()].map((uid) => closeSession(uid)));
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 1500).unref?.();
	});
}

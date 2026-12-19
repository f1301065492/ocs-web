import http from 'http';
import net from 'net';
import { WebSocketServer, WebSocket } from 'ws';
import { sessionFromRequest, setupRequired } from '../auth';
import { processManager, RuntimeEvent } from '../runtime/ProcessManager';
import { dispatchCall, RpcContext } from './handlers';
import { encodeFrame } from './protocol';
import { createLogger } from '../util/logger';
import { env } from '../env';

const logger = createLogger('ws');

interface ClientState {
	subscriptions: Map<string, any>;
	frameInFlight: Map<string, number>;
	logSubs: Set<string>;
	alive: boolean;
}

const states = new WeakMap<WebSocket, ClientState>();

function sendJson(socket: WebSocket, payload: any): void {
	if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
}

function sendError(socket: WebSocket, id: string, error: any): void {
	sendJson(socket, {
		type: 'error',
		id,
		error: {
			code: error?.code || 'INTERNAL',
			message: error?.message || String(error),
			stack: error?.stack
		}
	});
}

function broadcastEvent(event: RuntimeEvent): void {
	const payload = JSON.stringify({ type: 'event', event: event.event, uid: event.uid, data: event.data });
	for (const client of wss?.clients || []) {
		const state = states.get(client);
		if (!state || client.readyState !== WebSocket.OPEN) continue;
		if (event.event === 'log') {
			if (!event.uid || state.logSubs.has(event.uid)) client.send(payload);
			continue;
		}
		if (event.event === 'screencast-frame') continue;
		client.send(payload);
	}
}

function broadcastFrame(event: RuntimeEvent): void {
	const { uid, data } = event;
	if (!uid || !data?.data) return;
	let frame: Buffer | undefined;
	for (const client of wss?.clients || []) {
		const state = states.get(client);
		if (!state || client.readyState !== WebSocket.OPEN) continue;
		if (!state.subscriptions.has(uid)) continue;
		const inFlight = state.frameInFlight.get(uid) || 0;
		if (inFlight >= 2) continue; // 慢客户端丢帧，不拖累其他客户端
		try {
			if (!frame) frame = encodeFrame(uid, data.data, data.metadata);
			client.send(frame, { binary: true });
			state.frameInFlight.set(uid, inFlight + 1);
		} catch (e) {
			logger.warn('发送推流帧失败', e);
		}
	}
	// 服务端已消费该帧，立即释放 worker 的在途额度
	processManager.screencastConsumed(uid, 1);
}

let wss: WebSocketServer | undefined;

/**
 * 把 WebSocket 升级请求原样转发给容器内的 noVNC/websockify。
 * 只替换请求行与 Host，其余握手头（Sec-WebSocket-Key / Protocol 等）原样保留。
 */
function proxyWebSocket(
	host: string,
	port: number,
	upstreamPath: string,
	req: http.IncomingMessage,
	socket: any,
	head: Buffer
): void {
	const upstream = net.connect(port, host, () => {
		const lines = [`${req.method || 'GET'} ${upstreamPath} HTTP/1.1`];
		for (const [key, value] of Object.entries(req.headers)) {
			if (value === undefined || key.toLowerCase() === 'host') continue;
			lines.push(`${key}: ${Array.isArray(value) ? value.join(', ') : value}`);
		}
		lines.push(`Host: ${host}:${port}`);
		upstream.write(lines.join('\r\n') + '\r\n\r\n');
		if (head && head.length) upstream.write(head);
		upstream.pipe(socket);
		socket.pipe(upstream);
	});
	upstream.on('error', () => {
		try {
			socket.destroy();
		} catch {}
	});
	socket.on('error', () => {
		try {
			upstream.destroy();
		} catch {}
	});
	socket.on('close', () => {
		try {
			upstream.destroy();
		} catch {}
	});
}

export function startWsHub(server: http.Server): WebSocketServer {
	wss = new WebSocketServer({ noServer: true });
	processManager.onEvent((event) => {
		if (event.event === 'screencast-frame') broadcastFrame(event);
		else broadcastEvent(event);
	});

	server.on('upgrade', (req, socket, head) => {
		const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

		// noVNC 桌面：先校验 OCS 会话，再原样转发给容器内的 websockify（5900 不对外）
		if (url.pathname.endsWith('/websockify')) {
			if (!sessionFromRequest(req) || setupRequired) {
				socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
				socket.destroy();
				return;
			}
			proxyWebSocket(env.vncHost, env.vncPort, '/websockify', req, socket, head);
			return;
		}

		if (url.pathname !== '/ws') {
			socket.destroy();
			return;
		}
		const session = sessionFromRequest(req);
		if (!session || setupRequired) {
			socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
			socket.destroy();
			return;
		}
		// 会话 Cookie 为 SameSite=Strict，跨站不会携带；Origin 为 "null"（隐私扩展/衍生浏览器）时放行
		const origin = req.headers.origin;
		if (origin && origin !== 'null') {
			try {
				const originUrl = new URL(origin);
				const hostHeader = (req.headers.host || '').toLowerCase();
				const originHost = originUrl.host.toLowerCase();
				const sameOrigin = originHost === hostHeader;
				const sameHostname = originUrl.hostname.toLowerCase() === hostHeader.replace(/:\d+$/, '');
				if (!sameOrigin && !sameHostname) {
					socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
					socket.destroy();
					return;
				}
			} catch {
				socket.destroy();
				return;
			}
		}
		wss!.handleUpgrade(req, socket, head, (ws) => {
			wss!.emit('connection', ws, req, session);
		});
	});

	wss.on('connection', (socket: WebSocket, _req, session: { u: string }) => {
		const state: ClientState = {
			subscriptions: new Map(),
			frameInFlight: new Map(),
			logSubs: new Set(),
			alive: true
		};
		states.set(socket, state);

		const ctx: RpcContext = {
			socket,
			session,
			sendEvent: (event, uid, data) => sendJson(socket, { type: 'event', event, uid, data })
		};

		socket.on('pong', () => {
			state.alive = true;
		});
		socket.on('message', async (raw, isBinary) => {
			if (isBinary) return;
			let message: any;
			try {
				message = JSON.parse(raw.toString());
			} catch {
				sendError(socket, '', { code: 'INVALID_JSON', message: '消息不是合法 JSON' });
				return;
			}
			const type = message?.type;
			try {
				if (type === 'call') {
					if (!message.id || !message.ns || !message.method) {
						sendError(socket, String(message.id || ''), { code: 'INVALID_ARGUMENT', message: '缺少调用参数' });
						return;
					}
					const data = await dispatchCall(message.ns, message.method, message.args || [], ctx);
					sendJson(socket, { type: 'result', id: message.id, data: data ?? null });
				} else if (type === 'subscribe') {
					const uid = String(message.uid);
					state.subscriptions.set(uid, message.params || {});
					processManager.setScreencast(uid, true, message.params || {});
				} else if (type === 'unsubscribe') {
					const uid = String(message.uid);
					state.subscriptions.delete(uid);
					state.frameInFlight.delete(uid);
					const stillSubscribed = Array.from(wss?.clients || []).some((client) => {
						const s = states.get(client);
						return s && s.subscriptions.has(uid);
					});
					if (!stillSubscribed) {
						setTimeout(() => {
							const again = Array.from(wss?.clients || []).some((client) => {
								const s = states.get(client);
								return s && s.subscriptions.has(uid);
							});
							if (!again) processManager.setScreencast(uid, false);
						}, 2000);
					}
				} else if (type === 'ack') {
					const uid = String(message.uid);
					const count = Number(message.count) || 1;
					const current = state.frameInFlight.get(uid) || 0;
					state.frameInFlight.set(uid, Math.max(0, current - count));
				} else if (type === 'subscribe-logs') {
					state.logSubs.add(String(message.uid));
				} else if (type === 'unsubscribe-logs') {
					state.logSubs.delete(String(message.uid));
				} else if (type === 'ping') {
					sendJson(socket, { type: 'pong' });
				}
			} catch (e) {
				sendError(socket, String(message?.id || ''), e);
			}
		});
		socket.on('close', () => {
			for (const uid of state.subscriptions.keys()) {
				const stillSubscribed = Array.from(wss?.clients || []).some((client) => {
					const s = states.get(client);
					return s && s.subscriptions.has(uid);
				});
				if (!stillSubscribed) processManager.setScreencast(uid, false);
			}
			states.delete(socket);
		});
		socket.on('error', (e) => logger.warn('WS 连接错误', e));

		sendJson(socket, { type: 'hello', user: session.u, version: 1 });
	});

	const heartbeat = setInterval(() => {
		for (const client of wss?.clients || []) {
			const state = states.get(client);
			if (!state) continue;
			if (!state.alive) {
				client.terminate();
				continue;
			}
			state.alive = false;
			try {
				client.ping();
			} catch {}
		}
	}, 30_000);
	wss.on('close', () => clearInterval(heartbeat));

	logger.info('WebSocket 服务已启动');
	return wss;
}

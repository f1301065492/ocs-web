import type { RemoteMethods, LoggerCore } from '@ocs-desktop/common/web';

declare global {
	interface Window {
		__OCS_BOOTSTRAP__: any;
		__OCS_RPC__: RpcClient;
	}
}

export const bootstrap: any = (typeof window !== 'undefined' && window.__OCS_BOOTSTRAP__) || {};

interface Pending {
	resolve: (value: any) => void;
	reject: (error: any) => void;
	timer: ReturnType<typeof setTimeout>;
}

export interface FramePayload {
	uid: string;
	url: string;
	blob: Blob;
	jpeg: Uint8Array;
	metadata: any;
}

type EventHandler = (data: any, uid?: string) => void;
type FrameHandler = (frame: FramePayload) => void;

export class RpcClient {
	private ws?: WebSocket;
	private pending = new Map<string, Pending>();
	private seq = 0;
	private eventHandlers = new Map<string, Set<EventHandler>>();
	private frameHandlers = new Map<string, Set<FrameHandler>>();
	private subscriptions = new Map<string, any>();
	private subscriptionRefs = new Map<string, Set<string>>();
	private subscriptionParams = new Map<string, Map<string, any>>();
	private frameInFlight = new Map<string, number>();
	private readyPromise: Promise<void>;
	private readyResolve?: () => void;
	private reconnectTimer?: ReturnType<typeof setTimeout>;
	private closedByUser = false;
	connected = false;

	constructor() {
		this.readyPromise = new Promise((resolve) => (this.readyResolve = resolve));
		if (typeof window !== 'undefined') this.connect();
	}

	private connect(): void {
		const proto = location.protocol === 'https:' ? 'wss' : 'ws';
		const ws = new WebSocket(`${proto}://${location.host}/ws`);
		ws.binaryType = 'arraybuffer';
		this.ws = ws;
		ws.onopen = () => {
			this.connected = true;
			if (this.reconnectTimer) {
				clearTimeout(this.reconnectTimer);
				this.reconnectTimer = undefined;
			}
			this.readyResolve?.();
			for (const [uid, params] of this.subscriptions) {
				ws.send(JSON.stringify({ type: 'subscribe', uid, params }));
			}
		};
		ws.onclose = () => {
			this.connected = false;
			if (this.closedByUser) return;
			this.reconnectTimer = setTimeout(() => this.connect(), 1500);
		};
		ws.onerror = () => {};
		ws.onmessage = (event) => this.handleMessage(event.data);
	}

	private handleMessage(raw: any): void {
		if (typeof raw !== 'string') {
			this.handleFrame(raw);
			return;
		}
		let message: any;
		try {
			message = JSON.parse(raw);
		} catch {
			return;
		}
		if (message.type === 'result' || message.type === 'error') {
			const pending = this.pending.get(message.id);
			if (!pending) return;
			this.pending.delete(message.id);
			clearTimeout(pending.timer);
			if (message.type === 'error') {
				const error = new Error(message.error?.message || '远程调用失败');
				(error as any).code = message.error?.code;
				(error as any).stack = message.error?.stack;
				pending.reject(error);
			} else {
				pending.resolve(message.data);
			}
			return;
		}
		if (message.type === 'event') {
			const handlers = this.eventHandlers.get(message.event);
			if (handlers) {
				for (const handler of handlers) {
					try {
						handler(message.data, message.uid);
					} catch (e) {
						console.error(e);
					}
				}
			}
		}
	}

	private handleFrame(raw: ArrayBuffer | Blob): void {
		const parse = (buffer: ArrayBuffer) => {
			const bytes = new Uint8Array(buffer);
			if (bytes.length < 5 || bytes[0] !== 0x01) return;
			const headerLength = new DataView(buffer).getUint32(1);
			if (bytes.length < 5 + headerLength) return;
			const header = JSON.parse(new TextDecoder().decode(bytes.slice(5, 5 + headerLength)));
			const jpeg = bytes.slice(5 + headerLength);
			const blob = new Blob([jpeg], { type: 'image/jpeg' });
			const frame: FramePayload = {
				uid: header.uid,
				url: URL.createObjectURL(blob),
				blob,
				jpeg,
				metadata: header.metadata
			};
			const handlers = this.frameHandlers.get(header.uid);
			if (handlers) {
				for (const handler of handlers) {
					try {
						handler(frame);
					} catch (e) {
						console.error(e);
					}
				}
			}
			const inFlight = this.frameInFlight.get(header.uid) || 0;
			if (inFlight > 0) this.frameInFlight.set(header.uid, inFlight - 1);
			this.ws?.send(JSON.stringify({ type: 'ack', uid: header.uid, count: 1 }));
		};
		if (raw instanceof Blob) raw.arrayBuffer().then(parse);
		else parse(raw);
	}

	async ready(): Promise<void> {
		if (this.connected) return;
		await this.readyPromise;
	}

	async call(ns: string, method: string, args: any[], options?: { timeout?: number }): Promise<any> {
		await this.ready();
		const id = `r${++this.seq}`;
		const timeoutMs = options?.timeout ?? 30000;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`远程调用超时：${ns}.${method}`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer });
			try {
				this.ws!.send(JSON.stringify({ type: 'call', id, ns, method, args }));
			} catch (e) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(e);
			}
		});
	}

	on(event: string, handler: EventHandler): () => void {
		if (!this.eventHandlers.has(event)) this.eventHandlers.set(event, new Set());
		this.eventHandlers.get(event)!.add(handler);
		return () => this.eventHandlers.get(event)?.delete(handler);
	}

	onFrame(uid: string, handler: FrameHandler): () => void {
		if (!this.frameHandlers.has(uid)) this.frameHandlers.set(uid, new Set());
		this.frameHandlers.get(uid)!.add(handler);
		return () => this.frameHandlers.get(uid)?.delete(handler);
	}

	subscribe(uid: string, params?: any, key = 'default'): void {
		const refs = this.subscriptionRefs.get(uid) || new Set<string>();
		refs.add(key);
		this.subscriptionRefs.set(uid, refs);
		const byKey = this.subscriptionParams.get(uid) || new Map<string, any>();
		byKey.set(key, params || {});
		this.subscriptionParams.set(uid, byKey);
		const best = this.bestParams(uid);
		this.subscriptions.set(uid, best);
		if (this.ws?.readyState === WebSocket.OPEN) {
			this.frameInFlight.set(uid, 0);
			this.ws.send(JSON.stringify({ type: 'subscribe', uid, params: best }));
		}
	}

	unsubscribe(uid: string, key = 'default'): void {
		const refs = this.subscriptionRefs.get(uid);
		if (!refs) return;
		refs.delete(key);
		const byKey = this.subscriptionParams.get(uid);
		byKey?.delete(key);
		if (refs.size > 0) {
			const best = this.bestParams(uid);
			this.subscriptions.set(uid, best);
			if (this.ws?.readyState === WebSocket.OPEN) {
				this.ws.send(JSON.stringify({ type: 'subscribe', uid, params: best }));
			}
			return;
		}
		this.subscriptionRefs.delete(uid);
		this.subscriptionParams.delete(uid);
		this.subscriptions.delete(uid);
		this.frameInFlight.delete(uid);
		if (this.ws?.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify({ type: 'unsubscribe', uid }));
		}
	}

	/** 多订阅者共享同一路推流：查看器优先，其次取分辨率更高的参数 */
	private bestParams(uid: string): any {
		const byKey = this.subscriptionParams.get(uid);
		if (!byKey) return {};
		const viewer = byKey.get('viewer');
		if (viewer) return viewer;
		let best: any = {};
		for (const params of byKey.values()) {
			if ((params?.maxWidth || 0) >= (best?.maxWidth || 0)) best = params;
		}
		return best;
	}

	subscribeLogs(uid: string): void {
		if (this.ws?.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify({ type: 'subscribe-logs', uid }));
		}
	}

	unsubscribeLogs(uid: string): void {
		if (this.ws?.readyState === WebSocket.OPEN) {
			this.ws.send(JSON.stringify({ type: 'unsubscribe-logs', uid }));
		}
	}

	close(): void {
		this.closedByUser = true;
		this.ws?.close();
	}
}

export const rpc = new RpcClient();
if (typeof window !== 'undefined') window.__OCS_RPC__ = rpc;

function makeNamespace(name: string) {
	return {
		call: (method: string, ...args: any[]) => rpc.call(name, method, args),
		callSync: (method: string, ...args: any[]) => rpc.call(name, method, args),
		get: (property: string) => {
			if (name === 'path' && property === 'sep') return bootstrap.sep || '/';
			return bootstrap?.[name]?.[property];
		},
		set: (_property: string, _value: any) => undefined
	};
}

export const remote = {
	'electron-store': {
		get: (key: string) => (key === 'store' ? bootstrap.store : undefined),
		set: () => undefined
	},
	fs: makeNamespace('fs'),
	path: makeNamespace('path'),
	os: makeNamespace('os'),
	app: makeNamespace('app'),
	win: makeNamespace('win'),
	webContents: makeNamespace('webContents'),
	dialog: makeNamespace('dialog'),
	methods: makeNamespace('methods') as any,
	logger: makeNamespace('logger') as any,
	store: makeNamespace('store'),
	runtime: makeNamespace('runtime'),
	tree: makeNamespace('tree'),
	rpc,
	bootstrap
};

export type Remote = typeof remote;

export const FRAME_TYPE_SCREENCAST = 0x01;

export interface RpcCall {
	type: 'call';
	id: string;
	ns: string;
	method: string;
	args: any[];
}

export interface RpcSubscribe {
	type: 'subscribe';
	uid: string;
	params?: {
		everyNthFrame?: number;
		maxWidth?: number;
		maxHeight?: number;
		quality?: number;
		kind?: 'card' | 'viewer';
	};
}

export interface RpcUnsubscribe {
	type: 'unsubscribe';
	uid: string;
}

export interface RpcAck {
	type: 'ack';
	uid: string;
	count: number;
}

export interface RpcPing {
	type: 'ping';
}

export type ClientMessage = RpcCall | RpcSubscribe | RpcUnsubscribe | RpcAck | RpcPing;

export interface RpcResult {
	type: 'result';
	id: string;
	data: any;
}

export interface RpcError {
	type: 'error';
	id: string;
	error: { code: string; message: string; stack?: string };
}

export interface RpcEvent {
	type: 'event';
	event: string;
	uid?: string;
	data?: any;
}

/** 二进制帧：1 字节类型 | 4 字节 JSON 头长度 | JSON 头 {uid, metadata} | JPEG */
export function encodeFrame(uid: string, base64: string, metadata: any): Buffer {
	const jpeg = Buffer.from(base64, 'base64');
	const header = Buffer.from(JSON.stringify({ uid, metadata: metadata || null }), 'utf8');
	const out = Buffer.allocUnsafe(5 + header.length + jpeg.length);
	out[0] = FRAME_TYPE_SCREENCAST;
	out.writeUInt32BE(header.length, 1);
	header.copy(out, 5);
	jpeg.copy(out, 5 + header.length);
	return out;
}

export function decodeFrame(buf: Buffer): { uid: string; metadata: any; jpeg: Buffer } | null {
	if (!buf || buf.length < 5 || buf[0] !== FRAME_TYPE_SCREENCAST) return null;
	const headerLength = buf.readUInt32BE(1);
	if (buf.length < 5 + headerLength) return null;
	const header = JSON.parse(buf.slice(5, 5 + headerLength).toString('utf8'));
	return { uid: header.uid, metadata: header.metadata, jpeg: buf.slice(5 + headerLength) };
}

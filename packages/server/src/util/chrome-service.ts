import axios from 'axios';
import { env } from '../env';
import { createLogger } from './logger';

const logger = createLogger('chrome-service');

/** 是否配置了外部 Chrome 服务（ocs-chrome 容器） */
export function isRemoteChrome(): boolean {
	return Boolean(env.chromeApiUrl);
}

function baseUrl(): string {
	return env.chromeApiUrl.replace(/\/+$/, '');
}

export interface RemoteChromeSession {
	uid: string;
	/** OCS 侧可连接的代理端口（连接 ws://<chromeHost>:<port><wsPath>） */
	port: number;
	wsPath: string;
	wsEndpoint: string;
}

/**
 * 请求 Chrome 服务为某个 OCS 浏览器启动独立 Chrome 进程，返回 CDP WebSocket 地址。
 * 每个 OCS 浏览器实例对应一个独立 Chrome 进程（独立 user-data-dir / 扩展）。
 */
export async function launchRemoteChrome(params: {
	uid: string;
	userDataDir: string;
	args: string[];
	headless: boolean;
	tz?: string;
	ignoreHTTPSErrors?: boolean;
}): Promise<RemoteChromeSession> {
	if (!isRemoteChrome()) throw new Error('未配置 OCS_CHROME_API_URL');
	if (!env.chromeHost) throw new Error('无法解析 Chrome 服务主机名（请配置 OCS_CHROME_API_URL 或 OCS_CHROME_HOST）');
	const { data } = await axios.post(
		`${baseUrl()}/launch`,
		{
			uid: params.uid,
			userDataDir: params.userDataDir,
			args: params.args,
			headless: params.headless,
			tz: params.tz,
			ignoreHTTPSErrors: params.ignoreHTTPSErrors === true
		},
		{ timeout: 60_000 }
	);
	const port = Number(data?.port);
	const wsPath = String(data?.wsPath || '');
	if (!Number.isInteger(port) || port <= 0 || !wsPath) {
		throw new Error(`Chrome 服务返回异常：${JSON.stringify(data).slice(0, 500)}`);
	}
	const wsEndpoint = `ws://${env.chromeHost}:${port}${wsPath}`;
	logger.info(`已为 ${params.uid} 启动外部 Chrome：${wsEndpoint}`);
	return { uid: params.uid, port, wsPath, wsEndpoint };
}

/** 通知 Chrome 服务关闭某个浏览器实例的 Chrome 进程（失败只记日志，不阻塞关闭流程） */
export async function closeRemoteChrome(uid: string): Promise<void> {
	if (!isRemoteChrome()) return;
	try {
		await axios.post(
			`${baseUrl()}/close`,
			{ uid },
			{ timeout: 10_000 }
		);
	} catch (err) {
		logger.warn(`关闭外部 Chrome 失败（${uid}）：${err instanceof Error ? err.message : String(err)}`);
	}
}

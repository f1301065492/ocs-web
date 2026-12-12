import http from 'http';
import { env } from './env';
import { ensureDirs } from './store/paths';
import { initCrypto } from './store/crypto';
import { serverStore } from './store';
import { initAuth, setupRequired } from './auth';
import { processManager } from './runtime/ProcessManager';
import { createPublicApp } from './http/app';
import { createInnerApp } from './inner/server';
import { startWsHub } from './ws/server';
import { startRemoteApi } from './remote-api';
import { startIfEnabled as startSshTunnel, stop as stopSshTunnel } from './ext/ssh-tunnel';
import { stopDshNotify } from './ext/dsh/notify';
import { createLogger } from './util/logger';

const logger = createLogger('main');

function listen(server: http.Server, port: number, host: string): Promise<void> {
	return new Promise((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, host, () => {
			server.off('error', reject);
			logger.info(`监听 http://${host}:${port}`);
			resolve();
		});
	});
}

async function main(): Promise<void> {
	ensureDirs();
	initCrypto();
	serverStore.load();
	initAuth();
	processManager.cleanupOrphans();

	if (setupRequired) {
		logger.warn('尚未设置管理员密码：请访问 /setup 完成初始化，或设置 OCS_ADMIN_PASSWORD');
	}

	const innerServer = http.createServer(createInnerApp());
	await listen(innerServer, env.innerPort, env.innerHost);

	const webServer = http.createServer(createPublicApp());
	startWsHub(webServer);
	await listen(webServer, env.webPort, '0.0.0.0');

	let remoteApi: { close: () => Promise<void> } | undefined;
	try {
		remoteApi = await startRemoteApi();
	} catch (e) {
		logger.error('远程 API 启动失败（不影响 Web）', e);
	}

	// 隧道依赖远程 API 已经在监听，所以放在它之后；失败不影响 Web 启动
	void startSshTunnel();

	logger.info(`OCS Web 已启动：http://0.0.0.0:${env.webPort}`);
	logger.info(`内部服务：http://${env.innerHost}:${env.innerPort}`);
	if (env.apiEnabled) logger.info(`远程 API：https://0.0.0.0:${env.apiPort}/api/v1`);

	let shuttingDown = false;
	const shutdown = async (signal: string) => {
		if (shuttingDown) return;
		shuttingDown = true;
		logger.info(`收到 ${signal}，正在关闭...`);
		try {
			await processManager.closeAll();
		} catch {}
		try {
			await stopSshTunnel();
		} catch {}
		try {
			stopDshNotify();
		} catch {}
		try {
			await remoteApi?.close();
		} catch {}
		innerServer.close();
		webServer.close();
		setTimeout(() => process.exit(0), 500);
	};
	process.on('SIGTERM', () => shutdown('SIGTERM'));
	process.on('SIGINT', () => shutdown('SIGINT'));
	process.on('unhandledRejection', (reason) => {
		logger.error('未处理的 Promise rejection', reason);
	});
	process.on('uncaughtException', (error) => {
		logger.error('未捕获异常', error);
	});
}

main().catch((e) => {
	logger.error('启动失败', e);
	process.exit(1);
});

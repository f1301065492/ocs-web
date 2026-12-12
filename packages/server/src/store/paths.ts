import path from 'path';
import fs from 'fs';
import { env } from '../env';

export const paths = {
	root: env.dataDir,
	configFile: path.join(env.dataDir, 'config.json'),
	authFile: path.join(env.dataDir, 'auth.json'),
	sessionKeyFile: path.join(env.dataDir, 'session.key'),
	secretKeyFile: path.join(env.dataDir, 'secret.key'),
	profiles: path.join(env.dataDir, 'profiles'),
	downloads: path.join(env.dataDir, 'downloads'),
	extensions: path.join(env.dataDir, 'downloads', 'extensions'),
	userscripts: path.join(env.dataDir, 'userscripts'),
	previews: path.join(env.dataDir, 'previews'),
	logs: path.join(env.dataDir, 'logs'),
	cache: path.join(env.dataDir, 'cache'),
	ocsCache: path.join(env.dataDir, 'cache', 'ocs'),
	remoteApi: path.join(env.dataDir, 'remote-api'),
	sshTunnel: path.join(env.dataDir, 'ssh-tunnel'),
	sshTunnelKey: path.join(env.dataDir, 'ssh-tunnel', 'id_ed25519'),
	sshTunnelKnownHosts: path.join(env.dataDir, 'ssh-tunnel', 'known_hosts'),
	tmp: path.join(env.dataDir, 'tmp'),
	run: path.join(env.dataDir, 'run'),
	runtimeFile: path.join(env.dataDir, 'run', 'runtime.json')
};

/** 原桌面版 store.paths 结构（前端依赖） */
export function storePaths() {
	return {
		'app-path': env.dataDir,
		'user-data-path': env.dataDir,
		'exe-path': process.execPath,
		'logs-path': paths.logs,
		'config-path': paths.configFile,
		userDataDirsFolder: paths.profiles,
		downloadFolder: paths.downloads,
		extensionsFolder: paths.extensions
	};
}

export function ensureDirs(): void {
	for (const dir of [
		env.dataDir,
		paths.profiles,
		paths.downloads,
		paths.extensions,
		paths.userscripts,
		paths.previews,
		paths.logs,
		paths.cache,
		paths.ocsCache,
		paths.remoteApi,
		paths.sshTunnel,
		paths.tmp,
		paths.run
	]) {
		fs.mkdirSync(dir, { recursive: true });
	}
}

/** 可被 fs RPC 访问的根目录白名单 */
export const FS_ALLOWED_ROOTS = [
	paths.profiles,
	paths.downloads,
	paths.extensions,
	paths.userscripts,
	paths.previews,
	paths.logs,
	paths.tmp
];

/** 可写根目录 */
export const FS_WRITABLE_ROOTS = [paths.tmp, paths.userscripts, paths.downloads, paths.extensions, paths.profiles, paths.previews, paths.logs];

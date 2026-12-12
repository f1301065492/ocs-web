import fs from 'fs';
import path from 'path';
import dayjs from 'dayjs';
import { env } from '../env';

type Level = 'info' | 'warn' | 'error' | 'debug';

function logDir(): string {
	return path.join(env.dataDir, 'logs', dayjs().format('YYYY-MM-DD'));
}

function write(level: Level, name: string, args: any[]): void {
	const line = `[${dayjs().format('YYYY-MM-DD HH:mm:ss.SSS')}] [${level}] [${name}] ${args
		.map((a) => {
			if (a instanceof Error) return a.stack || a.message;
			if (typeof a === 'string') return a;
			try {
				return JSON.stringify(a);
			} catch {
				return String(a);
			}
		})
		.join(' ')}\n`;
	if (level === 'error') console.error(line.trimEnd());
	else if (level === 'warn') console.warn(line.trimEnd());
	else if (env.isDev) console.log(line.trimEnd());
	try {
		const dir = logDir();
		fs.mkdirSync(dir, { recursive: true });
		fs.appendFileSync(path.join(dir, `${name}.log`), line);
	} catch {
		// 日志写入失败不影响主流程
	}
}

export class LoggerImpl {
	private name: string;
	constructor(name: string) {
		this.name = name;
	}
	debug(...args: any[]): void {
		write('debug', this.name, args);
	}
	info(...args: any[]): void {
		write('info', this.name, args);
	}
	log(...args: any[]): void {
		write('info', this.name, args);
	}
	warn(...args: any[]): void {
		write('warn', this.name, args);
	}
	error(...args: any[]): void {
		write('error', this.name, args);
	}
}

/** 兼容原 app 代码的 `Logger('name')` 工厂调用 */
export function Logger(name: string): LoggerImpl {
	return new LoggerImpl(name);
}

export function createLogger(name: string): LoggerImpl {
	return new LoggerImpl(name);
}

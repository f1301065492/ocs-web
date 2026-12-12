import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createLogger } from '../../util/logger';
import { resolveDshHome } from './bridge';

const execFileAsync = promisify(execFile);
const logger = createLogger('dsh-im');

/**
 * 让飞书机器人支持 `/ocs` 命令（本地执行、不经过模型）。
 *
 * DSH 的 IM 插件实际加载的是打包产物 `lib/index.js`（package.json main），
 * 不是 `src/`。这里在飞书桥接的命令分支里插入一段拦截；IM 插件升级会覆盖，
 * 所以做成设置页可重复执行的一键操作。
 *
 * 注意：补丁依赖插件的私有字段（#r / #P / #A / #m）和锚点文本，
 * 插件换版本就会失效——锚点数量校验是唯一的版本安全网。
 */

const MARK_START = '/* ocs-im:start */';
const MARK_END = '/* ocs-im:end */';
const ANCHOR = 'if(d==="/compact"){';
const PROFILE_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 补丁里要引用插件的两个私有成员：回复方法（如 `this.#k`）和消息对象变量（如 `t`）。
 *
 * 这两个名字随插件版本变过（旧版是 `this.#P` 和 `A`），写死就会在运行时抛
 * ReferenceError —— 表现是机器人对 `/ocs` 完全没反应，也没有报错。
 * 所以改成从锚点前面的真实代码里提取，换版本也不会静默失效。
 */
function detectConventions(source: string, anchorAt: number): { reply: string; env: string } | null {
	const before = source.slice(Math.max(0, anchorAt - 4000), anchorAt);
	const re = /this\.#(\w+)\((\w+)\.message\.chat_id/g;
	let last: RegExpExecArray | null = null;
	let m: RegExpExecArray | null;
	while ((m = re.exec(before))) last = m;
	return last ? { reply: last[1], env: last[2] } : null;
}

function buildPatchBlock(reply: string, env: string): string {
	const send = (text: string) => `await this.#${reply}(${env}.message.chat_id,${text},{replyTo:${env}.message.message_id})`;
	return [
		MARK_START,
		'if(/^\\/ocs(?:\\s|$)/i.test(String(d||"").trim())){',
		'const _ocsSession=typeof this.#r?.sessionFor==="function"?this.#r.sessionFor(o):null;',
		`if(typeof _ocsSession!=="string"||!_ocsSession){${send('"当前聊天还没有会话，请先发送一条普通消息再使用 /ocs。"')};return}`,
		'try{let _ocsExec;const _ocsCmd=String(d).trim();',
		'if(typeof this.#A?.workspaceSession==="function"){const _ocsScoped=this.#A.workspaceSession(_ocsSession,o);_ocsExec=typeof _ocsScoped?.executeCommand==="function"?await _ocsScoped.executeCommand(_ocsCmd,{signal:this.#m}):void 0}',
		'else if(typeof this.#A?.executeCommand==="function"){_ocsExec=await this.#A.executeCommand(_ocsSession,_ocsCmd,{signal:this.#m})}',
		`if(!_ocsExec){${send('"当前 Harness 执行不了 /ocs（需要先在 DSH 里安装 /ocs 命令插件）。"')};return}`,
		'const _ocsResult=_ocsExec.result;',
		'const _ocsOut=(_ocsResult&&_ocsResult.text)||(_ocsResult&&_ocsResult.kind==="error"?"命令执行失败":"命令已执行");',
		send('_ocsOut'),
		`}catch(_ocsErr){${send('"执行 /ocs 失败："+(_ocsErr?.message||String(_ocsErr))')}}`,
		'return}',
		MARK_END
	].join('');
}

export interface ImPatchInput {
	dshHome?: string;
	profile?: string;
}

export interface ImPatchStatus {
	/** 飞书桥接打包文件 */
	file: string;
	/** 文件是否存在（IM 插件是否安装） */
	exists: boolean;
	/** 是否已写入受管补丁 */
	patched: boolean;
	/** 当前用户是否可写 */
	writable: boolean;
}

export interface ImPatchResult {
	file: string;
	backup: string;
	patched: boolean;
}

function bridgeFile(input?: ImPatchInput): { file: string; profile: string } {
	const profile = String(input?.profile || 'web').trim();
	if (!PROFILE_RE.test(profile)) {
		throw new Error('profile 名不合法（只允许字母、数字、下划线、连字符）');
	}
	const home = resolveDshHome(input?.dshHome);
	return { file: path.join(home, 'profiles', profile, 'node_modules', '@xmanrui', 'dsh-im', 'lib', 'index.js'), profile };
}

export function imPatchStatus(input?: ImPatchInput): ImPatchStatus {
	let file = '';
	try {
		file = bridgeFile(input).file;
	} catch {
		return { file: '', exists: false, patched: false, writable: false };
	}
	let exists = false;
	let patched = false;
	let writable = false;
	try {
		exists = fs.existsSync(file);
		if (exists) {
			patched = fs.readFileSync(file, 'utf8').includes(MARK_START);
			try {
				fs.accessSync(file, fs.constants.W_OK);
				writable = true;
			} catch {
				writable = false;
			}
		}
	} catch {
		// 读不到就按不存在处理，界面会给出提示
	}
	return { file, exists, patched, writable };
}

async function checkSyntax(file: string): Promise<void> {
	await execFileAsync(process.execPath, ['--check', file], { timeout: 15_000 });
}

function uniqueBackup(file: string): string {
	const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..*$/, '').replace('T', '-');
	let backup = `${file}.bak-${stamp}`;
	let seq = 1;
	while (fs.existsSync(backup)) backup = `${file}.bak-${stamp}-${seq++}`;
	return backup;
}

function permissionHint(err: unknown, file: string): string {
	const code = (err as { code?: string })?.code;
	const message = err instanceof Error ? err.message : String(err);
	if (code === 'EACCES' || code === 'EPERM') {
		return `没有权限写入 ${file}（${code}）。请在宿主机上把 DSH 数据目录的属主改成 1001，再重试。`;
	}
	return `写入 ${file} 失败：${message}`;
}

/**
 * 写入 / 修复飞书桥接补丁（幂等）。
 * 出错一律抛异常，写坏时自动回滚到备份。
 */
export async function patchImBridge(input?: ImPatchInput): Promise<ImPatchResult> {
	const { file } = bridgeFile(input);
	if (!fs.existsSync(file)) {
		throw Object.assign(new Error(`没有找到 IM 插件：${file}（先在 DSH 里安装并启用飞书机器人）`), { code: 'DSH_IM_MISSING' });
	}

	let source: string;
	try {
		source = fs.readFileSync(file, 'utf8');
	} catch (err) {
		throw Object.assign(new Error(permissionHint(err, file)), { code: 'DSH_IM_READ_FAILED' });
	}

	// 幂等：先移除旧的受管块
	const startAt = source.indexOf(MARK_START);
	if (startAt >= 0) {
		const endAt = source.indexOf(MARK_END, startAt);
		if (endAt < 0) {
			throw Object.assign(new Error('发现不完整的受管块，未修改文件（请先恢复 IM 插件或重装）'), { code: 'DSH_IM_CORRUPT' });
		}
		source = source.slice(0, startAt) + source.slice(endAt + MARK_END.length);
	}

	const anchorAt = source.indexOf(ANCHOR);
	const anchorCount = source.split(ANCHOR).length - 1;
	if (anchorCount !== 1 || anchorAt < 0) {
		throw Object.assign(new Error(`飞书命令分支锚点数量异常（${anchorCount}），IM 插件版本可能已变化，暂不写入`), {
			code: 'DSH_IM_ANCHOR'
		});
	}

	const conv = detectConventions(source, anchorAt);
	if (!conv) {
		throw Object.assign(
			new Error('无法从 IM 插件源码里识别「回复方法」和「消息变量」，已停止写入（插件版本变化较大，需要人工适配）'),
			{ code: 'DSH_IM_CONVENTIONS' }
		);
	}

	source = source.slice(0, anchorAt) + buildPatchBlock(conv.reply, conv.env) + source.slice(anchorAt);

	const backup = uniqueBackup(file);
	try {
		fs.copyFileSync(file, backup);
		fs.writeFileSync(file, source, 'utf8');
	} catch (err) {
		throw Object.assign(new Error(permissionHint(err, file)), { code: 'DSH_IM_WRITE_FAILED' });
	}

	try {
		await checkSyntax(file);
	} catch (err) {
		try {
			fs.copyFileSync(backup, file);
		} catch {
			// 回滚失败也把原始错误抛出去
		}
		const detail = (err as { stderr?: string; message?: string })?.stderr || (err as Error)?.message || String(err);
		throw Object.assign(new Error(`语法检查失败，已回滚：${String(detail).trim().slice(0, 500)}`), { code: 'DSH_IM_SYNTAX' });
	}

	logger.info(`已写入 IM 桥接补丁：${file}`);
	return { file, backup, patched: true };
}

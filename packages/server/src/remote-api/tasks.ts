import crypto from 'crypto';
import { createLogger } from '../util/logger';
import { getRemoteApiConfig } from './config';
import { processManager } from '../runtime/ProcessManager';
import { broadcast } from './events';

const logger = createLogger('remote-api');

export type TaskState = 'queued' | 'running' | 'succeeded' | 'failed' | 'timeout' | 'unknown';
export type TaskKind = 'launch' | 'close' | 'relaunch';
export type TaskPhase =
	| 'queued'
	| 'precheck'
	| 'checking-scripts'
	| 'installing-scripts'
	| 'launching'
	| 'launched'
	| 'closing'
	| 'closed';

const TASK_PHASE: Record<TaskKind, { start: TaskPhase; end: TaskPhase }> = {
	launch: { start: 'precheck', end: 'launched' },
	close: { start: 'closing', end: 'closed' },
	relaunch: { start: 'precheck', end: 'launched' }
};

function timeoutFor(kind: TaskKind): number {
	const config = getRemoteApiConfig();
	return kind === 'close' ? config.closeTimeoutMs : config.launchTimeoutMs;
}

const TIMEOUT_CODE: Record<TaskKind, 'LAUNCH_TIMEOUT' | 'CLOSE_TIMEOUT' | 'RELAUNCH_TIMEOUT'> = {
	launch: 'LAUNCH_TIMEOUT',
	close: 'CLOSE_TIMEOUT',
	relaunch: 'RELAUNCH_TIMEOUT'
};

export interface RemoteTask {
	taskId: string;
	kind: TaskKind;
	uid: string;
	clientToken?: string;
	state: TaskState;
	phase: TaskPhase;
	message?: string;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	error?: { code: string; message: string };
	result?: unknown;
}

const TERMINAL_STATES: TaskState[] = ['succeeded', 'failed', 'timeout', 'unknown'];
const TERMINAL_TTL_MS = 30 * 60 * 1000;
const MAX_TASKS = 1000;

const tasks = new Map<string, RemoteTask>();
const inflightByUid = new Map<string, string>();

export function isTerminal(state: TaskState): boolean {
	return TERMINAL_STATES.includes(state);
}

function recycle(): void {
	const now = Date.now();
	for (const [id, task] of tasks) {
		if (isTerminal(task.state) && task.finishedAt && now - task.finishedAt > TERMINAL_TTL_MS) {
			tasks.delete(id);
		}
	}
	if (tasks.size > MAX_TASKS) {
		const finished = [...tasks.values()]
			.filter((task) => isTerminal(task.state))
			.sort((a, b) => (a.finishedAt ?? a.createdAt) - (b.finishedAt ?? b.createdAt));
		for (const task of finished) {
			if (tasks.size <= MAX_TASKS) break;
			tasks.delete(task.taskId);
		}
	}
}

export function getInflightTaskId(uid: string): string | undefined {
	const taskId = inflightByUid.get(uid);
	if (!taskId) return undefined;
	const task = tasks.get(taskId);
	if (!task) {
		inflightByUid.delete(uid);
		return undefined;
	}
	return taskId;
}

export function createTask(kind: TaskKind, uid: string, clientToken?: string): RemoteTask {
	recycle();
	const task: RemoteTask = {
		taskId: crypto.randomUUID(),
		kind,
		uid,
		clientToken,
		state: 'queued',
		phase: 'queued',
		createdAt: Date.now()
	};
	tasks.set(task.taskId, task);
	inflightByUid.set(uid, task.taskId);
	execute(task).catch((err) => logger.error(`任务 ${task.taskId} 执行异常: ${String(err)}`));
	return task;
}

function broadcastTask(task: RemoteTask): void {
	broadcast('task', {
		taskId: task.taskId,
		kind: task.kind,
		uid: task.uid,
		state: task.state,
		phase: task.phase,
		message: task.message,
		error: task.error
	});
}

async function runTask(task: RemoteTask): Promise<void> {
	if (task.kind === 'launch') {
		await processManager.launch(task.uid, { taskId: task.taskId });
	} else if (task.kind === 'close') {
		await processManager.close(task.uid);
	} else {
		await processManager.close(task.uid);
		await processManager.launch(task.uid, { taskId: task.taskId });
	}
}

async function execute(task: RemoteTask): Promise<void> {
	const phases = TASK_PHASE[task.kind];
	task.state = 'running';
	task.startedAt = Date.now();
	task.phase = phases.start;
	broadcastTask(task);

	const timeoutMs = timeoutFor(task.kind);
	let timer: NodeJS.Timeout | undefined;
	try {
		const result = await Promise.race([
			runTask(task).then(() => ({ ok: true as const })),
			new Promise<{ ok: false }>((resolve) => {
				timer = setTimeout(() => resolve({ ok: false }), timeoutMs);
			})
		]);
		if (!result.ok) {
			task.state = 'timeout';
			task.error = {
				code: TIMEOUT_CODE[task.kind],
				message: '操作超时，实际结果未知。请调用 GET /api/v1/browsers/:uid 复核状态，勿盲目重试'
			};
		} else {
			task.state = 'succeeded';
			task.phase = phases.end;
			task.result = { uid: task.uid, status: task.kind === 'close' ? 'closed' : 'launched' };
		}
	} catch (err) {
		const code = (err as { code?: unknown })?.code;
		task.state = 'failed';
		task.error = {
			code: typeof code === 'string' && code ? code : 'INTERNAL',
			message: err instanceof Error ? err.message : String(err)
		};
		logger.warn(`任务 ${task.taskId} [${task.kind} ${task.uid}] 结束: ${task.state}`);
	} finally {
		if (timer) clearTimeout(timer);
		task.finishedAt = Date.now();
		inflightByUid.delete(task.uid);
		broadcastTask(task);
	}
}

export function getTask(taskId: string): RemoteTask | undefined {
	return tasks.get(taskId);
}

export function listTasks(): RemoteTask[] {
	return [...tasks.values()];
}

export function setTaskProgress(taskId: string, phase: string, message?: string): void {
	const task = tasks.get(taskId);
	if (!task || isTerminal(task.state)) return;
	task.phase = phase as TaskPhase;
	if (message) task.message = message;
	broadcastTask(task);
}

export async function waitForTask(taskId: string, maxWaitMs: number): Promise<RemoteTask | undefined> {
	const deadline = Date.now() + maxWaitMs;
	for (;;) {
		const task = tasks.get(taskId);
		if (!task || isTerminal(task.state) || Date.now() >= deadline) return task;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
}

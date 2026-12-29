<template>
	<a-modal
		:visible="visible"
		:footer="false"
		:header="false"
		:width="'100%'"
		:mask-closable="false"
		fullscreen
		unmount-on-close
		@cancel="close"
	>
		<div class="viewer">
			<div class="viewer-toolbar">
				<div class="viewer-title">
					<GlobeIcon />
					<span class="name">{{ browserName }}</span>
					<a-tag size="small" :color="process?.status === 'launched' ? 'green' : 'gray'">
						{{ process?.status || 'closed' }}
					</a-tag>
				</div>
				<div class="viewer-nav">
					<a-button size="mini" :disabled="!isLive" @click="goBack"><ArrowLeftIcon /></a-button>
					<a-button size="mini" :disabled="!isLive" @click="goForward"><ArrowRightIcon /></a-button>
					<a-button size="mini" :disabled="!isLive" @click="reload"><RefreshCwIcon /></a-button>
					<a-input
						v-model="urlInput"
						size="mini"
						class="url-input"
						placeholder="输入网址后回车"
						:disabled="!isLive"
						@press-enter="navigate"
					>
						<template #prefix><LinkIcon /></template>
					</a-input>
					<a-button size="mini" :disabled="!isLive" @click="newTab"><PlusIcon /> 新标签</a-button>
					<a-button size="mini" :disabled="!isLive" @click="closeTab"><XIcon /> 关闭标签</a-button>
					<a-button size="mini" :disabled="!isLive" @click="openVnc">VNC 桌面</a-button>
					<a-button size="mini" @click="toggleFullscreen"><MaximizeIcon /></a-button>
					<a-button size="mini" status="danger" @click="close"><XIcon /> 关闭</a-button>
				</div>
				<div class="viewer-tabs">
					<button
						v-for="page of process?.pages || []"
						:key="page.url"
						class="tab"
						:class="{ active: page.url === process?.screencastPageUrl }"
						:title="page.url"
						@click="activate(page.url)"
					>
						<span class="tab-title">{{ page.title || page.url }}</span>
					</button>
				</div>
			</div>

			<div ref="stageRef" class="viewer-stage" @click="focusKeyboard">
				<div v-if="!isLive" class="viewer-placeholder">
					<HourglassIcon />
					<span>浏览器未运行或正在启动</span>
				</div>
				<canvas ref="canvasRef" class="viewer-canvas" @contextmenu.prevent />
				<div
					class="viewer-input"
					@pointerdown="onPointerDown"
					@pointermove="onPointerMove"
					@pointerup="onPointerUp"
					@pointercancel="onPointerUp"
					@wheel.prevent="onWheel"
					@contextmenu.prevent
				></div>
				<div v-if="cursorVisible" class="viewer-cursor" :style="{ left: cursorX + 'px', top: cursorY + 'px' }"></div>
				<textarea
					ref="keyboardRef"
					class="viewer-keyboard"
					@keydown="onKeyDown"
					@keyup="onKeyUp"
					@compositionstart="onCompositionStart"
					@compositionupdate="onCompositionUpdate"
					@compositionend="onCompositionEnd"
					@input="onInput"
					@paste="onPaste"
				></textarea>
			</div>

			<div class="viewer-footer">
				<span>提示：点击画面获取键盘焦点；中文输入法可直接输入。Ctrl+W / Ctrl+T 等浏览器级快捷键无法透传，请使用上方按钮。</span>
			</div>
		</div>
	</a-modal>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import { Message } from '@arco-design/web-vue';
import {
	ArrowLeftIcon,
	ArrowRightIcon,
	GlobeIcon,
	HourglassIcon,
	LinkIcon,
	MaximizeIcon,
	PlusIcon,
	RefreshCwIcon,
	XIcon
} from 'lucide-vue-next';
import { rpc } from '../../utils/remote';
import { csrfHeaders } from '../../utils/csrf';
import { Process } from '../../utils/process';
import { Browser } from '../../fs/browser';
import { closeBrowserViewer } from '../../utils/viewer';

const props = defineProps<{
	visible: boolean;
	uid: string;
}>();
const emit = defineEmits<{ (e: 'update:visible', value: boolean): void }>();

const canvasRef = ref<HTMLCanvasElement>();
const stageRef = ref<HTMLElement>();
const keyboardRef = ref<HTMLTextAreaElement>();
const urlInput = ref('');
const cursorVisible = ref(false);
const cursorX = ref(0);
const cursorY = ref(0);

const process = computed(() => (props.uid ? Process.from(props.uid) : undefined));
const browserName = computed(() => Browser.from(props.uid)?.name || props.uid);
const isLive = computed(() => process.value?.status === 'launched');

let offFrame: (() => void) | undefined;
let offDialog: (() => void) | undefined;
let offFileChooser: (() => void) | undefined;
let lastPointerMove = 0;
let lastPointerPayload: any = undefined;
let moveTimer: ReturnType<typeof setTimeout> | undefined;
let drawing = false;
let pendingFrame: any = undefined;
let composing = false;
let refreshTimer: ReturnType<typeof setTimeout> | undefined;

/** 输入后主动补一帧：CDP screencast 对光标/文本变化不一定即时产帧 */
function scheduleFrameRefresh(): void {
	if (refreshTimer) clearTimeout(refreshTimer);
	refreshTimer = setTimeout(async () => {
		refreshTimer = undefined;
		if (!props.uid) return;
		try {
			const shot = await rpc.call('runtime', 'screenshot', [
				props.uid,
				{ format: 'jpeg', quality: 75, pageUrl: process.value?.screencastPageUrl || undefined }
			]);
			if (!shot?.base64) return;
			const bytes = Uint8Array.from(atob(shot.base64), (c) => c.charCodeAt(0));
			drawFrame({ blob: new Blob([bytes], { type: 'image/jpeg' }) });
		} catch {}
	}, 250);
}

const KEY_CODES: Record<string, number> = {
	Backspace: 8,
	Tab: 9,
	Enter: 13,
	Shift: 16,
	Control: 17,
	Alt: 18,
	Pause: 19,
	CapsLock: 20,
	Escape: 27,
	' ': 32,
	PageUp: 33,
	PageDown: 34,
	End: 35,
	Home: 36,
	ArrowLeft: 37,
	ArrowUp: 38,
	ArrowRight: 39,
	ArrowDown: 40,
	Insert: 45,
	Delete: 46,
	Meta: 91
};

function modifiers(event: KeyboardEvent | PointerEvent | WheelEvent): number {
	return (event.altKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.metaKey ? 4 : 0) | (event.shiftKey ? 8 : 0);
}

function subscribe(): void {
	if (!props.uid) return;
	rpc.subscribe(
		props.uid,
		{
			everyNthFrame: 2,
			maxWidth: 2560,
			maxHeight: 1440,
			quality: 85,
			kind: 'viewer'
		},
		'viewer'
	);
	const current = process.value?.screencastPageUrl;
	if (current) urlInput.value = current;
}

function close(): void {
	emit('update:visible', false);
	closeBrowserViewer();
	if (props.uid) rpc.unsubscribe(props.uid, 'viewer');
}

function focusKeyboard(): void {
	keyboardRef.value?.focus({ preventScroll: true });
}

function normalized(event: PointerEvent | WheelEvent): { x: number; y: number } {
	const rect = stageRef.value?.getBoundingClientRect();
	if (!rect) return { x: 0, y: 0 };
	const canvas = canvasRef.value;
	const target = canvas?.getBoundingClientRect();
	const box = target && target.width > 0 ? target : rect;
	return {
		x: Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)),
		y: Math.min(1, Math.max(0, (event.clientY - box.top) / box.height))
	};
}

let inputFailures = 0;

function sendMouse(type: string, event: PointerEvent | WheelEvent, extra: any = {}): void {
	if (!props.uid) return;
	const { x, y } = normalized(event);
	rpc
		.call('runtime', 'input', [
			props.uid,
			'mouse',
			{
				type,
				x,
				y,
				button: extra.button ?? (type === 'mouseMoved' ? 'none' : 'left'),
				buttons: extra.buttons ?? 0,
				clickCount: extra.clickCount ?? 1,
				modifiers: modifiers(event),
				deltaX: extra.deltaX ?? 0,
				deltaY: extra.deltaY ?? 0
			}
		])
		.then(() => {
			inputFailures = 0;
		})
		.catch((e) => {
			// 输入通道异常时不再静默：连续失败提示一次，避免"点了没反应"无从排查
			if (++inputFailures === 3) {
				Message.error('输入通道异常：' + (e?.message || '连接已断开') + '，请刷新页面后重试');
			}
		});
	scheduleFrameRefresh();
}

function onPointerDown(event: PointerEvent): void {
	focusKeyboard();
	cursorVisible.value = true;
	cursorX.value = event.offsetX;
	cursorY.value = event.offsetY;
	const button = event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left';
	const buttons = event.button === 2 ? 2 : event.button === 1 ? 4 : 1;
	sendMouse('mousePressed', event, { button, buttons, clickCount: clickCountFor(event) });
	// 必须在接收事件的元素上捕获：捕获后事件只派发给捕获目标，
	// 若在祖先 stage 上捕获，pointerup 就再也到不了 .viewer-input，页面收不到抬手事件
	try {
		(event.currentTarget as Element | null)?.setPointerCapture?.(event.pointerId);
	} catch {}
}

function onPointerUp(event: PointerEvent): void {
	const button = event.button === 2 ? 'right' : event.button === 1 ? 'middle' : 'left';
	sendMouse('mouseReleased', event, { button, buttons: 0, clickCount: clickCountFor(event) });
	try {
		(event.currentTarget as Element | null)?.releasePointerCapture?.(event.pointerId);
	} catch {}
}

/** 双击计数：同一位置 400ms 内的连续按下累加 clickCount */
let lastClickAt = 0;
let lastClickX = -1;
let lastClickY = -1;
let lastClickCount = 0;
function clickCountFor(event: PointerEvent): number {
	const now = Date.now();
	const near = Math.abs(event.clientX - lastClickX) < 6 && Math.abs(event.clientY - lastClickY) < 6;
	lastClickCount = now - lastClickAt < 400 && near ? Math.min(lastClickCount + 1, 3) : 1;
	lastClickAt = now;
	lastClickX = event.clientX;
	lastClickY = event.clientY;
	return lastClickCount;
}

function onPointerMove(event: PointerEvent): void {
	cursorX.value = event.offsetX;
	cursorY.value = event.offsetY;
	if (!event.buttons) return;
	const now = Date.now();
	if (now - lastPointerMove < 16) {
		lastPointerPayload = event;
		if (!moveTimer) {
			moveTimer = setTimeout(() => {
				moveTimer = undefined;
				if (lastPointerPayload) sendMouse('mouseMoved', lastPointerPayload, { buttons: lastPointerPayload.buttons });
				lastPointerPayload = undefined;
			}, 16);
		}
		return;
	}
	lastPointerMove = now;
	sendMouse('mouseMoved', event, { buttons: event.buttons });
}

function onWheel(event: WheelEvent): void {
	cursorVisible.value = true;
	cursorX.value = event.offsetX;
	cursorY.value = event.offsetY;
	sendMouse('mouseWheel', event, { deltaX: event.deltaX, deltaY: event.deltaY, buttons: 0 });
}

function keyCodeOf(event: KeyboardEvent): number {
	if (KEY_CODES[event.key] !== undefined) return KEY_CODES[event.key];
	if (event.key.length === 1) {
		const upper = event.key.toUpperCase();
		return upper.charCodeAt(0);
	}
	return event.keyCode || 0;
}

function sendKey(type: 'keyDown' | 'keyUp', event: KeyboardEvent): void {
	if (!props.uid) return;
	let text = '';
	if (type === 'keyDown' && event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
		text = event.key;
	} else if (type === 'keyDown' && event.key === 'Enter') {
		text = '\r';
	}
	rpc.call('runtime', 'input', [
		props.uid,
		'key',
		{
			type,
			key: event.key,
			code: event.code,
			keyCode: keyCodeOf(event),
			text,
			modifiers: modifiers(event)
		}
	]).catch(() => {});
	scheduleFrameRefresh();
}

function onKeyDown(event: KeyboardEvent): void {
	event.preventDefault();
	if (composing || event.isComposing) return;
	if (event.key === 'Escape') {
		// Esc 交给页面，同时允许关闭查看器时由用户点按钮
	}
	sendKey('keyDown', event);
	sendKey('keyUp', event);
}

function onKeyUp(event: KeyboardEvent): void {
	event.preventDefault();
	if (composing || event.isComposing) return;
}

function sendText(text: string): void {
	if (props.uid && text) {
		rpc.call('runtime', 'input', [props.uid, 'text', { text }]).catch(() => {});
		scheduleFrameRefresh();
	}
}

function onCompositionStart(): void {
	composing = true;
}

function onCompositionUpdate(event: CompositionEvent): void {
	if (!props.uid) return;
	rpc.call('runtime', 'input', [
		props.uid,
		'ime',
		{ type: 'imeSetComposition', text: event.data || '', selectionStart: (event.data || '').length, selectionEnd: (event.data || '').length }
	]).catch(() => {});
}

function onCompositionEnd(event: CompositionEvent): void {
	composing = false;
	sendText(event.data || '');
	if (keyboardRef.value) keyboardRef.value.value = '';
}

/** 非输入法输入（含浏览器 insertText / 粘贴到隐藏 textarea） */
function onInput(): void {
	if (composing) return;
	const text = keyboardRef.value?.value || '';
	if (text) {
		sendText(text);
		keyboardRef.value!.value = '';
	}
}

function onPaste(event: ClipboardEvent): void {
	event.preventDefault();
	const text = event.clipboardData?.getData('text') || '';
	sendText(text);
}

function navigate(): void {
	let url = urlInput.value.trim();
	if (!url) return;
	if (!/^[a-z]+:\/\//i.test(url)) url = 'https://' + url;
	if (!/^https?:\/\//i.test(url)) {
		Message.warning('仅支持 http/https 地址');
		return;
	}
	rpc.call('runtime', 'navigate', [props.uid, { url }]).catch((e) => Message.error(e.message));
}

function goBack(): void {
	rpc.call('runtime', 'goBack', [props.uid, {}]).catch(() => {});
}

function goForward(): void {
	rpc.call('runtime', 'goForward', [props.uid, {}]).catch(() => {});
}

function reload(): void {
	rpc.call('runtime', 'reload', [props.uid, {}]).catch(() => {});
}

function newTab(): void {
	rpc.call('runtime', 'newTab', [props.uid, { url: 'about:blank' }]).catch(() => {});
}

function closeTab(): void {
	const url = process.value?.screencastPageUrl;
	if (url) rpc.call('runtime', 'closeTab', [props.uid, url]).catch(() => {});
}

function activate(url: string): void {
	rpc.call('runtime', 'activateTab', [props.uid, url]).catch(() => {});
	urlInput.value = url;
}

function toggleFullscreen(): void {
	const el = stageRef.value?.closest('.arco-modal') as HTMLElement | undefined;
	if (!document.fullscreenElement) el?.requestFullscreen?.().catch(() => {});
	else document.exitFullscreen().catch(() => {});
}

/**
 * 打开容器内置的 noVNC 桌面（TigerVNC Xvnc + websockify）。
 * 页面是 OCS 的包装页 ocs-vnc.html：顶部提供中文输入/粘贴栏（写入远程剪贴板并自动 Ctrl+V），
 * iframe 内仍是 noVNC vnc.html，resize=remote 让远程桌面分辨率跟随浏览器窗口。
 * 页面和 WebSocket 都走同源代理，复用登录会话；5900/6080 不对外暴露。
 */
function openVnc(): void {
	window.open('/vnc/ocs-vnc.html', '_blank', 'noopener');
}

function drawFrame(frame: any): void {
	pendingFrame = frame;
	if (drawing) return;
	drawing = true;
	(async () => {
		while (pendingFrame) {
			const current = pendingFrame;
			pendingFrame = undefined;
			try {
				const bitmap = await createImageBitmap(current.blob);
				const canvas = canvasRef.value;
				if (!canvas) break;
				if (canvas.width !== bitmap.width) canvas.width = bitmap.width;
				if (canvas.height !== bitmap.height) canvas.height = bitmap.height;
				const ctx = canvas.getContext('2d');
				ctx?.drawImage(bitmap, 0, 0);
				bitmap.close?.();
			} catch (e) {
				console.warn('绘制推流帧失败', e);
			}
		}
		drawing = false;
	})();
}

async function pickFiles(multiple: boolean): Promise<File[]> {
	return new Promise((resolve) => {
		const input = document.createElement('input');
		input.type = 'file';
		input.multiple = multiple;
		input.onchange = () => resolve(Array.from(input.files || []));
		input.oncancel = () => resolve([]);
		input.click();
	});
}

async function handleFileChooser(payload: any): Promise<void> {
	try {
		const files = await pickFiles(Boolean(payload?.multiple));
		if (!files.length) {
			await rpc.call('runtime', 'fileChooserResponse', [props.uid, { id: payload.id, files: [] }]);
			return;
		}
		const form = new FormData();
		for (const file of files) form.append('files', file);
		const response = await fetch('/api/files/upload', {
			method: 'POST',
			body: form,
			headers: csrfHeaders(),
			credentials: 'same-origin'
		});
		const data = await response.json();
		const paths = (data.files || []).map((item: any) => item.path);
		await rpc.call('runtime', 'fileChooserResponse', [props.uid, { id: payload.id, files: paths }]);
	} catch (e: any) {
		Message.error('上传文件失败：' + (e?.message || String(e)));
		await rpc.call('runtime', 'fileChooserResponse', [props.uid, { id: payload.id, files: [] }]).catch(() => {});
	}
}

function handleDialog(payload: any): void {
	let action: 'accept' | 'dismiss' = 'accept';
	let text: string | undefined;
	if (payload.type === 'confirm') {
		action = window.confirm(payload.message) ? 'accept' : 'dismiss';
	} else if (payload.type === 'prompt') {
		const value = window.prompt(payload.message, payload.defaultValue || '');
		if (value === null) action = 'dismiss';
		else text = value;
	} else {
		window.alert(payload.message);
	}
	rpc.call('runtime', 'dialogResponse', [props.uid, { id: payload.id, action, text }]).catch(() => {});
}

watch(
	() => props.visible,
	async (visible) => {
		if (!visible) {
			if (props.uid) rpc.unsubscribe(props.uid, 'viewer');
			return;
		}
		await nextTick();
		subscribe();
		focusKeyboard();
	}
);

watch(
	() => process.value?.screencastPageUrl,
	(url) => {
		if (url && url !== urlInput.value) urlInput.value = url;
	}
);

function registerFrame(uid: string): void {
	offFrame?.();
	if (!uid) return;
	offFrame = rpc.onFrame(uid, (frame) => {
		if (props.visible && frame.uid === props.uid) drawFrame(frame);
	});
}

watch(
	() => props.uid,
	(uid) => registerFrame(uid)
);

onMounted(() => {
	registerFrame(props.uid || '');
	offDialog = rpc.on('dialog-request', (payload, uid) => {
		if (props.visible && uid === props.uid) handleDialog(payload);
	});
	offFileChooser = rpc.on('filechooser-request', (payload, uid) => {
		if (props.visible && uid === props.uid) handleFileChooser(payload);
	});
	if (props.visible) subscribe();
});

onUnmounted(() => {
	offFrame?.();
	offDialog?.();
	offFileChooser?.();
	if (props.uid) rpc.unsubscribe(props.uid, 'viewer');
});
</script>

<style scoped lang="less">
.viewer {
	display: flex;
	flex-direction: column;
	height: 92vh;
	background: #1d2129;
	color: #f2f3f5;
}

.viewer-toolbar {
	padding: 8px 12px;
	background: #2c2c2c;
	border-bottom: 1px solid #3a3a3a;
	display: flex;
	flex-direction: column;
	gap: 6px;
}

.viewer-title {
	display: flex;
	align-items: center;
	gap: 8px;
	font-size: 14px;
	.name {
		font-weight: 600;
	}
}

.viewer-nav {
	display: flex;
	align-items: center;
	gap: 6px;
	flex-wrap: wrap;
}

.url-input {
	flex: 1;
	min-width: 240px;
}

.viewer-tabs {
	display: flex;
	gap: 6px;
	overflow-x: auto;
	padding-bottom: 2px;
}

.tab {
	max-width: 220px;
	overflow: hidden;
	white-space: nowrap;
	text-overflow: ellipsis;
	padding: 4px 10px;
	border-radius: 6px;
	border: 1px solid #3a3a3a;
	background: #242424;
	color: #c9cdd4;
	font-size: 12px;
	cursor: pointer;

	&.active {
		border-color: #165dff;
		color: #fff;
		background: #1d3b6b;
	}
}

.tab-title {
	display: inline-block;
	max-width: 190px;
	overflow: hidden;
	text-overflow: ellipsis;
	vertical-align: bottom;
}

.viewer-stage {
	position: relative;
	flex: 1;
	min-height: 0;
	display: flex;
	align-items: center;
	justify-content: center;
	overflow: hidden;
	background: #000;
}

.viewer-canvas {
	max-width: 100%;
	max-height: 100%;
	display: block;
	object-fit: contain;
}

.viewer-input {
	position: absolute;
	inset: 0;
	cursor: crosshair;
}

.viewer-cursor {
	position: absolute;
	width: 10px;
	height: 10px;
	border-radius: 50%;
	background: rgba(255, 255, 255, 0.85);
	box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.6);
	transform: translate(-50%, -50%);
	pointer-events: none;
}

.viewer-keyboard {
	position: absolute;
	left: -9999px;
	top: 0;
	width: 1px;
	height: 1px;
	opacity: 0;
}

.viewer-placeholder {
	position: absolute;
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 10px;
	color: #86909c;
	font-size: 13px;
}

.viewer-footer {
	padding: 6px 12px;
	background: #2c2c2c;
	border-top: 1px solid #3a3a3a;
	color: #86909c;
	font-size: 12px;
}
</style>

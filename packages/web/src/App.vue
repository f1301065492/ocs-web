<template>
	<a-config-provider :locale="zhCN">
		<div class="w-100 h-100">
			<!-- 全局顶部栏 -->
			<Title id="title" />

			<div class="main-container w-100">
				<!-- 内容区域 -->
				<router-view v-slot="{ Component }">
					<keep-alive>
						<component :is="Component" />
					</keep-alive>
				</router-view>
			</div>

			<!-- 全局：浏览器操作面板 -->
			<a-modal
				:closable="false"
				:visible="!!currentBrowser"
				:width="600"
				:top="8"
				:align-center="false"
				:footer="false"
				:header="false"
				@cancel="store.render.browser.currentBrowserUid = ''"
			>
				<div v-if="currentBrowser">
					<BrowserPanelOperators :browser="currentBrowser"></BrowserPanelOperators>
					<a-divider class="mt-2 mb-1" />
					<div style="max-height: 80vh; overflow: auto">
						<BrowserPanel :browser="currentBrowser"></BrowserPanel>
					</div>
				</div>
			</a-modal>

			<!-- 全局：欢迎使用介绍 -->
			<a-modal
				:visible="store.render.state.welcome"
				:footer="false"
				:closable="false"
				:mask-closable="false"
				:unmount-on-close="true"
				:width="480"
				@cancel="store.render.state.welcome = false"
			>
				<template #title>
					<span class="welcome-title">🚀 {{ t('welcome_title', '欢迎使用 OCS Web') }}</span>
				</template>
				<div class="welcome-body">
					<p class="welcome-desc">
						{{
							t(
								'welcome_desc',
								'OCS Web 是一款浏览器自动化工具，支持浏览器多开管理、自动登录、自动安装用户脚本等，所有操作都可以在网页中完成。'
							)
						}}
					</p>
					<p class="welcome-tip">
						{{ t('welcome_init_tip', '启动浏览器时将自动完成环境检测与补全。') }}
					</p>
					<div class="text-center" style="margin-top: 20px">
						<a-button type="primary" size="large" @click="store.render.state.welcome = false">
							{{ t('welcome_start_btn', '开始使用') }}
						</a-button>
					</div>
				</div>
			</a-modal>

			<!-- 全局：新建浏览器自动初始化 -->
			<Setup
				v-if="store.render.state.newBrowserSetup"
				v-model:visible="store.render.state.newBrowserSetup"
				auto-setup
				title="新建浏览器"
				confirm-text="开始初始化"
				:preset-steps="['new_browser', 'init_automationScript']"
				@finish="
					() => {
						store.render.state.newBrowserSetup = false;
						Message.success('新建浏览器成功');
					}
				"
			></Setup>

			<!-- 全局状态栏 -->
			<div class="status-bar-container">
				<StatusBar />
			</div>

			<!-- 资源监控浮层 -->
			<ResourceMonitor />

			<!-- 全局：交互式浏览器查看器 -->
			<BrowserViewer v-model:visible="viewerState.visible" :uid="viewerState.uid" />
		</div>
	</a-config-provider>
</template>

<script setup lang="ts">
import { watch, onMounted, onUnmounted, reactive } from 'vue';
import { store } from './store';
import { t } from './utils/langs';
import { remote } from './utils/remote';
import { root } from './fs/folder';
import { Browser } from './fs/browser';
import { Process, processes } from './utils/process';
import { changeTheme, fetchRemoteNotify, fetchRemoteLangs, initThemeSystemListener } from './utils';
import { currentBrowser } from './fs';
import { Modal, Message } from '@arco-design/web-vue';
import zhCN from '@arco-design/web-vue/es/locale/lang/zh-cn';
import debounce from 'lodash/debounce';
import Title from './components/Title.vue';
import StatusBar from './components/StatusBar.vue';
import ResourceMonitor from './components/ResourceMonitor.vue';
import BrowserPanel from './components/browsers/BrowserPanel.vue';
import BrowserPanelOperators from './components/BrowserPanelOperators.vue';
import Setup from './components/Setup.vue';
import BrowserViewer from './components/browsers/BrowserViewer.vue';
import { viewerState } from './utils/viewer';
import { startDshNotifyIfEnabled } from './ext/dsh/autostart';

/** 异步保存整份 store（浏览器树由 tree.* 单独保存） */
async function saveStoreToLocal(_store: typeof store) {
	try {
		await remote.store.call('save', JSON.parse(JSON.stringify(_store)));
	} catch (e) {
		console.error(e);
	}
}

onMounted(async () => {
	changeTheme().catch(console.error);
	initThemeSystemListener();
	fetchRemoteLangs().catch(console.error);
	if (!store.render.state.welcome) {
		fetchRemoteNotify(false).catch(console.error);
	}

	// 恢复服务端仍在运行的浏览器，建立前端镜像
	try {
		const running = await remote.runtime.call('list');
		for (const item of running || []) {
			if (!item?.uid) continue;
			const browser = root().find('browser', item.uid) as Browser | undefined;
			if (!browser) continue;
			const process = reactive(new Process(browser));
			process.status = item.status || 'launched';
			process.pages = item.pages || [];
			process.screencastPageUrl = item.screencastPageUrl || '';
			process.memoryUsageMB = item.memoryUsageMB || 0;
			process.cpuPercent = item.cpuPercent || 0;
			// 历史日志直接回填；走 appendLog 会把旧日志当成新事件推给 DSH
			for (const line of item.logs || []) process.logs.push(line);
			processes.push(process);
			Process.from(item.uid)?.init();
		}
	} catch (e) {
		console.error('恢复运行中浏览器失败', e);
	}

	// 主题变化
	watch(
		() => [store.render.setting.theme.mode, store.render.setting.theme.color],
		() => {
			changeTheme().catch(console.error);
		}
	);

	onResize();
	window.addEventListener('resize', onResize);

	// DSH 主动通知：配置里开着就随应用启动（失败只记日志）
	startDshNotifyIfEnabled().catch(console.error);
});

/** 准实时持久化：极短防抖 + 保存期间跳过 + 脏标记重试 */
let saveInFlight = false;
let dirtyWhileSaving = false;

async function performSave() {
	if (saveInFlight) {
		dirtyWhileSaving = true;
		return;
	}
	saveInFlight = true;
	try {
		await saveStoreToLocal(store);
	} finally {
		saveInFlight = false;
		if (dirtyWhileSaving) {
			dirtyWhileSaving = false;
			performSave();
		}
	}
}

watch(
	[() => store.render, () => store.updater, () => store.server, () => store.window, () => store.paths, () => store.scriptResources],
	debounce(performSave, 100),
	{ deep: true }
);

onUnmounted(() => {
	window.removeEventListener('resize', onResize);
});

/** 屏幕响应式检测 */
function onResize() {
	const width = document.documentElement.clientWidth;
	store.render.state.responsive = width < 1200 ? 'mini' : 'small';
	store.render.state.mini = width < 800;
}
</script>

<style lang="less">
@import '@/assets/css/bootstrap.min.css';
@import '@/assets/css/common.css';

.status-bar-container {
	position: fixed;
	right: 12px;
	bottom: 48px;
	z-index: 3000;
	display: flex;
	justify-content: flex-end;
}

.main-container {
	display: grid;
	grid-template-rows: calc(var(--app-height, 100vh) - var(--title-height));
	grid-template-areas: 'main ';
}

@media (max-width: 768px) {
	.status-bar-container {
		right: 8px;
		bottom: 8px;
		max-width: calc(100vw - 16px);
	}
}

.arco-notification-list {
	top: calc(20px + var(--title-height)) !important;
}

.arco-message-list {
	top: calc(40px + var(--title-height)) !important;
}

.welcome-title {
	font-size: 16px;
	font-weight: 600;
}

.welcome-body {
	.welcome-desc {
		color: #4e5969;
		line-height: 1.8;
		margin-bottom: 16px;
	}

	.welcome-tip {
		color: #1d2129;
		font-weight: 500;
		margin-bottom: 0;
	}
}

.tutorial {
	position: absolute;
	width: 100%;
	height: 100%;
	background-color: #00000030;
	z-index: 100;
	top: 0;
	left: 0;
}

.bp-toc {
	position: absolute;
	background: white;
	z-index: 999;
	right: 400px;
	animation-duration: 0.5s;
	animation-name: slide-in;
	animation-timing-function: ease;
	padding: 4px;
	border-radius: 8px 0px 0px 8px;
	font-size: 12px;
	top: 24px;
	color: #86909c;

	* {
		cursor: pointer;
		margin: 6px 0px 6px 6px;
		padding: 4px;
		border-radius: 4px;

		&:hover {
			background-color: #ececec;
		}
	}
}

@keyframes slide-in {
	from {
		top: -500px;
	}

	to {
		top: 24px;
	}
}
</style>

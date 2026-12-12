import { remote } from './utils/remote';
import { createApp } from 'vue';
import ArcoVue from '@arco-design/web-vue';
import App from './App.vue';
import '@arco-design/web-vue/dist/arco.css';
import { router } from './route';
import { notify } from './utils/notify';
// 自定义圆角主题覆盖，必须在 arco.css 之后引入
import './assets/less/arco-custom.less';
// 全局主题样式（主题色板 token + 暗色模式全局覆盖），在 arco-custom 之后引入以覆盖其浅色规则
import './assets/less/theme.less';

window.addEventListener('error', function (e) {
	console.error(e);
	if (e instanceof ErrorEvent) {
		if (errorFilter(e?.message || String(e) || '')) {
			return;
		}
	}
	remote.logger.call('error', '未知的错误', e);
	notify('未知的错误', e, 'render-error', {
		type: 'error',
		copy: true
	});
});

window.addEventListener('unhandledrejection', function (e) {
	e.promise.catch((e) => {
		const text = String(e?.stack || e?.message || e || '');
		if (errorFilter(text)) {
			return;
		}
		console.error(e);
		try {
			remote.logger.call('error', '未捕获的异步错误', text);
			notify('未捕获的异步错误', e, 'render-error', {
				type: 'error',
				copy: true
			});
		} catch (e) {
			console.error(e);
		}
	});
});

function errorFilter(str: string): boolean {
	if (str.includes('ResizeObserver loop')) {
		return true;
	}
	if (str.includes('CrashpadMetrics')) {
		return true;
	}
	// Arco 弹层在触发元素被卸载后仍尝试定位（getPopupRect → getElementScrollRect 读到 null），
	// 属库内无害异常，不提示用户也不写日志
	if (str.includes('getElementScrollRect') || str.includes('getPopupRect')) {
		return true;
	}
	return false;
}

createApp(App)
	.use(router)
	.use(ArcoVue)
	.directive('focus', {
		mounted(el) {
			el.focus();
		}
	})
	.mount('#app');

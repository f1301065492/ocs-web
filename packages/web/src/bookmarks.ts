import { createApp } from 'vue';
import ArcoVue from '@arco-design/web-vue';
import '@arco-design/web-vue/dist/arco.css';
import bookmarks from './pages/bookmarks.vue';
import './assets/less/arco-custom.less';
import './assets/less/theme.less';

createApp(bookmarks).use(ArcoVue).mount('#app');

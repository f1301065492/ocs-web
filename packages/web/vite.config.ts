import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import commonjs from 'vite-plugin-commonjs';
import path from 'path';

const commonAlias = [
	{ find: '@ocs-desktop/common/node', replacement: path.resolve(__dirname, '../common/node.ts') },
	{ find: '@ocs-desktop/common/web', replacement: path.resolve(__dirname, '../common/web.ts') },
	{ find: '@ocs-desktop/common', replacement: path.resolve(__dirname, '../common/index.ts') }
];

export default defineConfig({
	root: __dirname,
	base: '/',
	resolve: {
		alias: [
			...commonAlias,
			{ find: '@', replacement: path.resolve(__dirname, 'src') },
			{ find: 'root', replacement: __dirname }
		]
	},
	plugins: [commonjs({ filter: (id) => (id.includes('xlsx') ? undefined : false) }) as any, vue()],
	build: {
		outDir: 'dist',
		emptyOutDir: true,
		rollupOptions: {
			input: {
				main: path.resolve(__dirname, 'index.html'),
				bookmarks: path.resolve(__dirname, 'bookmarks.html')
			},
			output: {
				manualChunks(id) {
					if (id.includes('node_modules')) {
						return (id.toString().split('node_modules/').pop() || '').split('/')[0];
					}
				}
			}
		},
		minify: 'esbuild'
	},
	esbuild: {
		keepNames: true
	},
	server: {
		port: 5173,
		open: false,
		proxy: {
			'/api': 'http://127.0.0.1:8080',
			'/ws': { target: 'ws://127.0.0.1:8080', ws: true },
			'/icon': 'http://127.0.0.1:8080',
			'/internal': 'http://127.0.0.1:8080'
		}
	}
});

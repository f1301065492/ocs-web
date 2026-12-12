/**
 * Web 版兼容层：原 Electron 渲染进程通过 window.electron 直接调用主进程能力，
 * Web 版由 WebSocket RPC（utils/remote.ts）替代。这里仅保留最小空实现，
 * 避免尚未清理的调用点直接抛错。
 */
export const inBrowser = true;

export const electron: any = {
	ipcRenderer: {
		sendSync: () => undefined,
		send: () => undefined,
		on: () => undefined,
		once: () => undefined,
		removeListener: () => undefined,
		invoke: async () => undefined
	},
	shell: {
		openPath: async () => '',
		openExternal: (url: string) => {
			window.open(url, '_blank', 'noopener,noreferrer');
		},
		showItemInFolder: () => undefined
	},
	clipboard: {
		writeText: (text: string) => navigator.clipboard?.writeText(text).catch(() => {})
	},
	dialog: {}
};

export const child_process: any = {};

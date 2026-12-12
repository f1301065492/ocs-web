import axios from 'axios';
import { OCS_API } from '@ocs-desktop/common/web';
import type { Infos } from '@ocs-desktop/common';

let temp_infos: Infos | undefined;

/**
 * 远程资源信息（导航页独立入口使用）。
 * 优先走同源代理，避免 CDN 的 CORS 限制；失败时回退直连。
 */
export async function getRemoteInfos(): Promise<Infos> {
	if (temp_infos) return temp_infos;
	try {
		const response = await fetch('/api/remote-infos', { credentials: 'same-origin' });
		if (response.ok) {
			temp_infos = (await response.json()) as Infos;
			return temp_infos;
		}
	} catch {}
	const { data } = await axios.get(OCS_API.infos + '?t=' + Date.now(), { timeout: 15000 });
	temp_infos = data as Infos;
	return temp_infos;
}

/** 通过本地服务代理加载图标，解决跨域问题 */
export function iconUrl(url?: string): string {
	if (!url) return '';
	return `/icon?url=${encodeURIComponent(url)}`;
}

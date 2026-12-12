/** 与 /login 页面同步下发的双提交令牌；浏览器把 Origin 发成 "null" 时用于通过 CSRF 校验 */
export function csrfToken(): string {
	const match = /(?:^|;\s*)ocs_csrf=([^;]*)/.exec(document.cookie);
	return match ? decodeURIComponent(match[1]) : '';
}

export function csrfHeaders(): Record<string, string> {
	const token = csrfToken();
	return token ? { 'X-OCS-CSRF': token } : {};
}

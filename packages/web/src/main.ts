(async () => {
	try {
		if (!window.__OCS_BOOTSTRAP__) {
			const response = await fetch('/api/bootstrap', { credentials: 'same-origin' });
			if (response.status === 401) {
				location.href = '/login';
				return;
			}
			if (!response.ok) throw new Error('加载配置失败：' + response.status);
			window.__OCS_BOOTSTRAP__ = await response.json();
		}
		if (window.__OCS_BOOTSTRAP__?.setupRequired) {
			location.href = '/setup';
			return;
		}
		await import('./bootstrap');
	} catch (e) {
		console.error(e);
		document.body.innerHTML =
			'<div style="padding:40px;font-family:system-ui">加载失败：' +
			String((e as any)?.message || e) +
			'，请刷新重试或返回 <a href="/login">登录</a>。</div>';
	}
})();

import type { CDPSession, Page } from 'playwright-core';

/**
 * 页面内通知捕获（扩展功能）。
 *
 * 用户脚本（如 OCS 网课助手）的「全部任务点已完成」「检测到验证码」这类提示画在页面 DOM 里，
 * 不经过桌面端。这里向每个页面注入监听，命中「需要人工处理」的关键词就
 * `console.log('[ocs-notify] …')`，再由 `installPageNotifier` 转发成 worker 日志，
 * 从而进入主动通知链路。
 *
 * 与上游的接点只有两处（都在 worker/index.ts）：
 *   browser.addInitScript({ content: PAGE_NOTIFY_SCRIPT })
 *   installPageNotifier(page)
 *
 * ⚠️ 注入脚本必须「只读」：不改写任何原生方法/原型、不新增可枚举的 window 全局。
 * 智慧树等平台会校验原生函数 toString，2026-10-31 就是因为我们包装了
 * Element.prototype.attachShadow 被判「检测到异常脚本」，已彻底回退（见 FORK.md）。
 * 想关掉整个注入：设置 → 浏览器设置 → 页面内通知（worker 配置项 page_notify）。
 */

/**
 * 只推送用户指定的事件（注入脚本与主进程兜底共用这一份）。
 *
 * 用户 2026-12-13 定的推送范围：启动、关闭、课程全部播放完毕、验证码，
 * 外加「需要人工干预」事件（人工提示、人脸识别、滑块、扫码、刷新重试、
 * 视频加载失败、脚本暂停、习惯分弹窗）。
 * - 启动/关闭来自浏览器状态变化（不经过页面事件）；
 * - 这里的白名单即「验证码/全部播放完毕 + 需人工干预事件」。
 * 仍不推：手动操作引导（请手动进入页面/请点击章节/请切换任务…）、
 * 设置类提醒、作业收尾、单个任务点/章节完成等流程进度、登录结果与通用错误。
 *
 * 词条来自 ocsjs 源码（packages/scripts/src）里所有 $message / $modal / $gm 通知，
 * 按「需要人操作」筛选；新增脚本版本时对照补充。
 */
export const PAGE_EVENT_KEYWORDS = [
	'验证码',
	'全部播放完毕',
	// 需人工干预（2026-12-13 用户要求加回）
	'需要人工',
	'人工处理',
	'人工输入',
	'人脸识别',
	'滑块',
	'扫码',
	// 点选式安全验证（易盾/极验类）：「请完成安全验证」「请点击黄色数字2」
	'安全验证',
	'点选',
	'点击.{0,16}(?:数字|正向|反向|倒立|小写|大写|字母|文字|汉字|图案|图标)',
	'保障您的学习安全',
	'请刷新重试',
	'请刷新页面重试',
	'刷新界面重试',
	'视频加载失败',
	'脚本暂停',
	'习惯分弹窗'
];

export const PAGE_EVENT_RE = new RegExp(PAGE_EVENT_KEYWORDS.join('|'));

/** 页面说明类文案（使用提示、平台列表、交流群…）不是事件，忽略 */
export const PAGE_INFORMATIONAL_KEYWORDS = [
	'使用提示',
	'兼容的网课平台',
	'官方教程',
	'交流群',
	'更新日志',
	'脚本猫',
	'Tampermonkey',
	'油猴',
	'禁止',
	'最小化',
	'任务列表',
	'自动阅读',
	'积分课',
	'即将跳过',
	'验证码已完成',
	'已进入学习页面',
	// 搜题状态提示（题目文本可能包含「滑块」「验证码」等关键词，不能被误推）
	'正在搜题'
];

export const PAGE_INFORMATIONAL_RE = new RegExp(PAGE_INFORMATIONAL_KEYWORDS.join('|'));

export const PAGE_NOTIFY_SCRIPT = String.raw`
(() => {
  try {
    // 幂等标记用 Symbol：不出现在 window 的字符串键枚举里，
    // 也不留下带产品名的字符串全局变量（那种名字最容易被平台规则点名）
    var GUARD = Symbol.for('page.events.capture');
    if (Object.prototype.hasOwnProperty.call(window, GUARD)) return;
    Object.defineProperty(window, GUARD, { value: true, enumerable: false, configurable: false });
    // 需人工介入的事件（与 PAGE_EVENT_KEYWORDS 保持一致）
    var KEYWORDS = new RegExp(${JSON.stringify(PAGE_EVENT_KEYWORDS.join('|'))});
    // 说明面板与「已恢复」类回执不是需要处理的事件
    var IGNORE = new RegExp(${JSON.stringify(PAGE_INFORMATIONAL_KEYWORDS.join('|'))});
    // message-element / modal-element 是 ocsjs 的 easy-us 组件自定义标签：
    // 提示气泡没有 message-* 类名，只匹配 class 会整类漏掉。
    var SELECTOR = 'message-element,modal-element,.yidun_popup,[role="dialog"],[class*="dialog"],[class*="modal"],'
      + '[class*="message-box"],[class*="message-content"],[class*="toast"],[class*="notice"],'
      + '[class*="notification"]';
    var lastText = new WeakMap();
    var observedRoots = new WeakSet();
    function textOf(el) {
      return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    }
    // 去掉弹窗自带的 UI 前缀/后缀（“弹窗来自：OCS 5.2.1 … 确定 ×”），
    // 让同一条消息的不同组件形式归一成同一段文字
    function cleanText(text) {
      var value = String(text || '').replace(/\s+/g, ' ').trim();
      value = value.replace(new RegExp('[\\u200B-\\u200D\\uFEFF]', 'g'), '');
      value = value.replace(/^弹窗来自[:：]?\s*OCS\s*[\d.]+\s*/i, '');
      value = value.replace(/^提示\s*/, '');
      var changed = true;
      while (changed) {
        changed = false;
        var next = value.replace(/\s*(?:×|✕|x|确定|取消|关闭|知道了|上一节|下一节|去学习)\s*$/, '').trim();
        if (next !== value) {
          value = next;
          changed = true;
        }
      }
      return value;
    }
    function isNested(el) {
      var node = el.parentElement;
      while (node) {
        if (node.matches && node.matches(SELECTOR)) return true;
        node = node.parentElement;
      }
      return false;
    }
    function emit(el) {
      if (!el || el.nodeType !== 1 || isNested(el)) return;
      // 有些站点（易盾验证框）先创建隐藏 DOM，再只改 style 显示；这种变化不触发
      // childList/characterData，因此由下面的周期扫描兜底，这里过滤掉不可见节点。
      try {
        var style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden') return;
        if (el.getClientRects && !el.getClientRects().length) return;
      } catch (e) {}
      var text = cleanText(textOf(el));
      if (!text || text.length > 120 || IGNORE.test(text) || !KEYWORDS.test(text)) return;
      if (lastText.get(el) === text) return;
      lastText.set(el, text);
      try { console.log('[ocs-notify] ' + text); } catch (e) {}
    }
    function scanRoot(root) {
      if (!root || !root.querySelectorAll) return;
      var nodes = root.querySelectorAll(SELECTOR);
      for (var i = 0; i < nodes.length; i += 1) emit(nodes[i]);
    }
    function observeRoot(root) {
      if (!root || observedRoots.has(root)) return;
      observedRoots.add(root);
      try {
        observer.observe(root, { childList: true, subtree: true, characterData: true });
      } catch (e) {}
      scanRoot(root);
    }
    function inspect(el) {
      if (!el || el.nodeType !== 1) return;
      // body/html 只做候选选择器扫描，不能把整页 textContent 当成一个「浮层」通知
      // （隐藏的验证码 DOM 也会出现在 textContent 里，造成一加载就误报）。
      if (el === document.body || el === document.documentElement) {
        scanRoot(el);
        if (el.shadowRoot) observeRoot(el.shadowRoot);
        return;
      }
      if (el.matches && el.matches(SELECTOR)) {
        emit(el);
      } else {
        // 非标准弹窗（自定义 class）：只对短文本 + 命中关键词的浮层做判断，避免扫描整页
        var text = String(el.innerText || '');
        if (text.length > 400 || !KEYWORDS.test(text)) return;
        try {
          var style = getComputedStyle(el);
          var z = parseInt(style.zIndex || '0', 10);
          if (style.position !== 'fixed' && style.position !== 'absolute' && !(z > 0)) return;
        } catch (e) { return; }
        emit(el);
      }
      if (el.querySelectorAll) {
        var nodes = el.querySelectorAll(SELECTOR);
        for (var i = 0; i < nodes.length; i += 1) emit(nodes[i]);
      }
      if (el.shadowRoot) observeRoot(el.shadowRoot);
    }
    function handle(records) {
      for (var i = 0; i < records.length; i += 1) {
        var record = records[i];
        if (record.type === 'characterData') {
          inspect(record.target.parentElement);
          continue;
        }
        for (var j = 0; j < record.addedNodes.length; j += 1) inspect(record.addedNodes[j]);
      }
    }
    var observer = new MutationObserver(handle);
    // ⚠️ 这里**不做任何原型篡改**（2026-10-31 修复智慧树「检测到异常脚本」）。
    // 曾经包装过 Element.prototype.attachShadow 以覆盖 closed shadow root，
    // 但智慧树等平台会校验原生函数（attachShadow.toString() 必须含 [native code]），
    // 一旦发现自己被改写就直接判「检测到异常脚本」，答题/考试页直接不可用。
    // 现在只观察 light DOM 与已开放的 shadowRoot（下面 inspect 里的 el.shadowRoot），
    // closed shadow root 里的弹窗不再覆盖：宁可少收一条通知，也不能让整站判为异常脚本。
    // 同理，注入脚本不得新增任何可枚举的 window 全局、不得改写任何原生方法。
    // ── 全屏透明遮罩点击穿透 ───────────────────────────────────────────────
    // 网课平台（尤其智慧树）在视频播完时弹「继续学习/下一节」浮层，浮层关闭后
    // 常残留一层全屏、无文字、高 z-index 的遮罩，把后续所有点击吃掉。
    // 用户脚本的视频播完自动跳转因此点不动下一节，表现为「一直弹框、不跳转」，
    // 手动点目录同样没反应（滚轮能过、点击过不去）。
    //
    // 这里只做一件事：把「全屏 + 无文字 + 非 OCS 自身 UI」的覆盖层设为
    // pointer-events:none。不删除节点、不改原型、不碰任何原生方法，
    // 因此不会触发平台的原生函数校验；对话框本身含文字，不受影响。
    var MASK_HINT = '[class*="mask"],[class*="Mask"],[class*="overlay"],[class*="Overlay"],'
      + '[class*="shade"],[class*="backdrop"],[class*="v-modal"],[data-mask]';
    var maskReported = new WeakSet();
    function coversViewport(el) {
      var rect = el.getBoundingClientRect();
      if (!rect || rect.width < 1 || rect.height < 1) return false;
      return rect.width >= window.innerWidth * 0.9 && rect.height >= window.innerHeight * 0.9;
    }
    function hasVisibleText(el) {
      var text = String(el.innerText || el.textContent || '').replace(/\s+/g, '');
      return text.length > 0;
    }
    function enableClickThrough(el) {
      try {
        var style = getComputedStyle(el);
        if (style.pointerEvents === 'none') return;
        if (!coversViewport(el)) return;
        if (hasVisibleText(el)) return;
        // 含可交互子元素（按钮/输入框/链接）的浮层多半是真实弹窗，跳过
        if (el.querySelector && el.querySelector('button,input,textarea,select,a[href]')) return;
        el.style.setProperty('pointer-events', 'none', 'important');
        // 便于排查：只报告一次，避免每 2s 刷屏
        if (!maskReported.has(el)) {
          maskReported.add(el);
          try {
            var tag = el.tagName ? el.tagName.toLowerCase() : '?';
            var cls = String(el.className || '').slice(0, 80);
            console.log('[ocs-notify] 已解除遮挡层点击拦截：' + tag + (cls ? '.' + cls : ''));
          } catch (e) {}
        }
      } catch (e) {}
    }
    function sweepMasks() {
      try {
        var nodes = document.querySelectorAll(MASK_HINT);
        for (var i = 0; i < nodes.length; i += 1) enableClickThrough(nodes[i]);
        // 兜底：body 直属的 fixed 高 z-index 无文字层（类名不规范时也能命中）
        var children = document.body ? document.body.children : [];
        for (var j = 0; j < children.length; j += 1) {
          var child = children[j];
          if (!child || child.nodeType !== 1) continue;
          var cs = getComputedStyle(child);
          if (cs.position !== 'fixed') continue;
          var z = parseInt(cs.zIndex || '0', 10);
          if (!(z >= 100)) continue;
          enableClickThrough(child);
        }
      } catch (e) {}
    }
    function start() {
      observeRoot(document.documentElement);
      inspect(document.body);
      // 兜底扫描：验证码/弹窗可能只通过 style 切换显示（没有 DOM 增删），
      // 定时按候选选择器扫描，visible 检查和 lastText 去重避免重复通知。
      setInterval(function () {
        scanRoot(document.documentElement);
      }, 2000);
      // 顶层 frame 才需要处理；周期扫描成本很低（只查候选选择器）
      if (window.top === window) {
        sweepMasks();
        setInterval(sweepMasks, 2000);
        document.addEventListener('DOMContentLoaded', sweepMasks, { once: true });
      }
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', start, { once: true });
    } else {
      start();
    }
  } catch (e) {}
})();
`;

/**
 * 把页面里的通知转发到 worker 日志。
 *
 * - 注入脚本的 `[ocs-notify]` 前缀：直接转发；
 * - 兜底：用户脚本自己打到 console 的输出，命中人工事件白名单且不是说明面板时也转发。
 */
export function installPageNotifier(page: Page): void {
	page.on('console', (message) => {
		const text = message.text();
		const marker = '[ocs-notify] ';
		if (text.startsWith(marker)) {
			console.log(`[页面通知] ${text.slice(marker.length)}`);
			return;
		}
		const eventLike = PAGE_EVENT_RE.test(text);
		if (text.length <= 120 && eventLike && !PAGE_INFORMATIONAL_RE.test(text)) {
			console.log(`[页面通知] ${text.replace(/\s+/g, ' ').trim()}`);
		}
	});

	installClosedShadowNotifier(page);
}

const CLOSED_NOTIFY_SELECTOR = 'modal-element, message-element';
const CLOSED_NOTIFY_MAX_TEXT_LENGTH = 120;

/** 与注入脚本 cleanText 保持一致：去掉弹窗自己的标题/确认按钮 */
function cleanClosedShadowText(text: string): string {
	let value = String(text || '')
		.replace(/[\u200B-\u200D\uFEFF]/g, '')
		.replace(/\s+/g, ' ')
		.trim();
	value = value.replace(/^弹窗来自[:：]?\s*OCS\s*[\d.]+\s*/i, '');
	value = value.replace(/^提示\s*/, '');
	let previous = '';
	while (previous !== value) {
		previous = value;
		value = value
			.replace(/\s*(?:×|✕|x|确定|取消|关闭|知道了|上一节|下一节|去学习)\s*$/, '')
			.trim();
	}
	return value;
}

function isOcsShadowSubtree(node: any): boolean {
	if (!node) return false;
	const name = String(node.nodeName || '').toUpperCase();
	if (name === 'CONTAINER-ELEMENT' || name === 'MODAL-ELEMENT' || name === 'MESSAGE-ELEMENT') return true;
	for (const child of node.children || []) {
		if (isOcsShadowSubtree(child)) return true;
	}
	for (const root of node.shadowRoots || []) {
		if (isOcsShadowSubtree(root)) return true;
	}
	if (node.contentDocument && isOcsShadowSubtree(node.contentDocument)) return true;
	return false;
}

async function readClosedShadowNodeText(client: CDPSession, nodeId: number): Promise<string> {
	try {
		const resolved = await client.send('DOM.resolveNode', { nodeId });
		const objectId = (resolved as any)?.object?.objectId;
		if (objectId) {
			const evaluated = (await client.send('Runtime.callFunctionOn', {
				objectId,
				functionDeclaration: 'function(){ return this.innerText || this.textContent || ""; }',
				returnByValue: true
			})) as any;
			if (typeof evaluated?.result?.value === 'string') return evaluated.result.value;
		}
	} catch {}
	try {
		const html = (await client.send('DOM.getOuterHTML', { nodeId })) as any;
		return String(html?.outerHTML || '').replace(/<[^>]*>/g, ' ');
	} catch {}
	return '';
}

/**
 * 补充读取 closed shadow root 里的 OCS 弹窗。
 *
 * OCS 的用户脚本把整个面板挂在一个 closed shadow root 里（easy-us 的
 * CustomWindow 使用 `attachShadow({ mode: 'closed' })`），`$modal.alert` /
 * `$message.warn` 都渲染在里面。注入脚本出于智慧树原生函数校验风险不能改写
 * `Element.prototype.attachShadow`，因此这里不改页面任何原型，而是通过只读的
 * CDP DOM 查询读取 closed shadow subtree（Chrome DevTools 协议本身允许）。
 *
 * 只检查 `modal-element` / `message-element`，不会扫描整页文本，避免误报。
 */
function installClosedShadowNotifier(page: Page): void {
	if (page.isClosed()) return;
	let session: CDPSession | undefined;
	let closedRoots: number[] = [];
	let lastDiscover = 0;
	let scanning = false;
	let stopped = false;
	let activeTexts = new Set<string>();

	const discover = async (client: CDPSession): Promise<void> => {
		const document = (await client.send('DOM.getDocument', { depth: -1, pierce: true })) as any;
		const roots: number[] = [];
		const visit = (node: any): void => {
			if (!node) return;
			if (node.shadowRootType === 'closed' && typeof node.nodeId === 'number' && isOcsShadowSubtree(node)) {
				roots.push(node.nodeId);
			}
			for (const child of node.children || []) visit(child);
			for (const root of node.shadowRoots || []) visit(root);
			if (node.contentDocument) visit(node.contentDocument);
		};
		visit(document?.root);
		// CDP 每次 getDocument 都会重新分配 nodeId，不能因 nodeId 变化清空 activeTexts，
		// 否则同一个持续存在的弹窗会被误判为「新通知」而反复写入日志/推送。
		// 页面导航时会由 framenavigated 单独重置文本状态。
		closedRoots = roots;
	};

	const scan = async (): Promise<void> => {
		if (stopped || scanning || page.isClosed()) return;
		scanning = true;
		try {
			if (!session) session = await page.context().newCDPSession(page);
			const client = session;
			const now = Date.now();
			// 有 OCS 面板时只低频刷新根节点；没有时也避免每秒全量扫描 DOM
			const discoverInterval = closedRoots.length ? 15000 : 3000;
			if (now - lastDiscover > discoverInterval) {
				await discover(client);
				lastDiscover = now;
			}
			const current = new Set<string>();
			for (const rootId of closedRoots) {
				let result: any;
				try {
					result = await client.send('DOM.querySelectorAll', {
						nodeId: rootId,
						selector: CLOSED_NOTIFY_SELECTOR
					});
				} catch {
					// 导航或面板重绘会让 nodeId 失效，下个周期重新发现
					closedRoots = [];
					lastDiscover = 0;
					return;
				}
				for (const nodeId of result?.nodeIds || []) {
					const text = cleanClosedShadowText(await readClosedShadowNodeText(client, nodeId));
					if (
						!text ||
						text.length > CLOSED_NOTIFY_MAX_TEXT_LENGTH ||
						PAGE_INFORMATIONAL_RE.test(text) ||
						!PAGE_EVENT_RE.test(text)
					) {
						continue;
					}
					current.add(text);
				}
			}
			for (const text of current) {
				if (!activeTexts.has(text)) console.log(`[页面通知] ${text}`);
			}
			activeTexts = current;
		} catch {
			// 页面关闭/会话断开时清理，下个周期会重建 session
			try {
				await session?.detach();
			} catch {}
			session = undefined;
		} finally {
			scanning = false;
		}
	};

	const timer = setInterval(() => void scan(), 1000);
	const stop = (): void => {
		stopped = true;
		clearInterval(timer);
		void session?.detach().catch(() => {});
	};
	page.once('close', stop);
	page.on('framenavigated', (frame) => {
		if (frame === page.mainFrame()) {
			closedRoots = [];
			lastDiscover = 0;
			activeTexts = new Set<string>();
		}
	});
}

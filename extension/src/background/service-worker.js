/**
 * ============================================================================
 * Service Worker（MV3，无持久内存，状态全落 chrome.storage.local）
 * ============================================================================
 * 职责：
 *   - 代理下载文件请求（FEP_FETCH）：扩展上下文有 host_permissions 授权，
 *     能携带登录 cookie 且豁免 CORS，避开 Canvas 302 重定向 + ACAO:* 与
 *     credentials:'include' 冲突导致的 content 侧 Failed to fetch。
 *     拿到 ArrayBuffer 后回传给 content script 渲染。
 *   - 接收 content 上报的已预览 / 已下载标记，按 fileId 幂等 upsert
 *   - 向 content / popup 提供标记查询与清空
 *   - 刷新工具栏角标（已记录课件数）
 * 说明：只存「文件名 + 时间 + ID」等标记，不存课件内容、不读取 Cookie 内容。
 * ============================================================================
 */
const KEY = 'fep_marks';

async function getMarks() {
  const obj = await chrome.storage.local.get(KEY);
  return obj[KEY] || {};
}

async function setMarks(marks) {
  await chrome.storage.local.set({ [KEY]: marks });
  const n = Object.keys(marks).length;
  await chrome.action.setBadgeText({ text: n > 0 ? String(n) : '' });
  await chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
}

// ArrayBuffer → base64：跨扩展消息传二进制最稳，规避结构化克隆对大 ArrayBuffer 的失真
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function parseFileName(header) {
  if (!header) return null;
  const utf8 = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8) {
    try { return decodeURIComponent(utf8[1].trim()); } catch (e) { /* fallthrough */ }
  }
  const plain = header.match(/filename="?([^";]+)"?/i);
  return plain ? plain[1].trim() : null;
}

chrome.runtime.onInstalled.addListener(() => setMarks({}));
// 启动时同步一次角标（SW 重启后内存为空，但存储仍在）
getMarks().then((m) => {
  const n = Object.keys(m).length;
  chrome.action.setBadgeText({ text: n ? String(n) : '' });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (!msg || !msg.type) return;

    // 代理下载：扩展源 fetch（host_permissions 授权，带会话 cookie、豁免 CORS）
    // 无论成功失败都附带 diag 诊断字段，由预览窗直接呈现，免去 F12 控制台
    if (msg.type === 'FEP_FETCH' && msg.url) {
      // 防御：SW 里相对路径会相对 chrome-extension:// 解析，必须补全为绝对 URL
      const reqUrl = /^https?:\/\//i.test(msg.url)
        ? msg.url
        : 'https://elearning.fudan.edu.cn' + (msg.url.charAt(0) === '/' ? msg.url : '/' + msg.url);
      const diag = { version: '1.1.0', url: reqUrl };
      try {
        const res = await fetch(reqUrl, { credentials: 'include', redirect: 'follow', cache: 'no-store' });
        diag.status = res.status;
        diag.redirected = res.redirected;
        diag.finalUrl = res.url;
        diag.contentType = res.headers.get('Content-Type') || '';
        if (!res.ok) {
          sendResponse({ ok: false, error: 'HTTP ' + res.status, diag });
          return;
        }
        // 被重定向到登录页时明确报登录态问题，而不是把登录 HTML 当课件渲染
        if (/\/login(\/|\?|$)/.test(res.url) || diag.contentType.toLowerCase().indexOf('text/html') !== -1) {
          sendResponse({ ok: false, error: '重定向到登录页，登录态可能已过期', diag });
          return;
        }
        const buffer = await res.arrayBuffer();
        diag.byteLength = buffer.byteLength;
        // 仅取前 160 字节用于诊断（判断是否登录页/HTML），不落库、不外传
        let headText = '';
        try {
          const bytes = new Uint8Array(buffer.slice(0, 160));
          for (let i = 0; i < bytes.length; i++) headText += String.fromCharCode(bytes[i]);
          headText = headText.replace(/[^\x20-\x7e]/g, '.');
        } catch (e) { /* ignore */ }
        diag.headText = headText;
        sendResponse({
          ok: true,
          b64: arrayBufferToBase64(buffer),
          contentType: diag.contentType,
          fileName: parseFileName(res.headers.get('Content-Disposition')),
          diag: diag
        });
      } catch (e) {
        diag.error = (e && e.message) || String(e);
        // 失败时用 redirect:'manual' 探测是否 302 跳到外域对象存储（opaqueredirect）
        try {
          const m = await fetch(reqUrl, { credentials: 'include', redirect: 'manual' });
          diag.manualStatus = m.status;
          diag.manualType = m.type; // opaqueredirect = 跳转到未授权外域
          diag.manualLocation = m.headers.get('Location');
        } catch (e2) {
          diag.manualError = (e2 && e2.message) || String(e2);
        }
        sendResponse({ ok: false, error: diag.error, diag: diag });
      }
      return;
    }

    if (msg.type === 'FEP_GET_MARKS') {
      sendResponse({ ok: true, marks: await getMarks() });
    } else if (msg.type === 'FEP_CLEAR_MARKS') {
      await setMarks({});
      sendResponse({ ok: true, marks: {} });
    } else if (msg.type === 'FEP_MARK' && msg.fileId) {
      const marks = await getMarks();
      const id = String(msg.fileId);
      const prev = marks[id] || {};
      const now = new Date().toISOString();
      marks[id] = {
        courseId: msg.courseId || prev.courseId || '',
        name: msg.name || prev.name || ('课件 #' + id),
        previewedAt: msg.field === 'previewedAt' ? now : prev.previewedAt || '',
        downloadedAt: msg.field === 'downloadedAt' ? now : prev.downloadedAt || ''
      };
      await setMarks(marks);
      sendResponse({ ok: true, marks });
    }
  })();
  return true; // 保持异步 sendResponse 通道
});

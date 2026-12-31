/**
 * ============================================================================
 * 站点适配层（Canvas LMS / 复旦大学 elearning）—— 所有站点 DOM 与 URL 契约集中在此
 * ============================================================================
 * 实测来源：用户提供的两张快照 + 真实下载链接（2026-12-31）
 *   - 控制面板：https://elearning.fudan.edu.cn/dashboard
 *   - 文件列表：https://elearning.fudan.edu.cn/courses/118390/files
 *   - 预览浮层：https://elearning.fudan.edu.cn/courses/118390/files?preview=7755728
 *     当前页浮层（Canvas pushState 改 URL，非新标签页）
 *     浮层内提示「没有预览可用于此文件。」+ 蓝色下载链接
 *   - 下载端点：https://elearning.fudan.edu.cn/courses/118390/files/7755728/download?download_frd=1
 *
 * 抗改版约定：
 *   1. 只使用语义类名 / ARIA / URL 契约，禁止 data-v-xxxx、__jsx、构建期哈希类。
 *   2. 选择器写成「多候选 + 特征文本回退」，Canvas 改版时只需维护本文件。
 *   3. 站点改版需重验：打开控制台执行 __FEP__.diagnose() 查看各候选命中情况。
 * ============================================================================
 */
(function () {
  'use strict';

  var FEP = (window.FEP = window.FEP || {});

  // 站点源 + 下载链接契约（与站点真实链接一致，非猜测）
  // 注意：必须是绝对 URL —— service worker 的相对路径会相对 chrome-extension:// 解析而失败
  var SITE_ORIGIN = 'https://elearning.fudan.edu.cn';
  var DOWNLOAD_TPL = SITE_ORIGIN + '/courses/{courseId}/files/{fileId}/download?download_frd=1';

  // 预览浮层容器候选：按 Canvas 各版本语义选择器排列，命中即停
  var PREVIEW_ROOT_SELECTORS = [
    '[data-testid="preview-modal"]',
    '#preview-modal',
    '#file_preview',
    'div[role="dialog"]',
    '.ReactModalPortal > div',
    '.ui-dialog'
  ];

  // Canvas 表示「无法原生预览」的文案（中英双语，快照实测为中文）
  var NO_PREVIEW_TEXT = ['没有预览可用于此文件', 'No preview available for this file'];

  // 文件名候选选择器（浮层顶栏标题 / 浮层正文标题）
  var FILENAME_SELECTORS = [
    '[data-testid="preview-modal"] h2',
    '[data-testid="preview-modal"] h3',
    '#preview-modal h2',
    'div[role="dialog"] h2',
    'div[role="dialog"] h3',
    '.ReactModalPortal h2'
  ];

  function parseContext(href) {
    var url = new URL(href || location.href);
    var courseMatch = url.pathname.match(/\/courses\/(\d+)/);
    var fileMatch = url.searchParams.get('preview');
    var courseId = courseMatch ? courseMatch[1] : null;
    var fileId = fileMatch && /^\d+$/.test(fileMatch) ? fileMatch : null;

    // 也兼容直接落在 /files/<id> 下载/预览路径的情况
    if (!fileId) {
      var direct = url.pathname.match(/\/files\/(\d+)(?:\/(?:download|preview))?\/?$/);
      if (direct) fileId = direct[1];
    }

    return {
      courseId: courseId,
      fileId: fileId,
      isPreviewOpen: !!fileId && url.searchParams.has('preview'),
      downloadUrl: courseId && fileId
        ? DOWNLOAD_TPL.replace('{courseId}', courseId).replace('{fileId}', fileId)
        : null,
      isFileListPage: !!courseId && /\/files\/?$/.test(url.pathname) && !url.searchParams.has('preview')
    };
  }

  function findNativePreviewRoot() {
    for (var i = 0; i < PREVIEW_ROOT_SELECTORS.length; i++) {
      var el = document.querySelector(PREVIEW_ROOT_SELECTORS[i]);
      if (el) return { el: el, selector: PREVIEW_ROOT_SELECTORS[i] };
    }
    // 回退：靠「没有预览可用于此文件」文案向上找到浮层容器
    var all = document.querySelectorAll('div, section');
    for (var j = 0; j < all.length; j++) {
      var txt = all[j].textContent || '';
      if (NO_PREVIEW_TEXT.some(function (t) { return txt.indexOf(t) !== -1; }) && txt.length < 600) {
        return { el: all[j], selector: 'text-match:' + NO_PREVIEW_TEXT.join('|') };
      }
    }
    return null;
  }

  /** 尽量隐藏 Canvas 原生浮层，避免透出；不改站点业务数据 */
  function hideNativePreview(root) {
    if (!root || !root.el) return;
    root.el.setAttribute('data-fep-hidden', '1');
    // Canvas 浮层的外层遮罩可能是 portal 的父节点，一并压到最底层
    var portal = root.el.closest('.ReactModalPortal');
    if (portal) portal.style.setProperty('display', 'none', 'important');
    else root.el.style.setProperty('display', 'none', 'important');
  }

  function getFileNameFromPreview() {
    for (var i = 0; i < FILENAME_SELECTORS.length; i++) {
      var el = document.querySelector(FILENAME_SELECTORS[i]);
      if (el && el.textContent && el.textContent.trim()) return el.textContent.trim();
    }
    // 回退：从浮层里任意含扩展名的文本节点提取
    var nodes = document.querySelectorAll('h1, h2, h3, strong, b, a, span');
    for (var j = 0; j < nodes.length; j++) {
      var t = (nodes[j].textContent || '').trim();
      if (/\.(pdf|docx?|pptx?|xlsx?|zip|rar|7z|png|jpe?g)$/i.test(t) && t.length < 200) {
        return t;
      }
    }
    return null;
  }

  /** 从 Content-Disposition 响应头解析文件名（UTF-8 优先） */
  function parseFileNameFromHeader(header) {
    if (!header) return null;
    var utf8 = header.match(/filename\*=UTF-8''([^;]+)/i);
    if (utf8) {
      try { return decodeURIComponent(utf8[1].trim()); } catch (e) { /* fallthrough */ }
    }
    var plain = header.match(/filename="?([^";]+)"?/i);
    return plain ? plain[1].trim() : null;
  }

  /**
   * 文件列表页：找出每一行文件的 { fileId, row, name }
   * 靠行内 /files/<id>/download 或 /files/<id> 链接的语义结构定位
   */
  function getFileRows() {
    var links = document.querySelectorAll('a[href*="/files/"]');
    var seen = {};
    var rows = [];
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      var m = a.href.match(/\/courses\/(\d+)\/files\/(\d+)/);
      if (!m) continue;
      var fileId = m[2];
      if (seen[fileId]) continue;
      var row = a.closest('tr, [role="row"], li');
      if (!row) continue;
      seen[fileId] = true;
      rows.push({
        fileId: fileId,
        courseId: m[1],
        row: row,
        link: a,
        name: (a.textContent || '').trim()
      });
    }
    return rows;
  }

  /** 在文件行尾插一个已看/已下角标（幂等） */
  function markRow(row, status) {
    if (!row) return;
    var badge = row.querySelector('[data-fep-badge]');
    if (!badge) {
      badge = document.createElement('span');
      badge.setAttribute('data-fep-badge', '1');
      badge.style.cssText =
        'display:inline-flex;align-items:center;gap:3px;margin-left:8px;padding:1px 7px;' +
        'border-radius:10px;font:11px/1.5 system-ui,sans-serif;white-space:nowrap;' +
        'background:#eef4ff;color:#1a56db;border:1px solid #c7d9ff;';
      (row.querySelector('td:last-child, [role="cell"]:last-child') || row).appendChild(badge);
    }
    var text = status === 'downloaded' ? '↓ 已下载' : '✓ 已预览';
    if (badge.textContent !== text) badge.textContent = text;
  }

  FEP.adapter = {
    DOWNLOAD_TPL: DOWNLOAD_TPL,
    PREVIEW_ROOT_SELECTORS: PREVIEW_ROOT_SELECTORS,
    NO_PREVIEW_TEXT: NO_PREVIEW_TEXT,
    parseContext: parseContext,
    findNativePreviewRoot: findNativePreviewRoot,
    hideNativePreview: hideNativePreview,
    getFileNameFromPreview: getFileNameFromPreview,
    parseFileNameFromHeader: parseFileNameFromHeader,
    getFileRows: getFileRows,
    markRow: markRow
  };
})();

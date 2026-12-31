/**
 * ============================================================================
 * Shadow DOM 全屏预览窗（隔绝站点样式，抗改版）
 * ============================================================================
 * 决策：不嵌入 Canvas 原生浮层内部，而是挂一个 z-index 最高的全屏覆盖层。
 *   这样即使 Canvas 改版换了浮层 DOM，我们的预览窗仍稳定可用；关闭时再把
 *   原生浮层恢复显示，用户仍能点 Canvas 自己的下载链接，不丢任何能力。
 * ============================================================================
 */
(function () {
  'use strict';

  var FEP = (window.FEP = window.FEP || {});
  var HOST_ID = 'fep-preview-host';

  var STYLE = [
    ':host{all:initial;position:fixed;inset:0;z-index:2147483647;}',
    '.root{position:fixed;inset:0;display:flex;flex-direction:column;',
    '  font:14px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;',
    '  background:#0f172a;color:#f8fafc;}',
    '.bar{height:56px;flex:0 0 56px;display:flex;align-items:center;gap:12px;',
    '  padding:0 18px;background:#111827;border-bottom:1px solid #334155;box-sizing:border-box;}',
    '.brand{font-weight:700;font-size:12px;letter-spacing:.02em;color:#93c5fd;',
    '  background:#1e3a8a;padding:3px 8px;border-radius:6px;white-space:nowrap;}',
    '.title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;',
    '  font-weight:600;font-size:15px;color:#f8fafc;}',
    '.note{font-size:12px;color:#94a3b8;white-space:nowrap;}',
    'button{font:inherit;cursor:pointer;border-radius:7px;border:1px solid transparent;',
    '  padding:7px 14px;white-space:nowrap;transition:filter .15s,background .15s;}',
    'button:hover{filter:brightness(1.12);}',
    '.btn-dl{background:#2563eb;color:#fff;font-weight:600;border-color:#1d4ed8;}',
    '.btn-close{background:transparent;color:#cbd5e1;border-color:#475569;}',
    '.body{flex:1;min-height:0;overflow:auto;background:#e5e7eb;position:relative;}',
    '.loading,.fallback{display:flex;flex-direction:column;align-items:center;justify-content:center;',
    '  min-height:100%;padding:40px;text-align:center;gap:14px;background:#f8fafc;color:#334155;}',
    '.spinner{width:32px;height:32px;border:3px solid #cbd5e1;border-top-color:#2563eb;',
    '  border-radius:50%;animation:spin .8s linear infinite;}',
    '@keyframes spin{to{transform:rotate(360deg)}}',
    '.fallback h2{margin:0;font-size:18px;color:#1f2937;}',
    '.fallback p{margin:0;max-width:520px;color:#64748b;line-height:1.7;}',
    '.fallback .btn-dl{margin-top:8px;}',
    '.btn-diag{background:#fff;color:#1d4ed8;border-color:#bfdbfe;font-weight:600;}',
    '.diag-out{margin-top:10px;max-width:600px;width:100%;text-align:left;white-space:pre-wrap;',
    '  word-break:break-all;font:12px/1.6 ui-monospace,Consolas,monospace;color:#334155;',
    '  background:#f1f5f9;border:1px solid #e2e8f0;border-radius:8px;padding:10px 12px;display:none;}'
  ].join('');

  function ensureHost() {
    var host = document.getElementById(HOST_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = HOST_ID;
      document.body.appendChild(host);
    }
    return host;
  }

  var state = { onClose: null, restoreRoot: null, blobUrl: null };

  function close() {
    var host = document.getElementById(HOST_ID);
    if (host) host.remove();
    if (state.restoreRoot && state.restoreRoot.el) {
      // 恢复 Canvas 原生浮层显示（不破坏站点功能）
      state.restoreRoot.el.removeAttribute('data-fep-hidden');
      state.restoreRoot.el.style.removeProperty('display');
      var portal = state.restoreRoot.el.closest('.ReactModalPortal');
      if (portal) portal.style.removeProperty('display');
    }
    if (state.blobUrl) {
      // 稍后释放，避免 iframe 卸载前闪烁
      var u = state.blobUrl;
      setTimeout(function () { try { URL.revokeObjectURL(u); } catch (e) {} }, 1500);
    }
    var cb = state.onClose;
    state = { onClose: null, restoreRoot: null, blobUrl: null };
    if (cb) cb();
  }

  /**
   * 打开预览窗
   * opts: { fileName, note, nativeRoot, onDownload(fileName), onClose }
   * 返回 body 容器，供渲染器填充内容
   */
  function open(opts) {
    close();
    var host = ensureHost();
    var shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });

    state.onClose = opts.onClose || null;
    state.restoreRoot = opts.nativeRoot || null;

    shadow.innerHTML =
      '<style>' + STYLE + '</style>' +
      '<div class="root">' +
        '<div class="bar">' +
          '<span class="brand">课件预览</span>' +
          '<span class="title"></span>' +
          '<span class="note"></span>' +
          '<button class="btn-dl" type="button">↓ 下载课件</button>' +
          '<button class="btn-close" type="button">✕ 关闭</button>' +
        '</div>' +
        '<div class="body"></div>' +
      '</div>';

    var titleEl = shadow.querySelector('.title');
    var noteEl = shadow.querySelector('.note');
    var bodyEl = shadow.querySelector('.body');
    var dlBtn = shadow.querySelector('.btn-dl');
    var closeBtn = shadow.querySelector('.btn-close');

    titleEl.textContent = opts.fileName || '课件预览';
    noteEl.textContent = opts.note || '正在加载…';
    bodyEl.innerHTML = '<div class="loading"><div class="spinner"></div><div>正在获取课件，请稍候…</div></div>';

    closeBtn.addEventListener('click', close);
    dlBtn.addEventListener('click', function () {
      if (opts.onDownload) opts.onDownload(opts.fileName || 'courseware');
    });

    // 下载动作由 main.js 通过 setDownload 绑定真实 blobUrl
    return {
      body: bodyEl,
      setNote: function (text) { noteEl.textContent = text || ''; },
      setTitle: function (text) { titleEl.textContent = text || '课件预览'; },
      setDownload: function (blobUrl, fileName) {
        state.blobUrl = blobUrl;
        dlBtn.onclick = function () {
          var a = document.createElement('a');
          a.href = blobUrl;
          a.download = fileName || 'courseware';
          document.body.appendChild(a);
          a.click();
          a.remove();
          if (opts.onDownload) opts.onDownload(fileName || 'courseware');
        };
      },
      showFallback: function (note, blobUrl, fileName, diagText) {
        bodyEl.innerHTML = '';
        var box = document.createElement('div');
        box.className = 'fallback';
        var h = document.createElement('h2');
        h.textContent = '此格式暂不支持内嵌预览';
        var p = document.createElement('p');
        p.textContent = note || '请下载后用本地软件打开查看。';
        box.appendChild(h);
        box.appendChild(p);
        // 直接把后台诊断结果呈现出来，无需 F12 控制台
        if (diagText) {
          var pre = document.createElement('div');
          pre.className = 'diag-out';
          pre.style.display = 'block';
          pre.textContent = diagText;
          box.appendChild(pre);
        }
        bodyEl.appendChild(box);
        if (blobUrl) this.setDownload(blobUrl, fileName);
      },
      close: close
    };
  }

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && document.getElementById(HOST_ID)) close();
  });

  FEP.ui = { open: open, close: close };
})();

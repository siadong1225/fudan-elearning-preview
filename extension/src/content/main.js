/**
 * ============================================================================
 * 入口编排：检测 Canvas 预览浮层 → 同源 fetch 课件 → 渲染预览 → 标记状态
 * ============================================================================
 * 关键决策：
 *   - Canvas 点文件是通过 pushState 把 URL 改成 ?preview=<fileId>（当前页浮层，
 *     不重新加载 content script），因此用 URL 轮询 + DOM 变更双触发，避免漏事件。
 *   - 文件用页面同源 fetch（credentials:'include'）继承用户已登录会话；
 *     不读 Cookie、不转发课件到任何外部服务，blob 只存在于当前页面内存。
 *   - 用户点预览窗的「下载课件」才触发本地保存，并上报已下载状态。
 *   - 消息总线仅 content ↔ service worker 两个节点，用普通 sendMessage 即可。
 * ============================================================================
 */
(function () {
  'use strict';

  var FEP = (window.FEP = window.FEP || {});
  var A = FEP.adapter;
  var UI = FEP.ui;
  var R = FEP.renderers;
  var VERSION = '1.1.0';

  // 启动自检日志：打开 F12 控制台若能看到这行，说明 content script 已注入本页
  console.log('[FEP] content script loaded v' + VERSION, location.href);

  var handledFileId = null;  // 防止 MutationObserver 对同一文件重复拉取
  var dismissedFileId = null; // 用户主动关闭预览窗后，不再对同一文件自动重开
  var inFlight = false;
  var lastMarksSig = ''; // 角标刷新去重，避免定时器反复重建 DOM

  function send(msg) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(msg, function (resp) {
          resolve(chrome.runtime.lastError ? null : resp);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  /** 文件列表页：把已预览/已下载记录回填成行尾角标 */
  function applyListBadges() {
    if (!A.parseContext(location.href).isFileListPage) return;
    send({ type: 'FEP_GET_MARKS' }).then(function (resp) {
      var marks = (resp && resp.marks) || {};
      var sig = JSON.stringify(marks);
      if (sig === lastMarksSig) return;
      lastMarksSig = sig;
      A.getFileRows().forEach(function (item) {
        var m = marks[item.fileId];
        if (m) A.markRow(item.row, m.downloadedAt ? 'downloaded' : 'previewed');
      });
    });
  }

  function startPreview(ctx, nativeRoot) {
    if (inFlight || handledFileId === ctx.fileId) return;
    inFlight = true;
    handledFileId = ctx.fileId;

    var previewName = A.getFileNameFromPreview();
    var displayName = previewName || ('课件 #' + ctx.fileId);

    A.hideNativePreview(nativeRoot);
    var panel = UI.open({
      fileName: displayName,
      note: '正在获取课件…',
      nativeRoot: nativeRoot,
      onDownload: function (fileName) {
        send({
          type: 'FEP_MARK',
          fileId: ctx.fileId,
          courseId: ctx.courseId,
          name: fileName || displayName,
          field: 'downloadedAt'
        });
      },
      onClose: function () {
        // 用户主动关闭（URL 仍在预览态）时记住该文件，避免定时器把它重新弹出
        if (A.parseContext(location.href).isPreviewOpen) dismissedFileId = ctx.fileId;
        applyListBadges();
      }
    });

    // 由 service worker 代理 fetch（扩展源带 cookie + 豁免 CORS），
    // 避开 Canvas 302 重定向 + ACAO:* 与 credentials 冲突导致的 Failed to fetch
    send({ type: 'FEP_FETCH', url: ctx.downloadUrl })
      .then(function (res) {
        if (!res || !res.ok) {
          var e = new Error((res && res.error) || '扩展后台无响应，请重载扩展后重试');
          e.diag = res && res.diag;
          throw e;
        }
        var finalName = res.fileName || displayName;
        panel.setTitle(finalName);
        // base64 解码还原字节（规避大 ArrayBuffer 跨世界传递失真）
        var bin = atob(res.b64);
        var bytes = new Uint8Array(bin.length);
        for (var bi = 0; bi < bin.length; bi++) bytes[bi] = bin.charCodeAt(bi);
        var blob = new Blob([bytes], {
          type: res.contentType || 'application/octet-stream'
        });
        // 页面侧也读一次文件头，与后台对照，确认字节完整送达
        if (res.diag) {
          return blob.slice(0, 8).arrayBuffer().then(function (hb) {
            var hv = new Uint8Array(hb);
            var s = '';
            for (var k = 0; k < hv.length; k++) s += String.fromCharCode(hv[k]);
            res.diag.pageHead = s.replace(/[^\x20-\x7e]/g, '.');
            return { blob: blob, name: finalName, diag: res.diag };
          });
        }
        return { blob: blob, name: finalName, diag: res.diag };
      })
      .then(function (data) {
        // 只要成功拿到文件，即可记录「已预览」
        send({
          type: 'FEP_MARK',
          fileId: ctx.fileId,
          courseId: ctx.courseId,
          name: data.name,
          field: 'previewedAt'
        });

        return R.render(data.blob, data.name, panel.body).then(function (meta) {
          panel.setNote(meta.note || '');
          // 下载按钮复用已拿到的 blob，不重复向站点请求
          var downloadUrl = meta.blobUrl || URL.createObjectURL(data.blob);
          if (!meta.ok) {
            // 内容不是有效课件时，同样附上诊断，便于一次定位
            var lines = ['诊断信息（可直接截图发给开发者）：', '版本: v' + VERSION];
            lines.push('原因: ' + (meta.note || '文件格式无法预览'));
            var d = data.diag;
            if (d) {
              lines.push('请求: ' + d.url);
              if (d.status != null) lines.push('响应状态: ' + d.status);
              if (d.redirected != null) lines.push('发生重定向: ' + d.redirected);
              if (d.finalUrl) lines.push('最终地址: ' + d.finalUrl);
              if (d.contentType) lines.push('内容类型: ' + d.contentType);
              if (d.byteLength != null) lines.push('文件大小: ' + d.byteLength + ' 字节');
              if (d.headText) lines.push('后台内容开头: ' + d.headText.slice(0, 120));
              if (d.pageHead) lines.push('页面收到开头: ' + d.pageHead);
            }
            panel.showFallback(meta.note, downloadUrl, data.name, lines.join('\n'));
          } else {
            panel.setDownload(downloadUrl, data.name);
          }
        });
      })
      .catch(function (err) {
        panel.setNote('获取失败 · v' + VERSION);
        // 把后台诊断直接显示在预览窗内，无需 F12 控制台
        var diagLines = ['诊断信息（可直接截图发给开发者）：'];
        diagLines.push('版本: v' + VERSION);
        diagLines.push('原因: ' + (err && err.message ? err.message : '网络错误'));
        var d = err && err.diag;
        if (d) {
          diagLines.push('请求: ' + d.url);
          if (d.status != null) diagLines.push('响应状态: ' + d.status);
          if (d.redirected != null) diagLines.push('发生重定向: ' + d.redirected);
          if (d.finalUrl) diagLines.push('最终地址: ' + d.finalUrl);
          if (d.contentType) diagLines.push('内容类型: ' + d.contentType);
          if (d.manualType) diagLines.push('探测重定向类型: ' + d.manualType);
          if (d.manualStatus != null) diagLines.push('探测状态码: ' + d.manualStatus);
          if (d.manualLocation) diagLines.push('探测跳转目标: ' + d.manualLocation);
          if (d.manualError) diagLines.push('探测错误: ' + d.manualError);
        } else {
          diagLines.push('（后台未返回诊断，可能扩展刚被修改但尚未重新加载）');
        }
        panel.showFallback(
          '无法获取课件。可关闭本窗使用 Canvas 原下载按钮；下方诊断信息请截图发我。',
          null, null, diagLines.join('\n')
        );
      })
      .finally(function () { inFlight = false; });
  }

  function tick() {
    var ctx = A.parseContext(location.href);
    if (ctx.isPreviewOpen && ctx.downloadUrl) {
      // URL 的 ?preview=<id> 本身就是可靠触发信号，不再依赖能否命中 Canvas 浮层 DOM
      // （Canvas 预览浮层用语义不固定的容器，选择器命中只作用于「尽量隐藏原生层」，非启动前置条件）
      if (dismissedFileId === ctx.fileId) return;
      if (handledFileId !== ctx.fileId && !inFlight) {
        startPreview(ctx, A.findNativePreviewRoot());
      }
    } else {
      handledFileId = null;
      dismissedFileId = null;
      if (document.getElementById('fep-preview-host')) UI.close();
      applyListBadges();
    }
  }

  // URL 变化 + DOM 变化双触发，覆盖 pushState 打开的浮层
  window.addEventListener('popstate', tick);
  window.addEventListener('hashchange', tick);
  // 只监听 body 直接子节点变化并做节流：预览窗内 canvas 属性变化极频繁，
  // 若监听 document 全量 attributes/subtree 会被反复唤醒，拖慢页面
  var moTimer = null;
  var mo = new MutationObserver(function () {
    if (moTimer) return;
    moTimer = setTimeout(function () { moTimer = null; tick(); }, 120);
  });
  mo.observe(document.body, { childList: true });
  setInterval(tick, 800);
  tick();

  // 控制台诊断入口：只打印结构计数与选择器命中，不导出课件内容
  window.__FEP__ = {
    diagnose: function () {
      var ctx = A.parseContext(location.href);
      var root = A.findNativePreviewRoot();
      var rows = A.getFileRows();
      var info = {
        version: VERSION,
        url: location.href,
        context: { courseId: ctx.courseId, fileId: ctx.fileId, downloadUrl: ctx.downloadUrl },
        nativePreviewSelector: root ? root.selector : null,
        fileRowCount: rows.length,
        overlayOpen: !!document.getElementById('fep-preview-host'),
        libs: { JSZip: !!window.JSZip, mammoth: !!(window.mammoth && window.mammoth.convertToHtml) },
        candidates: A.PREVIEW_ROOT_SELECTORS.map(function (s) {
          return { selector: s, hits: document.querySelectorAll(s).length };
        })
      };
      console.log('[FEP diagnose]', info);
      return info;
    },
    reset: function () {
      handledFileId = null;
      dismissedFileId = null;
      UI.close();
      tick();
    },
    // 直接测试后台取文件链路，打印状态码/文件大小/错误，便于定位抓取失败原因
    testFetch: function () {
      var ctx = A.parseContext(location.href);
      if (!ctx.downloadUrl) { console.log('[FEP] 当前不在课件预览态'); return; }
      console.log('[FEP] 测试下载:', ctx.downloadUrl);
      send({ type: 'FEP_FETCH', url: ctx.downloadUrl }).then(function (r) {
        if (r && r.ok) {
          console.log('[FEP] 成功：字节数', r.buffer.byteLength, '类型', r.contentType, '文件名', r.fileName);
        } else {
          console.log('[FEP] 失败：', r);
        }
      });
    }
  };
})();

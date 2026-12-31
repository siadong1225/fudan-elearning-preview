/**
 * ============================================================================
 * 本地预览渲染器（PDF / DOCX / PPTX），运行在 content script 隔离世界
 * ============================================================================
 * 关键决策：
 *   - 文件由 main.js 用页面同源 fetch 拿 blob（继承登录态，不读 Cookie、不上传）
 *   - PDF 走 blob URL + 浏览器原生 PDF 查看器（iframe），零解析成本、保真度最高
 *   - DOCX 用本地打包的 mammoth UMD 转 HTML，再做白名单清洗后渲染
 *   - PPTX 用本地打包的 JSZip 解包，提取每页文字与图片按页渲染（排版有损，
 *     仅用于「判断是不是我要的课件」，不追求还原母版版式）
 *   - 老 .doc / .ppt / 压缩包等二进制格式无法在浏览器可靠解析，明确降级，
 *     不假装能预览，直接给下载按钮（符合「不编数 / 不糊弄」边界）
 *   - 依赖库经 manifest content_scripts.js 顺序注入，隔离世界挂 window.JSZip / window.mammoth
 * ============================================================================
 */
(function () {
  'use strict';

  var FEP = (window.FEP = window.FEP || {});

  function extOf(name, blob) {
    var m = (name || '').match(/\.([a-z0-9]+)$/i);
    var ext = m ? m[1].toLowerCase() : '';
    if (ext) return ext;
    var ct = (blob && blob.type || '').toLowerCase();
    if (ct.indexOf('pdf') !== -1) return 'pdf';
    if (ct.indexOf('wordprocessingml') !== -1) return 'docx';
    if (ct.indexOf('presentationml') !== -1) return 'pptx';
    return '';
  }

  /** 富文本白名单清洗：防止站点文档里的脚本在扩展/预览层执行 */
  function sanitizeHtml(html) {
    var allowed = {
      P: 1, BR: 1, DIV: 1, SPAN: 1, B: 1, STRONG: 1, I: 1, EM: 1, U: 1,
      H1: 1, H2: 1, H3: 1, H4: 1, H5: 1, H6: 1, UL: 1, OL: 1, LI: 1,
      TABLE: 1, THEAD: 1, TBODY: 1, TR: 1, TD: 1, TH: 1, IMG: 1, BLOCKQUOTE: 1,
      PRE: 1, CODE: 1, SUP: 1, SUB: 1
    };
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var walk = function (node) {
      var children = Array.prototype.slice.call(node.childNodes);
      children.forEach(function (child) {
        if (child.nodeType === 1) {
          if (!allowed[child.tagName]) {
            // 不允许的标签：解包保留其纯文本子节点
            while (child.firstChild) node.insertBefore(child.firstChild, child);
            node.removeChild(child);
            return;
          }
          Array.prototype.slice.call(child.attributes).forEach(function (attr) {
            var n = attr.name.toLowerCase();
            var ok = (n === 'src' && child.tagName === 'IMG' && /^(data:|blob:|https?:)/i.test(attr.value)) ||
                     (n === 'alt') || (n === 'colspan') || (n === 'rowspan');
            if (!ok) child.removeAttribute(attr.name);
          });
          walk(child);
        } else if (child.nodeType !== 3) {
          node.removeChild(child);
        }
      });
    };
    walk(doc.body);
    return doc.body.innerHTML;
  }

  /**
   * PDF 预览：用 PDF.js 逐页渲染到 canvas，绕开 Chrome 内置 PDF 查看器
   * （MV3 隔离世界创建的 blob URL 交给内置查看器会报「无法打开此文件」）
   * 同时做 %PDF- 文件头校验，确认取到的确实是 PDF，避免把登录页/HTML 误当课件
   */
  function renderPdf(blob, container) {
    return blob.slice(0, 32).arrayBuffer().then(function (headBuf) {
      var head = '';
      var hv = new Uint8Array(headBuf);
      for (var i = 0; i < hv.length; i++) head += String.fromCharCode(hv[i]);
      // 容忍少数 PDF 前导空白/BOM：在前 32 字节内查找 %PDF-
      if (head.indexOf('%PDF-') === -1) {
        return { ok: false, ext: 'pdf', note: '下载到的内容不是有效 PDF（可能需登录或返回了错误页），请点下载按钮确认。' };
      }
      if (!window.pdfjsLib) throw new Error('PDF.js 未加载');
      var lib = window.pdfjsLib;
      try {
        lib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdf.worker.min.js');
      } catch (e) { /* 部分环境 getURL 不可用时回退主线程解析 */ }

      return blob.arrayBuffer().then(function (data) {
        return lib.getDocument({ data: data }).promise;
      }).then(function (pdf) {
        container.innerHTML = '';
        var wrap = document.createElement('div');
        wrap.style.cssText = 'max-width:960px;margin:0 auto;padding:24px 16px;display:flex;' +
          'flex-direction:column;align-items:center;gap:18px;';
        // 容器立即挂载：首屏只等 1 页，不再等全部页渲染完
        container.appendChild(wrap);

        var baseWidth = 920; // 逻辑显示宽度（CSS 像素）
        // 清晰度：物理像素 = 逻辑尺寸 × dpr（至少 2 倍），CSS 缩回逻辑尺寸显示
        var dpr = Math.max(window.devicePixelRatio || 1, 2);
        // 超大文件只渲染前 40 页；完整内容仍可点下载查看
        var renderPages = Math.min(pdf.numPages, 40);
        var note = 'PDF 预览 · 共 ' + pdf.numPages + ' 页' +
          (pdf.numPages > renderPages ? '（仅显示前 ' + renderPages + ' 页）' : '');

        // 先用第 1 页尺寸给所有占位卡片定高，避免滚动时布局跳动
        return pdf.getPage(1).then(function (firstPage) {
          var vp1 = firstPage.getViewport({ scale: 1 });
          var cssScale = Math.min(baseWidth / vp1.width, 1.6);
          var baseViewport = firstPage.getViewport({ scale: cssScale });
          var placeH = Math.floor(baseViewport.height) + 'px';

          var items = [];
          for (var p = 1; p <= renderPages; p++) {
            var card = document.createElement('div');
            card.dataset.fepPage = String(p);
            card.style.cssText = 'width:100%;display:flex;justify-content:center;min-height:' + placeH + ';';
            var canvas = document.createElement('canvas');
            canvas.style.cssText = 'width:100%;max-width:' + Math.floor(baseViewport.width) +
              'px;height:auto;background:#fff;box-shadow:0 1px 6px rgba(0,0,0,.18);' +
              'border-radius:2px;display:block;';
            card.appendChild(canvas);
            wrap.appendChild(card);
            items.push({ n: p, card: card, canvas: canvas, done: false });
          }

          var disposed = false;
          var running = 0;
          var pending = [];
          var observer = null;

          function renderOne(item) {
            if (disposed || item.done) return Promise.resolve();
            item.done = true;
            return pdf.getPage(item.n).then(function (page) {
              var viewport = page.getViewport({ scale: cssScale });
              item.canvas.width = Math.floor(viewport.width * dpr);
              item.canvas.height = Math.floor(viewport.height * dpr);
              item.canvas.style.width = Math.floor(viewport.width) + 'px';
              item.canvas.style.maxWidth = '100%';
              var ctx = item.canvas.getContext('2d');
              // PDF.js 官方 high-DPI 写法：viewport 用逻辑尺寸，transform 放大 dpr 倍
              return page.render({
                canvasContext: ctx,
                viewport: viewport,
                transform: [dpr, 0, 0, dpr, 0, 0]
              }).promise;
            }).catch(function () { /* 单页失败不影响其他页 */ });
          }

          // 并发上限 2，避免同时渲染多页卡死主线程
          function pump() {
            if (!container.isConnected) {
              disposed = true;
              if (observer) observer.disconnect();
              pending = [];
              return;
            }
            while (running < 2 && pending.length) {
              var item = pending.shift();
              running++;
              renderOne(item).then(function () { running--; pump(); });
            }
          }
          function enqueue(item) { pending.push(item); pump(); }

          // 首屏：只渲染第 1 页，完成后立即返回（下载按钮随之可用）
          return renderOne(items[0]).then(function () {
            if (!container.isConnected) disposed = true;
            if (!disposed && 'IntersectionObserver' in window) {
              // 其余页滚到视口附近才渲染，提前 600px 预加载
              observer = new IntersectionObserver(function (entries) {
                entries.forEach(function (en) {
                  if (!en.isIntersecting) return;
                  var n = Number(en.target.dataset.fepPage);
                  observer.unobserve(en.target);
                  enqueue(items[n - 1]);
                });
              }, { root: container, rootMargin: '600px 0px' });
              items.slice(1).forEach(function (it) { observer.observe(it.card); });
            } else if (!disposed) {
              items.slice(1).forEach(enqueue);
            }
            return { ok: true, ext: 'pdf', note: note, blobUrl: URL.createObjectURL(blob) };
          });
        });
      });
    });
  }

  function renderDocx(blob, container) {
    return new Promise(function (resolve, reject) {
      if (!window.mammoth || !window.mammoth.convertToHtml) {
        reject(new Error('DOCX 解析库未加载'));
        return;
      }
      blob.arrayBuffer().then(function (buf) {
        return window.mammoth.convertToHtml({ arrayBuffer: buf });
      }).then(function (result) {
        var clean = sanitizeHtml(result.value || '');
        container.innerHTML =
          '<div class="fep-doc" style="max-width:820px;margin:0 auto;padding:28px 36px;' +
          'font:15px/1.75 system-ui,-apple-system,Segoe UI,sans-serif;color:#1f2937;' +
          'background:#fff;min-height:100%;">' + clean + '</div>';
        // mammoth 产出的图片若为 data: URI 可直接显示；外链图片可能被站点拦截，属预期
        resolve({ ok: true, ext: 'docx', note: 'Word 正文预览（样式已简化）' });
      }).catch(reject);
    });
  }

  /** 归一化 OOXML rels 里的相对路径，如 ../media/image1.png → ppt/media/image1.png */
  function normalizeZipPath(baseDir, target) {
    var parts = (baseDir + '/' + target).split('/');
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      if (parts[i] === '.' || parts[i] === '') continue;
      if (parts[i] === '..') out.pop();
      else out.push(parts[i]);
    }
    return out.join('/');
  }

  function renderPptx(blob, container) {
    return new Promise(function (resolve, reject) {
      if (!window.JSZip) {
        reject(new Error('PPTX 解析库未加载'));
        return;
      }
      blob.arrayBuffer().then(function (buf) {
        return window.JSZip.loadAsync(buf);
      }).then(function (zip) {
        // 列出幻灯片并按页码排序
        var slideNames = Object.keys(zip.files).filter(function (n) {
          return /^ppt\/slides\/slide\d+\.xml$/i.test(n);
        }).sort(function (a, b) {
          return parseInt(a.match(/(\d+)\.xml$/)[1], 10) - parseInt(b.match(/(\d+)\.xml$/)[1], 10);
        });
        if (!slideNames.length) throw new Error('未找到幻灯片内容');

        var slideJobs = slideNames.map(function (name) {
          var num = parseInt(name.match(/(\d+)\.xml$/)[1], 10);
          return zip.file(name).async('string').then(function (xml) {
            var doc = new DOMParser().parseFromString(xml, 'application/xml');
            var paragraphs = [];
            var paras = doc.getElementsByTagName('a:p');
            for (var i = 0; i < paras.length; i++) {
              var ts = paras[i].getElementsByTagName('a:t');
              var line = '';
              for (var j = 0; j < ts.length; j++) line += (ts[j].textContent || '');
              if (line.trim()) paragraphs.push(line.trim());
            }
            // 图片：读该页 rels，解析 r:embed 指向的 media 文件
            var relsPath = 'ppt/slides/_rels/' + name.split('/').pop() + '.rels';
            var relMap = {};
            var imgJobs = [];
            var relFile = zip.file(relsPath);
            var blips = doc.getElementsByTagName('a:blip');
            if (relFile) {
              return relFile.async('string').then(function (relsXml) {
                var relDoc = new DOMParser().parseFromString(relsXml, 'application/xml');
                var rels = relDoc.getElementsByTagName('Relationship');
                for (var k = 0; k < rels.length; k++) {
                  relMap[rels[k].getAttribute('Id')] = rels[k].getAttribute('Target');
                }
                for (var b = 0; b < blips.length; b++) {
                  var rid = blips[b].getAttribute('r:embed') || blips[b].getAttribute('embed');
                  if (!rid || !relMap[rid]) continue;
                  var path = normalizeZipPath('ppt/slides', relMap[rid]);
                  var imgFile = zip.file(path);
                  if (imgFile) {
                    imgJobs.push(imgFile.async('blob').then(function (ib) {
                      return { url: URL.createObjectURL(ib), path: path };
                    }));
                  }
                }
                return Promise.all(imgJobs).then(function (imgs) {
                  return { num: num, paragraphs: paragraphs, images: imgs };
                });
              });
            }
            return Promise.all(imgJobs).then(function (imgs) {
              return { num: num, paragraphs: paragraphs, images: imgs };
            });
          });
        });

        return Promise.all(slideJobs).then(function (slides) {
          container.innerHTML = '';
          var wrap = document.createElement('div');
          wrap.style.cssText = 'max-width:960px;margin:0 auto;padding:24px;display:flex;' +
            'flex-direction:column;gap:20px;';
          slides.forEach(function (s) {
            var card = document.createElement('section');
            card.style.cssText = 'background:#fff;border:1px solid #e5e7eb;border-radius:10px;' +
              'padding:20px 24px;box-shadow:0 1px 3px rgba(0,0,0,.06);';
            var head = document.createElement('div');
            head.style.cssText = 'font:600 12px/1 system-ui,sans-serif;color:#6b7280;margin-bottom:12px;';
            head.textContent = '第 ' + s.num + ' 页';
            card.appendChild(head);
            s.paragraphs.forEach(function (p) {
              var line = document.createElement('p');
              line.style.cssText = 'margin:0 0 6px;font:14px/1.6 system-ui,sans-serif;color:#1f2937;' +
                'white-space:pre-wrap;word-break:break-word;';
              line.textContent = p;
              card.appendChild(line);
            });
            s.images.forEach(function (img) {
              var el = document.createElement('img');
              el.src = img.url;
              el.alt = '';
              el.style.cssText = 'display:block;max-width:100%;max-height:320px;margin:10px 0;' +
                'border:1px solid #f3f4f6;border-radius:6px;object-fit:contain;';
              card.appendChild(el);
            });
            if (!s.paragraphs.length && !s.images.length) {
              var empty = document.createElement('p');
              empty.style.cssText = 'font:13px system-ui;color:#9ca3af;margin:0;';
              empty.textContent = '（此页无可提取的文字或图片）';
              card.appendChild(empty);
            }
            wrap.appendChild(card);
          });
          container.appendChild(wrap);
          resolve({
            ok: true,
            ext: 'pptx',
            note: 'PPT 文字与图片预览（共 ' + slides.length + ' 页，版式已简化）'
          });
        });
      }).catch(reject);
    });
  }

  var UNSUPPORTED_NOTE = {
    doc: '老版 .doc 为二进制格式，浏览器无法可靠解析，请下载后用本地 Office 打开。',
    ppt: '老版 .ppt 为二进制格式，浏览器无法可靠解析，请下载后用本地 Office 打开。',
    xls: '老版 .xls 为二进制格式，暂不支持预览，请直接下载。',
    xlsx: '表格类课件暂不支持内嵌预览，请直接下载。',
    zip: '压缩包需先解压，暂不支持直接预览，请直接下载。',
    rar: '压缩包需先解压，暂不支持直接预览，请直接下载。',
    '7z': '压缩包需先解压，暂不支持直接预览，请直接下载。'
  };

  /** 判断格式并渲染；不支持的格式返回 ok:false + 明确说明，绝不伪造预览 */
  function render(blob, fileName, container) {
    var ext = extOf(fileName, blob);
    if (ext === 'pdf') return renderPdf(blob, container);
    if (ext === 'docx') return renderDocx(blob, container);
    if (ext === 'pptx') return renderPptx(blob, container);
    var note = UNSUPPORTED_NOTE[ext] ||
      (ext ? '暂不支持 .' + ext + ' 的内嵌预览，请直接下载查看。' : '无法识别文件类型，请直接下载查看。');
    return Promise.resolve({ ok: false, ext: ext, note: note });
  }

  FEP.renderers = {
    extOf: extOf,
    sanitizeHtml: sanitizeHtml,
    render: render
  };
})();

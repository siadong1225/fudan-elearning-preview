/* 扩展弹窗：读取 service worker 里的标记记录，纯展示，不接触课件内容 */
(function () {
  'use strict';
  var listEl = document.getElementById('list');

  function fmt(iso) {
    if (!iso) return '';
    try {
      var d = new Date(iso);
      return d.getMonth() + 1 + '/' + d.getDate() + ' ' +
        String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    } catch (e) { return ''; }
  }

  function render(marks) {
    var items = Object.keys(marks).map(function (k) { return marks[k]; })
      .sort(function (a, b) {
        return (b.downloadedAt || b.previewedAt || '').localeCompare(a.downloadedAt || a.previewedAt || '');
      });
    listEl.innerHTML = '';
    if (!items.length) {
      listEl.innerHTML = '<div class="empty">还没有记录<br/>去 elearning 点开一个课件试试</div>';
      return;
    }
    items.forEach(function (m) {
      var el = document.createElement('div');
      el.className = 'item';
      var name = document.createElement('div');
      name.className = 'name';
      name.textContent = m.name || ('课件 #' + m.courseId);
      var meta = document.createElement('div');
      meta.className = 'meta';
      if (m.previewedAt) {
        var p = document.createElement('span');
        p.className = 'pill';
        p.textContent = '✓ 已预览 ' + fmt(m.previewedAt);
        meta.appendChild(p);
      }
      if (m.downloadedAt) {
        var d = document.createElement('span');
        d.className = 'pill dl';
        d.textContent = '↓ 已下载 ' + fmt(m.downloadedAt);
        meta.appendChild(d);
      }
      el.appendChild(name);
      el.appendChild(meta);
      listEl.appendChild(el);
    });
  }

  function load() {
    chrome.runtime.sendMessage({ type: 'FEP_GET_MARKS' }, function (resp) {
      render((resp && resp.marks) || {});
    });
  }

  document.getElementById('clear').addEventListener('click', function () {
    chrome.runtime.sendMessage({ type: 'FEP_CLEAR_MARKS' }, load);
  });

  load();
})();

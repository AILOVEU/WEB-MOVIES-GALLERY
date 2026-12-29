/* =====================================================================
   通用站点导航（reports<年>.html 版）—— 与 index.html 的 .sitenav 同款
   - 链接：收藏/片单/TOP250 → index.html?view=…；年度大赏 → 本页（高亮 on）
   - 本地图/原始图：读写与 index.html 相同的 localStorage 键 javdb_img_mode，
     按 JAVDB_RPT_PAGE 的 local ↔ 远程映射即时切换页面上的图片（含后续动态渲染）
   - 重置：清空 javdb_prefs + javdb_img_mode 并刷新（同 index.html）
   由 _script/build/reports_page.py 注入进 reports<年>.html，勿手改产物。
   ===================================================================== */
(function () {
  'use strict';

  var PAGE = window.JAVDB_RPT_PAGE || {};
  var MODE_KEY = 'javdb_img_mode';
  var PREF_KEY = 'javdb_prefs';
  var MODE = 'local';
  try { MODE = localStorage.getItem(MODE_KEY) || 'local'; } catch (e) { }

  /* ---- 本地路径 ↔ 远程地址（反向映射） ---- */
  var L2R = {}, R2L = {};
  function addPair(local, remotes) {
    if (!local) return;
    for (var i = 0; i < remotes.length; i++) {
      var u = remotes[i];
      if (!u || u.indexOf('http') !== 0) continue;
      if (!L2R[local]) L2R[local] = u;
      if (!R2L[u]) R2L[u] = local;
    }
  }
  var bh = PAGE.byHash || {};
  Object.keys(bh).forEach(function (h) {
    var v = bh[h] || {};
    addPair(v.local, [v.cover, v.thumb, v.alt]);
  });
  var ac = PAGE.actors || {};
  Object.keys(ac).forEach(function (id) {
    var v = ac[id] || {};
    addPair(v.avatar_local, [v.avatar]);
  });

  /* 图片模式：把当前页面上所有 img 的 src 在本地/远程之间对调 */
  var busy = false;
  function mapSrc(src) {
    if (!src) return '';
    if (MODE === 'remote') return L2R[src] || '';
    return R2L[src] || '';
  }
  function applyOne(img) {
    var cur = img.getAttribute('src') || '';
    var next = mapSrc(cur);
    if (next && next !== cur) img.setAttribute('src', next);
  }
  function applyAll(root) {
    if (busy) return;
    busy = true;
    try {
      if (root && root.tagName === 'IMG') applyOne(root);
      else (root || document).querySelectorAll('img').forEach(applyOne);
    } finally { busy = false; }
  }
  window.__rdApplyImgMode = applyAll;

  /* 动态节点（原页 JS 渲染的 gallery、弹窗、懒加载分桶）出现时同步 */
  try {
    new MutationObserver(function (muts) {
      if (busy) return;
      for (var i = 0; i < muts.length; i++) {
        var m = muts[i];
        if (m.type === 'attributes') { if (m.target.tagName === 'IMG') applyAll(m.target); continue; }
        for (var j = 0; j < m.addedNodes.length; j++) {
          var n = m.addedNodes[j];
          if (n.nodeType === 1) applyAll(n);
        }
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  } catch (e) { }

  function syncBtns() {
    document.querySelectorAll('.sitenav .imgmode .btn').forEach(function (x) {
      x.classList.toggle('on', x.getAttribute('data-mode') === MODE);
    });
  }
  function setMode(m) {
    if (m !== 'local' && m !== 'remote') return;
    MODE = m;
    try { localStorage.setItem(MODE_KEY, m); } catch (e) { }
    syncBtns();
    applyAll(document);
  }

  var nav = document.getElementById('siteNav');
  if (nav) {
    var modeBox = document.getElementById('g-imgmode');
    if (modeBox) modeBox.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.btn') : null;
      if (b) setMode(b.getAttribute('data-mode'));
    });
    var reset = document.getElementById('g-reset');
    if (reset) reset.addEventListener('click', function () {
      if (!confirm('确定重置？将清空本地保存的视图选中态与图片来源设置，并刷新页面。')) return;
      try { localStorage.removeItem(PREF_KEY); localStorage.removeItem(MODE_KEY); } catch (e) { }
      location.reload();
    });
  }

  syncBtns();
  if (MODE === 'remote') applyAll(document);
})();

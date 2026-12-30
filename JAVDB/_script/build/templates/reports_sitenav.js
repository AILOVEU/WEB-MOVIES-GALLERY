/* =====================================================================
   通用站点导航（reports<年>.html 版）—— 与 index.html 的 .sitenav 同款
   - 链接：收藏/片单/TOP250 → index.html?view=…；年度大赏 → 本页（高亮 on）
   - 本地/联网：读写与 index.html 相同的 localStorage 键 javdb_img_mode。
     严格模式：
       local  页面 <img> 只能是 assets/ 本地图或占位图（data/site/ph_*.svg），
              没落盘的绝不发远程请求；构建期已把 src 写成本地/占位，
              原远程地址存在 data-remote-src 上。
       remote 用 data-remote-src（或反向映射 L2R）换回远程地址。
     弹窗层动态插入的图片由 MutationObserver 兜住；标注 data-keep-remote 的
     （如弹窗剧照预览 DMM 远程图）不参与切换。
   由 _script/build/reports_page.py 注入进 reports<年>.html，勿手改产物。
   ===================================================================== */
(function () {
  'use strict';

  var PAGE = window.JAVDB_RPT_PAGE || {};
  var MODE_KEY = 'javdb_img_mode';
  var PH_COVER = 'data/site/ph_cover.svg';
  var PH_AVATAR = 'data/site/ph_avatar.svg';
  var MODE = window.__rdImgMode || 'local';
  try { MODE = localStorage.getItem(MODE_KEY) === 'remote' ? 'remote' : 'local'; } catch (e) { }
  window.__rdImgMode = MODE;

  /* ---- 本地路径 ↔ 远程地址（反向映射，兜底没有 data-remote-src 的老节点） ---- */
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

  function isRemote(u) { return /^https?:\/\//i.test(u || ''); }
  function isAvatar(remote, img) {
    return /\/avatars\//.test(remote || '') || (img && /avatar/i.test(img.className || ''));
  }
  function localFor(remote, img) {
    return R2L[remote] || (isAvatar(remote, img) ? PH_AVATAR : PH_COVER);
  }

  /* 图片模式：本地模式只允许 assets/ 或占位图；联网模式换回 data-remote-src */
  var busy = false;
  function applyOne(img) {
    if (img.hasAttribute('data-keep-remote')) return;
    var cur = img.getAttribute('src') || '';
    var remote = img.getAttribute('data-remote-src') || '';
    if (!remote && isRemote(cur)) {
      remote = cur;
      img.setAttribute('data-remote-src', remote);
    }
    if (MODE === 'remote') {
      if (remote) {
        if (cur !== remote) img.setAttribute('src', remote);
        return;
      }
      if (L2R[cur] && cur !== L2R[cur]) img.setAttribute('src', L2R[cur]);
      return;
    }
    // local：绝不保留远程 src
    if (isRemote(cur)) {
      img.setAttribute('data-remote-src', cur);
      remote = cur;
    }
    if (!remote) return;                     // 已经是本地 assets/ 或占位图
    var target = localFor(remote, img);
    if (target && cur !== target) img.setAttribute('src', target);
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
    window.__rdImgMode = MODE;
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
  }

  syncBtns();
  applyAll(document);
})();

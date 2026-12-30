/* =====================================================================
   年度大赏 · 内置弹窗层（影片 / 女优）
   ---------------------------------------------------------------------
   拦截原页 /v/（影片）与 /actors/（女优）两类锚点的点击，改为站内弹窗：
     影片弹窗 = 年报字段（MOVIES_BY_TYPE / byHash）+ 本地库
                （movies.js、mag 分桶、smp 分桶、ltx.js、want/watched）
     女优弹窗 = 年报字段（actors 索引）+ 本地演员库（actors.js）
                + 年度榜单作品 + 本地库作品（标题命中兜底）
   其余链接（厂牌 / 系列 / 片单 / 番号前缀 / 返回主站）由构建脚本改写，
   本层不介入，页面外观与原页一致。
   由 _script/build/reports_page.py 内联进 reports<年>.html，勿手改产物。
   ===================================================================== */
(function () {
  'use strict';

  var PAGE = window.JAVDB_RPT_PAGE || {};
  var ORIGIN = PAGE.origin || 'https://javdb586.com';
  var YEAR = PAGE.year || '';
  var VER = PAGE.version || '';
  var MBT = window.JAVDB_RPT_MOVIES || null;          // 构建脚本补的 window 别名（原页内联数据）
  var BY_HASH = PAGE.byHash || {};
  var RPT_ACTORS = PAGE.actors || {};
  var TAB_LABEL = PAGE.tabLabels || {};

  // 重数据（movies.js 19MB / ltx / actors / want / watched）**首次开弹窗才注入**，首屏与原页一致
  var HEAVY = ['movies.js', 'ltx.js', 'actors.js', 'want.js', 'watched.js'];
  var MOVIES = {}, LT = {}, EXT = window.JAVDB_EXT_MOVIES || {}, WANT = [], WREC = {}, ACT_LIST = [], WANT_SET = {};
  var heavyReady = null;
  function ensureHeavy() {
    if (heavyReady) return heavyReady;
    heavyReady = Promise.all(HEAVY.map(function (f) {
      return new Promise(function (res) {
        var s = document.createElement('script');
        s.src = 'data/site/' + f + (VER ? '?v=' + VER : '');
        s.onload = s.onerror = function () { res(f); };
        document.head.appendChild(s);
      });
    })).then(function () {
      MOVIES = window.JAVDB_MOVIES || {};
      LT = window.JAVDB_LTX || {};
      EXT = window.JAVDB_EXT_MOVIES || EXT;
      WANT = window.JAVDB_WANT || [];
      WREC = window.JAVDB_WATCHED || {};
      ACT_LIST = (window.JAVDB_ACTORS && window.JAVDB_ACTORS.items) || [];
      WANT_SET = {}; WANT.forEach(function (c) { WANT_SET[c] = 1; });
      buildLocalIndex();
      return true;
    });
    return heavyReady;
  }

  var SVG_FALLBACK = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><rect width="320" height="200" fill="#131624"/>' +
    '<text x="160" y="106" text-anchor="middle" fill="#4b5168" font-size="34" font-family="sans-serif">JavDB</text></svg>');
  var PH_COVER = 'data/site/ph_cover.svg';
  var PH_AVATAR = 'data/site/ph_avatar.svg';
  function imgMode() {
    try { return localStorage.getItem('javdb_img_mode') === 'remote' ? 'remote' : 'local'; } catch (e) { return 'local'; }
  }

  /* ---------------- 小工具 ---------------- */
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function fmtNum(n) { n = Number(n || 0); return n >= 10000 ? (n / 10000).toFixed(1).replace(/\.0$/, '') + ' 万' : n.toLocaleString('en-US'); }
  function uniqFilter(list) { var seen = {}, out = []; for (var i = 0; i < list.length; i++) { var v = list[i]; if (v && !seen[v]) { seen[v] = 1; out.push(v); } } return out; }
  function splitNames(s) {
    return String(s || '').split(/[\/、,，|]+/).map(function (x) { return x.trim(); }).filter(function (x) { return x && x !== '-' && x.length < 30; });
  }
  function imgTag(srcs, cls, alt, ph, keepRemote) {
    var list = uniqFilter([].concat(srcs).filter(Boolean));
    ph = ph || PH_COVER;
    if (!list.length) return '<img class="' + (cls || '') + '" src="' + esc(ph) + '" alt="' + esc(alt || '') + '"' +
      (keepRemote ? ' data-keep-remote="1"' : '') + '>';
    return '<img class="' + (cls || '') + '" src="' + esc(list[0]) + '" alt="' + esc(alt || '') + '" loading="lazy" ' +
      'referrerpolicy="no-referrer" data-ph="' + esc(ph) + '"' + (keepRemote ? ' data-keep-remote="1"' : '') +
      ' data-alt="' + esc(JSON.stringify(list.slice(1))) + '" onerror="window.__rdImgErr(this)">';
  }
  window.__rdImgErr = function (img) {
    try {
      var a = JSON.parse(img.getAttribute('data-alt') || '[]');
      if (a.length) { img.setAttribute('data-alt', JSON.stringify(a.slice(1))); img.src = a[0]; return; }
    } catch (e) { }
    img.onerror = null; img.src = img.getAttribute('data-ph') || SVG_FALLBACK;
  };
  function copyText(t, done) {
    var ok = function () { done && done(); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(t).then(ok, function () { legacy(); ok(); });
    else { legacy(); ok(); }
    function legacy() {
      var ta = document.createElement('textarea'); ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.focus(); ta.select();
      try { document.execCommand('copy'); } catch (e) { }
      ta.remove();
    }
  }

  /* ---------------- 索引 ---------------- */
  var HIDX = {};             // 586 hash -> {page, lists:[{tab,rank}], ctx:[]}
  var CODE2HASH = {};        // 番号 -> 586 hash
  var AIDX = {};             // 演员 id -> 本地 actors.js 条目
  var NAME2ID = {};          // 演员名 -> 演员 id（年报页出现过的）
  var NAME2HASH = {};        // 演员名 -> [hash]（年报 80+ 部里出现过）
  var A_LOCAL = {};          // 演员名 -> [code]（本地库标题命中，惰性）

  function hEntry(h) { return HIDX[h] || (HIDX[h] = { page: null, lists: [], ctx: [] }); }

  function buildIndex() {
    Object.keys(MBT || {}).forEach(function (k) {
      (MBT[k] || []).forEach(function (v, i) {
        if (!v || !v.hash_id) return;
        var e = hEntry(v.hash_id);
        if (!e.page) e.page = v;
        e.lists.push({ tab: TAB_LABEL[k] || k, rank: i + 1 });
      });
    });
    Object.keys(BY_HASH).forEach(function (h) {
      var b = BY_HASH[h] || {}, e = hEntry(h);
      if (!e.page) e.page = b;
      else Object.keys(b).forEach(function (k) { if (k !== 'ctx' && e.page[k] == null) e.page[k] = b[k]; });
      [].concat(b.ctx || []).forEach(function (c) { if (c && e.ctx.indexOf(c) < 0) e.ctx.push(c); });
    });
    Object.keys(HIDX).forEach(function (h) {
      var p = HIDX[h].page || {};
      if (p.number) CODE2HASH[p.number] = h;
      (p.actors || []).forEach(function (n) {
        var arr = NAME2HASH[n] || (NAME2HASH[n] = []);
        if (arr.indexOf(h) < 0) arr.push(h);
      });
    });
    Object.keys(RPT_ACTORS).forEach(function (id) { var n = RPT_ACTORS[id] && RPT_ACTORS[id].name; if (n) NAME2ID[n] = id; });
  }

  // 本地演员库到位后再补一次（清单里的演员 id / 名字映射）
  function buildLocalIndex() {
    ACT_LIST.forEach(function (a) {
      if (!a || !a.id) return;
      AIDX[a.id] = a;
      if (a.name && !NAME2ID[a.name]) NAME2ID[a.name] = a.id;
    });
  }

  /* ---------------- 磁力 / 剧照分桶（与 index.html 同一套 bucket 规则） ---------------- */
  var MAG_N = 16, BK_LOAD = {};
  function bucket(code) {
    var s = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), h = 0;
    for (var i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
    return h % MAG_N;
  }
  function win(kind, b) { return window[(kind === 'mag' ? 'JAVDB_MAG_' : 'JAVDB_SMP_') + b]; }
  function ensure(kind, code, cb) {
    var b = bucket(code), key = kind + b;
    if (win(kind, b)) return cb(true);
    if (BK_LOAD[key]) { BK_LOAD[key].then(function () { cb(true); }, function () { cb(false); }); return; }
    BK_LOAD[key] = new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = 'data/site/' + kind + '/' + kind + '_' + b + '.js' + (VER ? '?v=' + VER : '');
      s.onload = res; s.onerror = function () { rej(new Error(key)); };
      document.head.appendChild(s);
    });
    BK_LOAD[key].then(function () { cb(true); }, function () { cb(false); });
  }

  /* ---------------- 数据拼装 ---------------- */
  function movieModel(arg) {
    arg = arg || {};
    var hash = arg.hash || '', code = arg.code || '';
    var e = (hash && HIDX[hash]) || (code && HIDX[CODE2HASH[code]]) || null;
    var p = (e && e.page) || {};
    hash = hash || (CODE2HASH[code] || '') || p.hash_id || '';
    code = code || p.number || '';
    var loc = MOVIES[code] || null;
    var ext = EXT[code] || null;
    var names = (p.actors && p.actors.length) ? p.actors.slice() : splitNames((ext && ext.actor) || '');
    var bh = BY_HASH[hash] || {};              // 静态锚点/落图信息（local 由 reports_assets.py 回填）
    // 严格本地/联网：本地模式只列本地封面（没有就显示占位图），联网模式才列远程封面
    var cover = imgMode() === 'remote'
      ? uniqFilter([p.cover_url, bh.cover, loc && loc.img, ext && ext.img, p.alt_cover_url, p.thumb_url])
      : uniqFilter([bh.local, loc && loc.local]);
    return {
      hash: hash, code: code || hash || '—',
      title: (loc && loc.title) || (ext && ext.title) || p.title || '',
      score: (loc && typeof loc.score === 'number') ? loc.score : (typeof p.score === 'number' ? p.score : null),
      votes: (loc && loc.votes) || null,
      date: (loc && loc.date) || p.release_date || '',
      tags: (loc && loc.tags) || [],
      actors: names,
      maker: p.maker_name || (ext && ext.maker) || '',
      cover: cover,
      video: loc && loc.video ? { src: loc.video, size: +loc.videosize || 0, label: '预告片' } : null,
      talk: loc && loc.talk ? { src: loc.talk, size: +loc.talksize || 0, label: '解说' } : null,
      local: !!loc, ext: !!ext,
      inWant: !!WANT_SET[code], inWatched: Object.prototype.hasOwnProperty.call(WREC, code),
      myScore: WREC[code],
      page: p, lists: (e && e.lists) || [], ctx: (e && e.ctx) || [],
      tag: p.tag || '',
      javdbUrl: (loc && loc.url) || (ORIGIN + '/v/' + hash),
      originUrl: ORIGIN + '/v/' + (hash || '')
    };
  }

  function localCodesByActor(name) {
    if (!name) return [];
    if (A_LOCAL[name]) return A_LOCAL[name];
    var out = [];
    Object.keys(MOVIES).forEach(function (c) {
      var m = MOVIES[c];
      if (m && (m.title || '').indexOf(name) >= 0) out.push(c);
    });
    A_LOCAL[name] = out;
    return out;
  }

  function actorModel(arg) {
    arg = arg || {};
    var id = arg.id || '', name = arg.name || '';
    var p = (id && RPT_ACTORS[id]) || null;
    var loc = (id && AIDX[id]) || null;
    if (!name) name = (p && p.name) || (loc && loc.name) || (arg.name || '');
    if (!id && name) id = NAME2ID[name] || '';
    // 年度榜单作品
    var hashes = [];
    if (name) {
      (NAME2HASH[name] || []).forEach(function (h) { if (hashes.indexOf(h) < 0) hashes.push(h); });
      if (p && p.reps) p.reps.forEach(function (h) { if (hashes.indexOf(h) < 0) hashes.unshift(h); });
    }
    // 本地库作品：优先演员清单，其次标题命中
    var codes = [];
    if (loc && loc.codes) codes = loc.codes.slice();
    else codes = localCodesByActor(name);
    var extra = [];
    codes.forEach(function (c) { if (!MOVIES[c]) extra.push(c); });
    var avatar = imgMode() === 'remote'
      ? uniqFilter([(p && p.avatar), (loc && loc.avatar)])
      : uniqFilter([(p && p.avatar_local), (loc && loc.avatar_local)]);
    return {
      id: id, name: name || '—',
      avatar: avatar,
      gain: p && p.gain, sub: p && p.sub, tags: (p && p.tags) || [], debut: p && p.debut,
      ctx: (p && p.ctx) || [], medal: p && p.medal,
      works: hashes.map(function (h) { return movieModel({ hash: h }); }),
      localCodes: codes, extraCodes: extra,
      originUrl: id ? ORIGIN + '/actors/' + id : '',
      javdbSearch: 'https://javdb.com/search?q=' + encodeURIComponent(name) + '&f=all'
    };
  }

  /* ---------------- 渲染片段 ---------------- */
  function flagsHTML(m) {
    var f = [];
    if (m.page && m.page.can_play) f.push('<span class="rd-flag play">可播</span>');
    if (m.page && m.page.has_cnsub) f.push('<span class="rd-flag cn">中字</span>');
    if (m.inWatched) f.push('<span class="rd-flag mine">已看过</span>');
    if (m.inWant) f.push('<span class="rd-flag mine">想看</span>');
    return f.length ? '<div class="rd-flags">' + f.join('') + '</div>' : '';
  }
  function actorChips(names) {
    if (!names.length) return '<span class="rd-kv-v" style="color:var(--text-muted)">—</span>';
    return '<div class="rd-chips">' + names.map(function (n) {
      return '<span class="rd-chip" data-actor-name="' + esc(n) + '">' + esc(n) + '</span>';
    }).join('') + '</div>';
  }
  function honorsHTML(m) {
    var out = [];
    m.lists.forEach(function (l) {
      out.push('<span class="rd-honor">' + esc(l.tab) + '<em>#' + l.rank + '</em></span>');
    });
    m.ctx.forEach(function (c) { out.push('<span class="rd-honor">' + esc(c) + '</span>'); });
    if (!out.length) return '';
    return '<div class="rd-sec"><div class="rd-sec-h">🏅 年度榜单表现 <small>来自年报页出现位置</small></div><div class="rd-honors">' + out.slice(0, 14).join('') + '</div></div>';
  }
  function mediaHTML(m) {
    var list = [m.talk, m.video].filter(Boolean);
    if (!list.length) return '';
    var tabs = list.length > 1
      ? '<div class="rd-vtabs">' + list.map(function (s, i) {
        return '<span class="rd-vtab' + (i ? '' : ' on') + '" data-src="' + esc(s.src) + '">' + esc(s.label) + '</span>';
      }).join('') + '</div>'
      : '';
    return '<div class="rd-sec"><div class="rd-sec-h">🎬 本地视频 <small>' + list.map(function (s) { return esc(s.label); }).join(' / ') + '</small></div>' +
      tabs +
      '<video class="rd-video" controls preload="metadata" src="' + encodeURI(list[0].src) + '" onerror="window.__rdMediaFail(this)"></video>' +
      '<div class="rd-verr">本地文件读不到（多半已搬到移动硬盘／别的磁盘）：<span class="rd-verr-p"></span></div>' +
      '<div class="rd-vfile"><span>' + esc(String(list[0].src).split('/').pop()) + '</span>' +
      '<a href="' + encodeURI(list[0].src) + '" target="_blank" rel="noopener">新窗口打开 →</a></div></div>';
  }
  window.__rdMediaFail = function (v) {
    var box = v.closest('.rd-sec'); if (!box) return;
    v.style.display = 'none';
    var e = box.querySelector('.rd-verr');
    if (e) { e.style.display = 'block'; var p = e.querySelector('.rd-verr-p'); if (p) p.textContent = v.currentSrc || v.getAttribute('src') || ''; }
  };

  function magListHTML(code) {
    var w = win('mag', bucket(code)) || {};
    var ltx = LT[code] || [];
    var raw = (w[code] || []).slice().sort(function (a, b) {
      var hd = function (m) { return ((m.tags || []).indexOf('高清') >= 0) ? 1 : 0; };
      return (hd(b) - hd(a)) || ((b.sizeMB || 0) - (a.sizeMB || 0));
    });
    var all = ltx.concat(raw);
    if (!all.length) return '<div class="rd-mag-empty">本地磁力库暂无该番号记录</div>';
    return '<div class="rd-mag">' + all.map(function (x) {
      var tags = (x.tags || []).map(function (t) {
        var cls = t === 'LTX' ? 'ltx' : (t === 'JAVBUS' ? 'jb' : (t === '高清' ? 'hd' : ''));
        return '<b class="' + cls + '">' + esc(t) + '</b>';
      }).join('');
      return '<div class="rd-mag-i">' +
        '<span class="rd-mag-n">' + esc(x.name || code) + '</span>' +
        '<span class="rd-mag-m">' + (x.size ? '<span>' + esc(x.size) + '</span>' : '') +
        (x.files ? '<span>' + esc(x.files) + ' 文件</span>' : '') +
        (x.date ? '<span>' + esc(String(x.date)) + '</span>' : '') + tags + '</span>' +
        '<button type="button" class="rd-btn" data-copy="' + esc(x.link) + '">复制</button>' +
        '<a class="rd-btn ghost" href="' + esc(x.link) + '">磁力打开</a></div>';
    }).join('') + '</div>';
  }
  function magSectionHTML(m) {
    if (!m.code) return '';
    var sec = '<div class="rd-sec" data-magsec="' + esc(m.code) + '"><div class="rd-sec-h">🧲 磁力链接 <small>本地库（LTX + JavDB + JavBus）</small></div>' +
      '<div class="rd-mag-body">' + (win('mag', bucket(m.code)) ? magListHTML(m.code) : '<div class="rd-skel" style="width:60%"></div>') + '</div></div>';
    return sec;
  }
  function smpSectionHTML(code) {
    if (!code) return '';
    var body = win('smp', bucket(code)) ? smpGrid(code) : '<div class="rd-skel" style="width:45%"></div>';
    return '<div class="rd-sec" data-smpsec="' + esc(code) + '"><div class="rd-sec-h">🖼 剧照预览 <small>DMM 远程图</small></div><div class="rd-smp-body">' + body + '</div></div>';
  }
  function smpGrid(code) {
    var w = win('smp', bucket(code)) || {}, urls = w[code] || [];
    if (!urls.length) return '<div class="rd-mag-empty">本地剧照库暂无该番号记录</div>';
    return '<div class="rd-smp-g">' + urls.slice(0, 24).map(function (u) {
      // 剧照预览同 index.html：只引用 DMM 远程地址，不参与本地/联网切换
      return '<a href="' + esc(u) + '" target="_blank" rel="noopener">' + imgTag(u, '', code, PH_COVER, true) + '</a>';
    }).join('') + '</div>';
  }

  function workCard(m, rank) {
    var has = m.local || m.ext;
    return '<div class="rd-work" data-hash="' + esc(m.hash) + '" data-code="' + esc(m.code) + '" title="' + esc(m.code + ' ' + m.title) + '">' +
      '<div class="rd-work-i">' + imgTag(m.cover, '', m.code, PH_COVER) +
      (rank ? '<span class="rk">#' + rank + '</span>' : '') +
      (has ? '<span class="lo">本地</span>' : '') + '</div>' +
      '<div class="rd-work-b"><div class="rd-work-n">' + esc(m.code) + '</div>' +
      '<div class="rd-work-m"><span class="s">' + (m.score != null ? '★ ' + Number(m.score).toFixed(2) : '') + '</span>' +
      '<span>' + esc((m.date || '').slice(0, 7)) + '</span></div></div></div>';
  }

  /* ---------------- 弹窗主体 ---------------- */
  function renderMovie(m) {
    var stats = [];
    if (m.votes) stats.push('<span><b>' + fmtNum(m.votes) + '</b> 人评</span>');
    if (m.page.want_watch_count != null) stats.push('<span>想看 <b>' + fmtNum(m.page.want_watch_count) + '</b></span>');
    if (m.page.watched_count != null) stats.push('<span>看过 <b>' + fmtNum(m.page.watched_count) + '</b></span>');
    if (m.page.views_count != null) stats.push('<span>浏览 <b>' + fmtNum(m.page.views_count) + '</b></span>');
    if (m.page.magnets_count != null) stats.push('<span>源站磁力 <b>' + fmtNum(m.page.magnets_count) + '</b></span>');

    var note = '';
    if (!m.local && !m.ext) {
      note = '<div class="rd-note">本地影片库 <b>未收录</b> 该番号（movies.js 无记录）。上面是年报页自带的信息，' +
        '磁力／剧照仍会按番号去本地资源库里找一次。</div>';
    } else if (!m.local && m.ext) {
      note = '<div class="rd-note">该番号不在主库，走 <b>reports2026 补源</b>（JavBus 抓的封面/标题，磁力已并入 magnets 库）。</div>';
    }

    var rev = (m.page.featured_review && m.page.featured_review.content)
      ? '<div class="rd-sec"><div class="rd-sec-h">💬 年度高赞短评</div><div class="rd-rev">“' + esc(m.page.featured_review.content) + '”' +
      '<small>❤ ' + fmtNum(m.page.featured_review.likes_count) + (m.page.featured_review.user_name ? ' · ' + esc(m.page.featured_review.user_name) : '') + '</small></div></div>'
      : '';

    return '<div class="rd-modal">' +
      '<button type="button" class="rd-back" title="返回上一个">←</button>' +
      '<button type="button" class="rd-x" title="关闭 (Esc)">×</button>' +
      '<div class="rd-pad">' +
      '<div class="rd-top">' +
      '<div class="rd-cover">' + imgTag(m.cover, '', m.code, PH_COVER) + flagsHTML(m) + '</div>' +
      '<div>' +
      '<div class="rd-code">' + esc(m.code) +
      (m.score != null ? '<span class="rd-sc">★ ' + Number(m.score).toFixed(2) + '</span>' : '') + '</div>' +
      '<div class="rd-title">' + esc(m.title || '（无标题）') + '</div>' +
      '<div class="rd-kv">' +
      '<div class="rd-kv-row"><span class="rd-kv-k">演员</span>' + actorChips(m.actors) + '</div>' +
      (m.maker ? '<div class="rd-kv-row"><span class="rd-kv-k">厂牌</span><span class="rd-kv-v">' + esc(m.maker) + '</span></div>' : '') +
      (m.date ? '<div class="rd-kv-row"><span class="rd-kv-k">发行</span><span class="rd-kv-v">' + esc(m.date) + '</span></div>' : '') +
      (stats.length ? '<div class="rd-kv-row"><span class="rd-kv-k">数据</span><div class="rd-stat-line">' + stats.join('') + '</div></div>' : '') +
      '</div>' +
      (m.lists.length || m.ctx.length || m.tag ? '<div class="rd-honors" style="margin-top:12px">' +
        (m.tag ? '<span class="rd-honor">' + esc(m.tag) + '</span>' : '') +
        m.lists.map(function (l) { return '<span class="rd-honor">' + esc(l.tab) + '<em>#' + l.rank + '</em></span>'; }).join('') +
        m.ctx.map(function (c) { return '<span class="rd-honor">' + esc(c) + '</span>'; }).join('') + '</div>' : '') +
      '</div></div>' +
      note + mediaHTML(m) + magSectionHTML(m) + smpSectionHTML(m.code) + rev +
      '<div class="rd-foot">' +
      '<a href="' + esc(m.javdbUrl) + '" target="_blank" rel="noopener">JavDB 详情页 →</a>' +
      (m.hash ? '<a href="' + esc(m.originUrl) + '" target="_blank" rel="noopener">年报原站详情 →</a>' : '') +
      '<a href="https://www.javbus.com/' + encodeURIComponent(m.code) + '" target="_blank" rel="noopener">JavBus →</a>' +
      '<span class="rd-tail">弹窗内数据：本地库 ' + (m.local ? '✔' : '✖') + ' · 年报 ✔</span>' +
      '</div>' +
      '</div></div>';
  }

  function renderActor(a) {
    var head = '<div class="rd-actor-top">' +
      imgTag(a.avatar, 'rd-ava', a.name, PH_AVATAR) +
      '<div style="min-width:0">' +
      '<div class="rd-actor-name">' + esc(a.name) + (a.medal ? ' ' + esc(a.medal) : '') + '</div>' +
      (a.gain ? '<div class="rd-actor-sub">2026 涨粉 <strong>' + esc(a.gain) + '</strong></div>' : '') +
      (a.sub ? '<div class="rd-actor-sub">' + esc(a.sub) + '</div>' : '') +
      (a.debut ? '<div class="rd-actor-sub">' + esc(a.debut) + '</div>' : '') +
      (a.tags.length ? '<div class="rd-chips" style="margin-top:8px">' + a.tags.map(function (t) { return '<span class="rd-chip plain">' + esc(t) + '</span>'; }).join('') + '</div>' : '') +
      '</div></div>';

    var ctx = a.ctx.length ? '<div class="rd-honors" style="margin-top:12px">' + a.ctx.map(function (c) { return '<span class="rd-honor">' + esc(c) + '</span>'; }).join('') + '</div>' : '';

    var works = a.works.length
      ? '<div class="rd-sec"><div class="rd-sec-h">🏆 年度榜单作品 <small>' + a.works.length + ' 部（年报页 80 部片池内命中）</small></div>' +
      '<div class="rd-works">' + a.works.map(function (m, i) { return workCard(m, m.lists.length ? m.lists[0].rank : 0); }).join('') + '</div></div>'
      : '';

    var locCodes = a.localCodes.slice();
    var locWorks = locCodes.map(function (c) { return movieModel({ code: c }); });
    locWorks.sort(function (x, y) { return (y.date || '').localeCompare(x.date || '') || ((y.score || 0) - (x.score || 0)); });
    var magN = 0;
    locCodes.forEach(function (c) { magN += (LT[c] || []).length; });
    var localSec = locWorks.length
      ? '<div class="rd-sec"><div class="rd-sec-h">📚 本地库收录 <small>' + locWorks.length + ' 部' +
      (a.id && AIDX[a.id] ? '（演员清单）' : '（标题命中）') + (magN ? ' · LTX ' + magN + ' 条' : '') + '</small></div>' +
      '<div class="rd-works">' + locWorks.slice(0, 40).map(function (m) { return workCard(m, 0); }).join('') + '</div>' +
      (locWorks.length > 40 ? '<div class="rd-mag-empty" style="margin-top:8px">仅列最近 40 部，共 ' + locWorks.length + ' 部</div>' : '') +
      '</div>'
      : '<div class="rd-sec"><div class="rd-sec-h">📚 本地库收录</div><div class="rd-mag-empty">本地库没搜到这位演员的作品（可用下方原站/搜索链接补抓）</div></div>';

    return '<div class="rd-modal">' +
      '<button type="button" class="rd-back" title="返回上一个">←</button>' +
      '<button type="button" class="rd-x" title="关闭 (Esc)">×</button>' +
      '<div class="rd-pad">' + head + ctx + works + localSec +
      '<div class="rd-foot">' +
      (a.id ? '<a href="' + esc(a.originUrl) + '" target="_blank" rel="noopener">年报原站演员页 →</a>' : '') +
      '<a href="' + esc(a.javdbSearch) + '" target="_blank" rel="noopener">JavDB 搜索该演员 →</a>' +
      '<a href="index.html#collection" >本地演员清单 →</a>' +
      '<span class="rd-tail">弹窗内数据：年报 ' + (RPT_ACTORS[a.id] ? '✔' : '✖') + ' · 本地库 ' + (locWorks.length ? '✔' : '✖') + '</span>' +
      '</div>' +
      '</div></div>';
  }

  /* ---------------- 容器与交互 ---------------- */
  var mask = document.getElementById('rdMask');
  var stage = document.getElementById('rdStage');
  if (!mask || !stage) return;
  var stack = [];
  var lastFocus = null;

  var heavyDone = false;
  function skeleton(item) {
    var t = '正在载入本地资源库…';
    if (item.kind === 'movie') {
      var p = (HIDX[(item.arg && item.arg.hash) || ''] || {}).page || {};
      t = '正在载入本地资源库（磁力 / 剧照 / 影片库）… ' + (p.number || '');
    } else if (item.arg && item.arg.id && RPT_ACTORS[item.arg.id]) {
      t = '正在载入本地资源库… ' + (RPT_ACTORS[item.arg.id].name || '');
    }
    return '<div class="rd-modal"><button type="button" class="rd-x">×</button><div class="rd-pad">' +
      '<div class="rd-code" style="font-size:15px">' + esc(t) + '</div>' +
      '<div style="margin-top:14px;display:flex;flex-direction:column;gap:9px">' +
      '<div class="rd-skel" style="width:70%"></div><div class="rd-skel" style="width:52%"></div><div class="rd-skel" style="width:63%"></div></div>' +
      '<div class="rd-mag-empty" style="margin-top:16px">首次打开需要读 data/site 下的本地库（约 20 MB，只加载一次）</div>' +
      '</div></div>';
  }

  function paint(item) {
    if (!item) return;
    if (!heavyDone) {
      stage.innerHTML = skeleton(item);
      var bk = stage.querySelector('.rd-back'); if (bk) bk.style.display = 'none';
      ensureHeavy().then(function () { heavyDone = true; paint(item); },
        function () { heavyDone = true; paint(item); });
      return;
    }
    var model = item.kind === 'actor' ? actorModel(item.arg) : movieModel(item.arg);
    stage.innerHTML = item.kind === 'actor' ? renderActor(model) : renderMovie(model);
    // 分桶懒加载：回来只替换对应区块，避免整窗重绘打断播放
    if (item.kind === 'movie' && model.code) {
      var code = model.code;
      ensure('mag', code, function (ok) {
        var box = stage.querySelector('[data-magsec="' + code + '"] .rd-mag-body');
        if (!box) return;
        box.innerHTML = ok ? magListHTML(code) : '<div class="rd-mag-empty">磁力分桶加载失败（data/site/mag 读不到）</div>';
      });
      ensure('smp', code, function (ok) {
        var box = stage.querySelector('[data-smpsec="' + code + '"] .rd-smp-body');
        if (box && ok) box.innerHTML = smpGrid(code);
        else if (box) box.innerHTML = '';
      });
    }
    var bk = stage.querySelector('.rd-back');
    if (bk) bk.style.display = stack.length > 1 ? '' : 'none';
    stage.scrollTop = 0;
  }
  function show(kind, arg, push) {
    if (push !== false && (!stack.length || stack[stack.length - 1].kind !== kind || JSON.stringify(stack[stack.length - 1].arg) !== JSON.stringify(arg))) {
      stack.push({ kind: kind, arg: arg });
    }
    if (!mask.classList.contains('show')) lastFocus = document.activeElement;
    mask.classList.add('show');
    document.body.classList.add('rd-lock');
    paint(stack[stack.length - 1]);
  }
  function goBack() {
    if (stack.length <= 1) return close();
    stack.pop(); paint(stack[stack.length - 1]);
  }
  function close() {
    var v = stage.querySelector('video'); if (v) { try { v.pause(); } catch (e) { } }
    stack = []; mask.classList.remove('show'); document.body.classList.remove('rd-lock'); stage.innerHTML = '';
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus(); } catch (e) { } }
  }

  mask.addEventListener('click', function (e) { if (e.target === mask) close(); });
  document.addEventListener('keydown', function (e) {
    if (!mask.classList.contains('show')) return;
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    else if (e.key === 'Backspace' && stack.length > 1) { e.preventDefault(); goBack(); }
  });

  /* 弹窗内部动作（委托，重绘后依然有效） */
  stage.addEventListener('click', function (e) {
    if (e.target.closest('.rd-x')) return close();
    if (e.target.closest('.rd-back')) return goBack();
    var cp = e.target.closest('[data-copy]');
    if (cp) {
      var btn = cp;
      copyText(btn.getAttribute('data-copy'), function () {
        var old = btn.textContent; btn.textContent = '已复制'; btn.classList.add('ok');
        setTimeout(function () { btn.textContent = old; btn.classList.remove('ok'); }, 1100);
      });
      return e.preventDefault();
    }
    var tab = e.target.closest('.rd-vtab');
    if (tab) {
      var sec = tab.closest('.rd-sec'), v = sec && sec.querySelector('video');
      if (v) {
        sec.querySelectorAll('.rd-vtab').forEach(function (x) { x.classList.toggle('on', x === tab); });
        v.style.display = ''; v.src = encodeURI(tab.getAttribute('data-src')); v.load();
        var er = sec.querySelector('.rd-verr'); if (er) er.style.display = 'none';
        var fl = sec.querySelector('.rd-vfile');
        if (fl) fl.innerHTML = '<span>' + esc(String(tab.getAttribute('data-src')).split('/').pop()) + '</span>' +
          '<a href="' + encodeURI(tab.getAttribute('data-src')) + '" target="_blank" rel="noopener">新窗口打开 →</a>';
      }
      return;
    }
    var chip = e.target.closest('[data-actor-name]');
    if (chip) return show('actor', { name: chip.getAttribute('data-actor-name') });
    var work = e.target.closest('.rd-work');
    if (work) {
      return show('movie', { hash: work.getAttribute('data-hash') || '', code: work.getAttribute('data-code') || '' });
    }
  });
  // 剧照/磁力里的外链不拦截（保持新窗口行为）

  /* ---------------- 拦截原页的影片 / 女优链接 ---------------- */
  function route(href) {
    var m = /^\/v\/([A-Za-z0-9]+)/.exec(href || '');
    if (m) return { kind: 'movie', arg: { hash: m[1], code: (HIDX[m[1]] && HIDX[m[1]].page && HIDX[m[1]].page.number) || CODE2HASH[m[1]] || '' } };
    m = /^\/actors\/([A-Za-z0-9]+)/.exec(href || '');
    if (m) return { kind: 'actor', arg: { id: m[1] } };
    return null;
  }
  document.addEventListener('click', function (e) {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;   // 修饰键交给浏览器
    if (mask.contains(e.target)) return;                                              // 弹窗内部自己处理
    var a = e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    var href = a.getAttribute('href') || '';
    var hit = route(href);
    if (!hit) return;
    e.preventDefault(); e.stopPropagation();
    if (hit.kind === 'movie' && !hit.arg.code && !HIDX[hit.arg.hash]) {
      // 数据里查不到的 hash：仍开窗，退化成「按 hash 展示 + 本地库搜索」
      hit.arg.code = '';
    }
    show(hit.kind, hit.arg);
  }, true);

  /* ---------------- 启动 ---------------- */
  buildIndex();
  // 顶部/底部「返回主站」保持构建脚本改写后的 index.html；这里只补一个键盘可达的关闭
  window.JAVDB_RPT_MODAL = { open: show, close: close, movie: movieModel, actor: actorModel, index: HIDX };
})();

/* 手机端布局体检（CDP，390x844 / 430x932 两档）
 * 用法：node _script/verify/mobile_check.js [width] [height]
 * 检查：横向溢出、导航与视图头部重叠、控件折行撑高、弹层是否贴边、并出图到 _logs/shots/
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const W = +(process.argv[2] || 390), H = +(process.argv[3] || 844);
const PORT = 9333;
const PROFILE = path.join(ROOT, '_pipeline', 'rdv_chrome');
const SHOTS = path.join(ROOT, '_logs', 'shots');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
let WS = null;
for (const p of ['D:\\workspace\\z_NUXT_CN_OPTIONS\\node_modules\\ws', 'D:\\workspace\\a_AIO_PC\\node_modules\\ws', 'ws']) {
  try { WS = require(p); break; } catch (e) { /* next */ }
}
if (!WS) { console.error('找不到 ws 模块'); process.exit(2); }
fs.mkdirSync(SHOTS, { recursive: true });

const gj = (p, m) => new Promise((res, rej) => {
  const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: m || 'GET', agent: false }, x => {
    let d = ''; x.on('data', c => { d += c; }); x.on('end', () => { try { res(JSON.parse(d)); } catch (e) { res(null); } });
  }); r.on('error', rej); r.end();
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* 一次 evaluate 拿全套几何体检数据 */
const AUDIT = `(function(){
  var vw = window.innerWidth, out = {vw:vw, overflow:[], overlap:[], tall:[]};
  /* 自身或任一祖先可横向滚动（overflow-x:auto/scroll）的，越界不算溢出 */
  function scrollable(el){
    for (var n = el; n && n !== document.body; n = n.parentElement) {
      var ox = getComputedStyle(n).overflowX;
      if (ox === 'auto' || ox === 'scroll') return true;
    }
    return false;
  }
  [].slice.call(document.querySelectorAll('body *')).forEach(function(el){
    var r = el.getBoundingClientRect();
    if (r.width && r.right > vw + 1 && !scrollable(el)) {
      var p = el.parentElement, pr = p ? p.getBoundingClientRect() : null;
      if (pr && pr.right <= vw + 1) out.overflow.push((el.className||el.tagName)+' right='+Math.round(r.right));
    }
  });
  var nav = document.querySelector('.sitenav');
  if (nav) {
    var nr = nav.getBoundingClientRect();
    out.nav = {h: Math.round(nr.height), bottom: Math.round(nr.bottom)};
    [].slice.call(document.querySelectorAll('section.view:not(.hidden) header')).forEach(function(hd){
      var hr = hd.getBoundingClientRect();
      if (hr.top < nr.bottom - 1 && hr.height > 0) out.overlap.push('header ' + hd.parentElement.id + ' top=' + Math.round(hr.top) + ' < nav.bottom=' + Math.round(nr.bottom));
    });
    [].slice.call(document.querySelectorAll('.slinks a')).forEach(function(a){
      if (a.getBoundingClientRect().top < nr.top - 1) out.overlap.push('导航链接折行溢出: ' + a.textContent);
    });
  }
  [].slice.call(document.querySelectorAll('section.view:not(.hidden) .hwrap, section.view:not(.hidden) .statusbar')).forEach(function(b){
    if (b.getBoundingClientRect().height > 220) out.tall.push((b.className||'')+' h='+Math.round(b.getBoundingClientRect().height));
  });
  out.docScrollW = document.documentElement.scrollWidth;
  return JSON.stringify(out);
})()`;

(async () => {
  let up = await gj('/json/version').catch(() => null);
  if (!up) {
    fs.mkdirSync(PROFILE, { recursive: true });
    cp.spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + PROFILE,
      '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--window-size=' + W + ',' + H, 'about:blank'],
      { stdio: 'ignore', detached: true }).unref();
    for (let i = 0; i < 40 && !up; i++) { await sleep(700); up = await gj('/json/version').catch(() => null); }
  }
  if (!up) throw new Error('Chrome 起不来');
  const tab = await gj('/json/new?about:blank', 'PUT');
  const ws = new WS(tab.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 33554432 });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  let id = 0; const pend = {};
  ws.on('message', b => { const m = JSON.parse(b.toString()); if (m.id && pend[m.id]) { pend[m.id](m); delete pend[m.id]; } });
  const send = (method, params) => new Promise((res, rej) => {
    const i = ++id; pend[i] = m => m.error ? rej(new Error(method + ' ' + JSON.stringify(m.error).slice(0, 160))) : res(m.result);
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const ev = async e => {
    const r = await send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error('eval ' + JSON.stringify(r.exceptionDetails).slice(0, 200));
    return r.result.value;
  };
  await send('Runtime.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 2, mobile: true });
  await send('Emulation.setUserAgentOverride', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1' });

  const R = [];
  const ok = (n, c, x) => R.push([c ? 'PASS' : 'FAIL', n, x == null ? '' : String(x)]);
  const shot = async f => {
    const s = await send('Page.captureScreenshot', { format: 'jpeg', quality: 72 });
    fs.writeFileSync(path.join(SHOTS, f), Buffer.from(s.data, 'base64'));
  };
  const open = async file => {
    await send('Page.navigate', { url: 'file:///' + path.join(ROOT, file).replace(/\\/g, '/') });
    for (let i = 0; i < 60; i++) { if (await ev('document.readyState') === 'complete') break; await sleep(400); }
    await sleep(2500);
  };
  const audit = async label => {
    const a = JSON.parse(await ev(AUDIT));
    ok(label + '：无横向溢出', a.docScrollW <= a.vw + 1, 'scrollW ' + a.docScrollW + ' / vw ' + a.vw + (a.overflow.length ? ' | ' + a.overflow.slice(0, 3).join(' ; ') : ''));
    ok(label + '：导航不折行、不压头部', a.overlap.length === 0, a.overlap.slice(0, 3).join(' ; ') || ('nav h=' + (a.nav && a.nav.h)));
    ok(label + '：头部区块没被撑爆', a.tall.length === 0, a.tall.join(' ; '));
    return a;
  };

  /* ---------- index.html 三视图 + 年度大赏榜单 ---------- */
  await open('index.html');
  const idxNav = JSON.parse(await ev("(function(){var s=document.querySelector('.sitenav');return JSON.stringify({" +
    "mode:[].slice.call(s.querySelectorAll('#g-imgmode .btn')).map(function(b){return b.textContent.trim()})," +
    "reset:!!s.querySelector('#g-reset,.resetbtn')});})()"));
  ok('index：导航只有「本地 / 联网」切换、无刷新按钮', idxNav.mode.join(',') === '本地,联网' && idxNav.reset === false, idxNav.mode.join(',') + ' reset=' + idxNav.reset);
  await ev("document.getElementById('topnav').querySelector('[data-view=mylist]').click()"); await sleep(900);
  await audit('index/片单'); await shot('mob_01_index_mylist.jpg');
  await ev("document.getElementById('m-fbtn').click()"); await sleep(500);
  await shot('mob_02_index_filters.jpg');
  await ev("document.getElementById('topnav').querySelector('[data-view=collection]').click()"); await sleep(900);
  await audit('index/收藏'); await shot('mob_03_index_collection.jpg');
  await ev("document.getElementById('topnav').querySelector('[data-view=top250]').click()"); await sleep(900);
  await audit('index/TOP250'); await shot('mob_04_index_top250.jpg');
  /* 年度大赏已是导航的独立第四分类：TOP250 里不该再有二级切换条 */
  const noCatBar = await ev("(function(){return !document.getElementById('t-catsel') && !document.getElementById('t-pagebtn');})()");
  ok('index/TOP250：没有二级榜单切换条', noCatBar === true, noCatBar ? '已移除' : '仍存在');
  const navHref = await ev("(function(){var a=[].slice.call(document.querySelectorAll('#topnav a')).filter(function(x){return x.textContent.indexOf('年度大赏')>=0})[0];return a?a.getAttribute('href'):'';})()");
  ok('导航「年度大赏」独立指向年报页', navHref === 'reports2026.html', navHref);
  const tRows = await ev("(function(){var h=document.querySelector('#view-top250 .hwrap');return Math.round(h.getBoundingClientRect().height);})()");
  const tLim = W <= 640 ? 190 : 240;
  ok('index/TOP250：头部高度收敛', tRows > 0 && tRows < tLim, tRows + 'px (阈值 ' + tLim + ')');
  await shot('mob_05_index_top250_head.jpg');
  await ev("(function(){var c=document.querySelector('#t-grid .card');if(c)c.click();})()"); await sleep(6000);
  const mm = await ev("(function(){var m=document.querySelector('.modal');if(!m)return 'no-modal';var r=m.getBoundingClientRect();return Math.round(r.width)+'x'+Math.round(r.height)+' top='+Math.round(r.top);})()");
  ok('index：影片弹层适配窄屏', mm !== 'no-modal' && Number(mm.split('x')[0]) <= W, mm);
  await shot('mob_06_index_modal.jpg');
  await ev("document.getElementById('mx').click()"); await sleep(400);

  /* ---------- reports2026.html ---------- */
  await open('reports2026.html');
  const rp = JSON.parse(await ev(`(function(){
    var vw=window.innerWidth,o={vw:vw,scrollW:document.documentElement.scrollWidth,wide:[],navH:0,navTop:0};
    var tb=document.querySelector('.sitenav'); if(tb){var r=tb.getBoundingClientRect();o.navH=Math.round(r.height);o.navTop=Math.round(r.top);
      o.navLinks=[];[].slice.call(tb.querySelectorAll('#topnav a')).forEach(function(a){if(a.getBoundingClientRect().top < r.top-1)o.navLinks.push(a.textContent);});}
    o.oldTop=!!document.querySelector('.topbar'); o.safe=!!document.querySelector('#safeToggle,.safe-banner')||typeof window.toggleSafeMode==='function';
    [].slice.call(document.querySelectorAll('.crowns-grid,.kpi-grid,.classic-grid,.newcomer-grid,.actor-podium,.movie-gallery,.months-grid,.lists-grid,.reviews-grid')).forEach(function(g){
      var cs=getComputedStyle(g); o.wide.push(g.className.split(' ')[0]+':'+cs.gridTemplateColumns.split(' ').length+'列');
    });
    return JSON.stringify(o);
  })()`));
  ok('年报页：无横向溢出', rp.scrollW <= rp.vw + 1, 'scrollW ' + rp.scrollW + ' / vw ' + rp.vw);
  ok('年报页：使用通用 .sitenav（无原 topbar / 无安全模式）', !rp.oldTop && !rp.safe && rp.navH > 0 && (!rp.navLinks || rp.navLinks.length === 0), 'nav h=' + rp.navH + (rp.oldTop ? ' 仍有 .topbar' : '') + (rp.safe ? ' 仍有安全模式' : ''));
  const heroGap = await ev("(function(){var n=document.querySelector('.sitenav').getBoundingClientRect(),e=document.querySelector('.hero-eyebrow').getBoundingClientRect();return Math.round(e.top-n.bottom);})()");
  const heroLim = W <= 640 ? 26 : 34;
  ok('年报页：导航到首屏徽章的空隙已压紧', heroGap >= 0 && heroGap <= heroLim, heroGap + 'px (上限 ' + heroLim + ')');
  const expectCols = W <= 640 ? /crowns-grid:2列/ : /crowns-grid:5列/;
  ok('年报页：网格列数符合视口档位', expectCols.test(rp.wide.join(',')), rp.wide.slice(0, 6).join(' '));
  await shot('mob_07_reports_top.jpg');
  await ev("document.querySelector('a[href=\"/v/nK7zbV\"]').click()");
  for (let i = 0; i < 60 && !(await ev("!!document.querySelector('#rdStage .rd-title')")); i++) await sleep(500);
  const rm = JSON.parse(await ev("(function(){var m=document.querySelector('#rdStage .rd-modal');var t=document.querySelector('#rdStage .rd-top');var cs=getComputedStyle(t);var r=m.getBoundingClientRect();return JSON.stringify({w:Math.round(r.width),stack:cs.gridTemplateColumns.split(' ').length===1,over:r.right>window.innerWidth+1});})()"));
  ok('年报页：弹窗宽度不溢出', !rm.over && rm.w <= W, JSON.stringify(rm));
  ok(W <= 640 ? '年报页：弹窗头部窄屏改堆叠' : '年报页：弹窗头部桌面保持左右分栏', rm.stack === (W <= 640), 'grid 列数=1: ' + rm.stack);
  await shot('mob_08_reports_modal.jpg');
  await ev("document.querySelector('#rdStage .rd-x').click()"); await sleep(400);
  await ev("document.querySelector('a[href=\"/actors/RdEb4\"]').click()");
  for (let i = 0; i < 60 && !(await ev("!!document.querySelector('#rdStage .rd-actor-name')")); i++) await sleep(500);
  await shot('mob_09_reports_actor.jpg');
  await ev("document.querySelector('#rdStage .rd-x').click()"); await sleep(300);
  await ev("document.querySelector('#topnav a[href*=collection]').click()"); await sleep(1800);
  ok('年报页：通用导航「收藏」能进 index 对应视图', String(await ev('location.pathname')).indexOf('index.html') > 0 && !(await ev("document.getElementById('view-collection').classList.contains('hidden')")), await ev("location.search") + ' view-collection 可见');

  console.log('\n===== 手机端体检 ' + W + 'x' + H + ' =====');
  let bad = 0;
  R.forEach(x => { if (x[0] === 'FAIL') bad++; console.log(' ' + x[0] + '  ' + x[1] + (x[2] ? '  -> ' + x[2] : '')); });
  console.log('\n截图: ' + SHOTS + '\\mob_*');
  console.log('结论: ' + (bad ? bad + ' 项未过' : '全部通过'));
  ws.close(); await gj('/json/close/' + tab.id).catch(() => { });
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });

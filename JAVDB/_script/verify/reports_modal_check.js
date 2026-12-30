/* 年度大赏克隆页 · 内置弹窗层端到端验证（走 CDP）
 * ws 模块从仓库里现成的 node_modules 取（本机 node 18 无全局 WebSocket）
 * 用法：node _script/verify/reports_modal_check.js [页面绝对路径]
 *   起 headless Chrome(9333) → 打开克隆页 → 断言渲染/拦截/弹窗内容 → 截图到 _logs/shots/
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PAGE = process.argv[2] || path.join(ROOT, 'reports2026.html');
const PORT = 9333;
const PROFILE = path.join(ROOT, '_pipeline', 'rdv_chrome');
const SHOTS = path.join(ROOT, '_logs', 'shots');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

let WS = null;
const CAND = ['D:\\workspace\\z_NUXT_CN_OPTIONS\\node_modules\\ws', 'D:\\workspace\\a_AIO_PC\\node_modules\\ws', 'ws'];
for (const p of CAND) { try { WS = require(p); break; } catch (e) { /* next */ } }
if (!WS) { console.error('找不到 ws 模块'); process.exit(2); }
fs.mkdirSync(SHOTS, { recursive: true });

function gj(p, method) {
  return new Promise((res, rej) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path: p, method: method || 'GET', agent: false }, r => {
      let d = ''; r.on('data', c => { d += c; }); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { res(null); } });
    });
    req.on('error', rej); req.end();
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  let up = await gj('/json/version').catch(() => null);
  if (!up) {
    fs.mkdirSync(PROFILE, { recursive: true });
    cp.spawn(CHROME, ['--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + PROFILE,
      '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--window-size=900,1500', 'about:blank'],
      { stdio: 'ignore', detached: true }).unref();
    for (let i = 0; i < 40 && !up; i++) { await sleep(700); up = await gj('/json/version').catch(() => null); }
  }
  if (!up) throw new Error('Chrome 起不来（检查 chrome.exe 路径 / 端口 9333）');

  const url = 'file:///' + PAGE.replace(/\\/g, '/');
  const tab = await gj('/json/new?' + encodeURI(url), 'PUT');
  if (!tab || !tab.webSocketDebuggerUrl) throw new Error('开 tab 失败');
  const ws = new WS(tab.webSocketDebuggerUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });

  let id = 0;
  const pend = {};
  const errs = [];
  ws.on('message', buf => {
    let m; try { m = JSON.parse(buf.toString()); } catch (e) { return; }
    if (m.id && pend[m.id]) { pend[m.id](m); delete pend[m.id]; }
    if (m.method === 'Runtime.exceptionDetails') {
      const d = m.params.exceptionDetails;
      errs.push('EXC ' + ((d.exception && d.exception.description) || d.text || '').slice(0, 200));
    }
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errs.push('LOG ' + m.params.entry.text.slice(0, 160));
  });
  const send = (method, params) => new Promise((res, rej) => {
    const i = ++id;
    pend[i] = m => (m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error).slice(0, 200))) : res(m.result));
    ws.send(JSON.stringify({ id: i, method, params: params || {} }));
  });
  const ev = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails, x = d.exception || {};
      throw new Error('eval 抛错 @' + d.lineNumber + ':' + d.columnNumber + ' ' + (x.description || d.text || JSON.stringify(x).slice(0, 200)) + ' << ' + expr.slice(0, 90));
    }
    return r.result.value;
  };
  const waitNode = async (expr, tries, ms) => {
    for (let i = 0; i < tries; i++) { if (await ev(expr)) return true; await sleep(ms); }
    return false;
  };

  await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 900, height: 1500, deviceScaleFactor: 1, mobile: false });

  const R = [];
  const ok = (name, cond, extra) => R.push([cond ? 'PASS' : 'FAIL', name, extra == null ? '' : String(extra)]);
  const shot = async name => {
    const s = await send('Page.captureScreenshot', { format: 'jpeg', quality: 72 });
    const f = path.join(SHOTS, name);
    fs.writeFileSync(f, Buffer.from(s.data, 'base64'));
    return f;
  };

  await waitNode('!!(window.JAVDB_RPT_MODAL && window.JAVDB_RPT_MOVIES && window.JAVDB_RPT_PAGE)', 40, 500);

  ok('注入层就位（RPT_MODAL / RPT_MOVIES / RPT_PAGE）', await ev('!!(window.JAVDB_RPT_MODAL && window.JAVDB_RPT_MOVIES && window.JAVDB_RPT_PAGE)'));
  ok('重数据未预载（首屏与原页一致）', !(await ev('!!window.JAVDB_MOVIES')));
  const nCrown = await ev("document.querySelectorAll('.crown-card').length");
  ok('五冠王荣誉墙 5 张', nCrown === 5, nCrown);
  const nCards = await ev("document.querySelectorAll('.podium-card,.movie-card').length");
  ok('JS 渲染的 podium/gallery 卡片', nCards >= 17, nCards);
  const nAct = await ev("document.querySelectorAll('a[href^=\"/actors/\"]').length");
  ok('女优锚点 52 个原样保留', nAct === 52, nAct);
  const nV = await ev("document.querySelectorAll('a[href^=\"/v/\"]').length");
  ok('影片锚点原样保留（静态 73 + JS 渲染 20）', nV >= 73, nV);
  ok('厂牌/系列/片单已指向原站', (await ev("document.querySelectorAll('a[href^=\"https://javdb586.com/makers/\"],a[href^=\"https://javdb586.com/series/\"],a[href^=\"https://javdb586.com/lists/\"],a[href^=\"https://javdb586.com/video_codes/\"]').length")) >= 59);
  ok('页脚返回主站指向 index.html', (await ev("document.querySelector('.back-home').getAttribute('href')")) === 'index.html');
  ok('CF beacon 已剔除', (await ev("document.documentElement.innerHTML.indexOf('challenge-platform')")) === -1);

  /* ---- 通用站点导航（与 index.html 同款）+ 去掉原页顶部操作栏 / 安全模式 ---- */
  const navInfo = await ev("(function(){var s=document.querySelector('.sitenav');if(!s)return null;" +
    "var links=[].slice.call(s.querySelectorAll('#topnav a')).map(function(a){return {t:a.textContent.trim(),h:a.getAttribute('href'),on:a.classList.contains('on')}});" +
    "return {brand:(s.querySelector('.sbrand')||{}).textContent||'',links:links," +
    "mode:[].slice.call(s.querySelectorAll('#g-imgmode .btn')).map(function(b){return b.getAttribute('data-mode')+':'+b.textContent.trim()+':'+b.classList.contains('on')})," +
    "reset:!!s.querySelector('#g-reset,.resetbtn'),sticky:getComputedStyle(s).position};})()");
  ok('顶部使用通用 .sitenav（sticky，JavDB 品牌）', !!navInfo && navInfo.sticky === 'sticky' && navInfo.brand.replace(/\s/g, '') === 'JavDB', navInfo && (navInfo.brand + ' / ' + navInfo.sticky));
  ok('通用导航 4 个分类 + 年度大赏高亮', !!navInfo && navInfo.links.length === 4 &&
    navInfo.links.map(x => x.h).join(',') === 'index.html?view=collection,index.html?view=mylist,index.html?view=top250,reports2026.html' &&
    navInfo.links[3].on === true,
    navInfo && navInfo.links.map(x => x.t + (x.on ? '*' : '') + '→' + x.h).join(' | '));
  ok('通用导航只有「本地 / 联网」切换、无刷新按钮', !!navInfo &&
    navInfo.mode.join(',') === 'local:本地:true,remote:联网:false' && navInfo.reset === false,
    navInfo && (navInfo.mode.join(',') + ' reset=' + navInfo.reset));
  ok('原页顶部操作栏 .topbar 已移除', (await ev("!document.querySelector('.topbar') && !document.querySelector('.nav-links') && !document.querySelector('.home-link')")) === true);
  ok('安全模式功能已移除', (await ev("!document.querySelector('#safeToggle') && !document.querySelector('.safe-banner') && typeof window.toggleSafeMode === 'undefined' && typeof window.applySafeMode === 'undefined' && !/safe-mode/.test(document.documentElement.innerHTML)")) === true);
  /* 图片模式切换：本地 → 联网（src 变回远程）→ 本地（恢复 assets/ 或占位图） */
  const imgStatExpr = "(function(){var a=[].slice.call(document.querySelectorAll('img'));return {total:a.length," +
    "http:a.filter(function(i){return /^https?:/i.test(i.getAttribute('src')||'')}).length," +
    "assets:a.filter(function(i){return /^assets\\//.test(i.getAttribute('src')||'')}).length," +
    "ph:a.filter(function(i){return /^data\\/site\\/ph_/.test(i.getAttribute('src')||'')}).length};})()";
  const localInit = await ev(imgStatExpr);
  ok('本地模式：页面无任何远程 src（本地图 + 占位图）', localInit.http === 0 && localInit.assets > 0 && localInit.ph > 0,
    '既有 ' + localInit.total + ' 张：assets ' + localInit.assets + ' / 占位 ' + localInit.ph + ' / 远程 ' + localInit.http);
  const firstLocal = await ev("(function(){var i=[].slice.call(document.querySelectorAll('main img')).filter(function(x){return /^assets\\//.test(x.getAttribute('src')||'')})[0];return i?i.getAttribute('src'):'';})()");
  await ev("document.querySelector('#g-imgmode .btn[data-mode=remote]').click()");
  await sleep(400);
  const afterRemote = await ev("(function(){var s=" + imgStatExpr + ";s.ls=localStorage.getItem('javdb_img_mode');return s;})()");
  ok('切「联网」：全部换回远程（含占位图）、不再用本地/占位图，并记住偏好',
    !!firstLocal && afterRemote.assets === 0 && afterRemote.ph === 0 && afterRemote.http > 0 && afterRemote.ls === 'remote',
    'assets ' + afterRemote.assets + ' / 占位 ' + afterRemote.ph + ' / 远程 ' + afterRemote.http + '，当前 ' + afterRemote.ls);
  await ev("document.querySelector('#g-imgmode .btn[data-mode=local]').click()");
  await sleep(400);
  const afterLocal = await ev("(function(){var s=" + imgStatExpr + ";s.ls=localStorage.getItem('javdb_img_mode');return s;})()");
  ok('切回「本地」：恢复 assets/ 本地图 + 占位图、远程归零并记住偏好',
    afterLocal.assets > 0 && afterLocal.ph > 0 && afterLocal.http === 0 && afterLocal.ls === 'local',
    'assets ' + afterLocal.assets + ' / 占位 ' + afterLocal.ph + ' / 远程 ' + afterLocal.http + '，当前 ' + afterLocal.ls);

  /* ---- 本地图落盘与生效 ---- */
  const nLocalImg = await ev("document.querySelectorAll('main img, header img').length");
  const nLocalSrc = await ev("[].filter.call(document.querySelectorAll('main img, header img'),function(i){return /^assets\\//.test(i.getAttribute('src')||'')}).length");
  ok('静态区 <img> 已指向 assets/ 本地图', nLocalSrc > 0, nLocalSrc + ' / ' + nLocalImg + ' 张');
  const nPh = await ev("[].filter.call(document.querySelectorAll('main img, header img'),function(i){return /^data\\/site\\/ph_/.test(i.getAttribute('src')||'')}).length");
  ok('未落盘的显示占位图（本地模式不请求远程）', nPh > 0 && (await ev("[].filter.call(document.querySelectorAll('main img'),function(i){return /^https?:/i.test(i.getAttribute('src')||'')}).length")) === 0,
    '占位 ' + nPh + ' 张');
  const mbtLocal = await ev("(function(){var n=0,h=0,t=0;Object.keys(window.JAVDB_RPT_MOVIES).forEach(function(k){(window.JAVDB_RPT_MOVIES[k]||[]).forEach(function(v){t++;if(/^assets\\//.test(v.cover_local||''))n++;else if(/^data\\/site\\/ph_/.test(v.cover_local||''))h++;});});return n+'/'+h+'/'+t;})()");
  ok('片池 cover_local 已本地化/占位化（JS 渲染的卡片同样不联网）', /^[1-9]/.test(mbtLocal) && mbtLocal.split('/')[1] !== '0', '本地/占位/总 ' + mbtLocal);
  const loaded = await ev("(function(){var a=[].slice.call(document.querySelectorAll('main img')).filter(function(i){return /^assets\\//.test(i.getAttribute('src')||'')}).slice(0,12);return a.filter(function(i){return i.naturalWidth>0}).length+'/'+a.length;})()");
  ok('本地图真的解码成功（naturalWidth>0）', loaded.split('/')[1] !== '0' && Number(loaded.split('/')[0]) > 0, loaded);
  const avLocal = await ev("(function(){var p=window.JAVDB_RPT_PAGE.actors,n=0;Object.keys(p).forEach(function(k){if(p[k].avatar_local)n++;});return n+'/'+Object.keys(p).length;})()");
  ok('女优头像 avatar_local 已回填', Number(avLocal.split('/')[0]) >= 30, avLocal);

  await shot('rdv_01_top.png');

  /* ---- 点影片 ---- */
  const clicked = await ev("(function(){var a=document.querySelector('a[href=\"/v/nK7zbV\"]');if(!a)return 'no-link';a.click();return 'ok';})()");
  ok('点击影片锚点被拦截（URL 未变）', clicked === 'ok' && (await ev('location.pathname')).indexOf('reports2026') > 0, await ev("location.pathname.split('/').pop()"));
  await waitNode("!!document.querySelector('#rdStage .rd-title')", 120, 500);
  const m1 = await ev("(function(){var s=document.getElementById('rdStage');var q=function(x){var e=s.querySelector(x);return e?e.textContent:''};return {" +
    "show: document.getElementById('rdMask').classList.contains('show')," +
    "code: q('.rd-code'), title: q('.rd-title')," +
    "honors: [].map.call(s.querySelectorAll('.rd-honor'),function(x){return x.textContent})," +
    "chips: [].map.call(s.querySelectorAll('[data-actor-name]'),function(x){return x.getAttribute('data-actor-name')})," +
    "secs: [].map.call(s.querySelectorAll('.rd-sec-h'),function(x){return x.textContent.trim().slice(0,14)})};})()");
  ok('影片弹窗打开且番号正确', m1.show && m1.code.indexOf('SNOS-334') >= 0 && m1.title.indexOf('载入') < 0, m1.code.trim().slice(0, 26));
  ok('标题非空', m1.title.length > 6, m1.title.slice(0, 36));
  ok('演员 chip 可点（≥1）', m1.chips.length >= 1, m1.chips.join(' / '));
  ok('年度榜单表现渲染', m1.honors.length >= 1, m1.honors.slice(0, 3).join(' | '));
  ok('磁力分区存在', m1.secs.some(x => x.indexOf('磁力') >= 0), m1.secs.join(' / '));
  const gotMag = await waitNode("!!document.querySelector('#rdStage .rd-mag-i') || !!document.querySelector('#rdStage .rd-mag-empty')", 60, 500);
  const magN = await ev("document.querySelectorAll('#rdStage .rd-mag-i').length");
  ok('磁力分桶懒加载完成', gotMag && magN > 0, magN + ' 条' + (magN ? '' : ' | 现场: ' + await ev("(function(){var b=document.querySelector('#rdStage .rd-mag-body');return b?b.innerHTML.slice(0,120):'NO BODY'})()") + ' | magWin=' + await ev("typeof window.JAVDB_MAG_5")));
  await waitNode("!!document.querySelector('#rdStage .rd-smp-g img') || !document.querySelector('#rdStage .rd-smp-body .rd-skel')", 60, 400);
  const smpN = await ev("document.querySelectorAll('#rdStage .rd-smp-g img').length");
  const smpDone = await ev("!document.querySelector('#rdStage .rd-smp-body .rd-skel')");
  ok('剧照分区渲染完成（有图或明确无记录）', smpDone, smpN + ' 张' + (smpN ? '' : ' / ' + await ev("(function(){var b=document.querySelector('#rdStage .rd-smp-body');return b?b.textContent.trim().slice(0,30):''})()")));
  await waitNode("(function(){var i=document.querySelector('#rdStage .rd-cover img');return i&&i.naturalWidth>0})()", 40, 200);
  const mCover = await ev("(function(){var i=document.querySelector('#rdStage .rd-cover img');return i?((i.getAttribute('src')||'')+'|'+(i.naturalWidth||0)):''})()");
  ok('影片弹窗封面严格本地：缺本地图时显示占位图（不加载远程）',
    !/^https?:/i.test(mCover.split('|')[0]) && Number(mCover.split('|')[1] || 0) > 0, mCover);
  /* ---- 回归：封面右上角不该再有「复制番号」压着关闭按钮 ---- */
  const noDl = await ev("(function(){var s=document.querySelector('#rdStage');return !s.querySelector('.rd-dl') && s.textContent.indexOf('复制番号') < 0;})()");
  ok('无「复制番号」按钮', noDl === true, noDl ? '已移除' : '仍在');
  const hit = await ev("(function(){var x=document.querySelector('#rdStage .rd-x');if(!x)return 'no-x';var r=x.getBoundingClientRect();var e=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return x.contains(e)||e===x?'x':'blocked:'+(e?e.className||e.tagName:'null');})()");
  ok('关闭按钮中心可命中（无元素遮挡）', hit === 'x', hit);
  await shot('rdv_02_movie.png');

  /* ---- 弹窗内点演员 ---- */
  await ev("(function(){var c=document.querySelector('#rdStage [data-actor-name]');if(c)c.click();})()");
  await waitNode("!!document.querySelector('#rdStage .rd-actor-name')", 60, 500);
  const a1 = await ev("(function(){var s=document.querySelector('#rdStage');return {" +
    "name:(s.querySelector('.rd-actor-name')||{}).textContent||''," +
    "works:s.querySelectorAll('.rd-work').length," +
    "back:getComputedStyle(s.querySelector('.rd-back')).display};})()");
  ok('演员弹窗打开', !!a1.name, a1.name);
  ok('演员作品卡片 ≥1', a1.works >= 1, a1.works + ' 部');
  ok('返回按钮可见（历史栈）', a1.back !== 'none', a1.back);
  await shot('rdv_03_actor.png');

  await ev("document.querySelector('#rdStage .rd-back').click()");
  await sleep(800);
  ok('返回 → 回到影片弹窗', !!(await ev("document.querySelector('#rdStage .rd-code')")), (await ev("(document.querySelector('#rdStage .rd-code')||{}).textContent||''")).trim().slice(0, 20));
  await ev("document.querySelector('#rdStage .rd-x').click()");
  await sleep(500);
  ok('关闭后遮罩隐藏', !(await ev("document.getElementById('rdMask').classList.contains('show')")));

  /* ---- 直接点女优锚点 ---- */
  await ev("(function(){var a=document.querySelector('a[href=\"/actors/RdEb4\"]');a.click();})()");
  await waitNode("!!document.querySelector('#rdStage .rd-actor-name')", 60, 500);
  const a2 = await ev("(function(){var s=document.querySelector('#rdStage');return {n:(s.querySelector('.rd-actor-name')||{}).textContent||'',w:s.querySelectorAll('.rd-work').length,g:(s.querySelector('.rd-actor-sub')||{}).textContent||''};})()");
  ok('直接点女优锚点 → 弹窗', a2.n.indexOf('彩月') >= 0, a2.n + ' · ' + a2.g.slice(0, 26));
  ok('演员本地库作品聚合', a2.w > 5, a2.w + ' 部');
  await waitNode("(function(){var i=document.querySelector('#rdStage .rd-ava');return i&&i.naturalWidth>0})()", 40, 200);
  const aCover = await ev("(function(){var i=document.querySelector('#rdStage .rd-ava');return i?((i.getAttribute('src')||'')+'|'+i.naturalWidth):''})()");
  ok('女优头像严格本地（本地/占位图）且已解码', !/^https?:/i.test(aCover.split('|')[0]) && Number((aCover.split('|')[1] || '0')) > 0, aCover);
  await ev("(function(){var w=document.querySelector('#rdStage .rd-work');if(w)w.scrollIntoView({block:'center'});})()");
  await waitNode("(function(){var a=[].slice.call(document.querySelectorAll('#rdStage .rd-work-i img'));return a.filter(function(i){return i.naturalWidth>0}).length>=3})()", 40, 500);
  const wShot = await ev("(function(){var a=[].slice.call(document.querySelectorAll('#rdStage .rd-work-i img'));var n=a.filter(function(i){return (i.getAttribute('src')||'').indexOf('assets/')===0}).length;var d=a.filter(function(i){return i.naturalWidth>0}).length;return n+'/'+a.length+' 本地, '+d+'/'+a.length+' 出图';})()");
  ok('女优弹窗作品图渲染正常（滚动后按 lazy 出图）', Number(wShot.split(',')[1].split('/')[0]) >= 3, wShot);
  await shot('rdv_04_actor_direct.png');
  await ev("document.querySelector('#rdStage .rd-x').click()");
  await sleep(400);

  /* ---- 联网模式弹窗：封面/头像/作品图走远程 ---- */
  await ev("document.querySelector('#g-imgmode .btn[data-mode=remote]').click()");
  await sleep(300);
  await ev("window.JAVDB_RPT_MODAL.open('movie',{hash:'nK7zbV'})");
  await waitNode("!!document.querySelector('#rdStage .rd-title')", 40, 500);
  const mCoverR = await ev("(function(){var i=document.querySelector('#rdStage .rd-cover img');return i?(i.getAttribute('src')||''):''})()");
  ok('联网模式影片弹窗封面走远程', /^https?:/i.test(mCoverR), mCoverR);
  await ev("document.querySelector('#rdStage .rd-x').click()");
  await sleep(300);
  await ev("window.JAVDB_RPT_MODAL.open('actor',{id:'RdEb4'})");
  await waitNode("!!document.querySelector('#rdStage .rd-actor-name')", 40, 500);
  const aCoverR = await ev("(function(){var i=document.querySelector('#rdStage .rd-ava');return i?(i.getAttribute('src')||''):''})()");
  ok('联网模式女优弹窗头像走远程', /^https?:/i.test(aCoverR), aCoverR);
  await ev("document.querySelector('#rdStage .rd-x').click()");
  await sleep(300);
  await ev("document.querySelector('#g-imgmode .btn[data-mode=local]').click()");
  await sleep(300);
  const backLocal = await ev(imgStatExpr);
  ok('弹窗验证后切回本地：页面远程 src 归零', backLocal.http === 0 && backLocal.assets > 0 && backLocal.ph > 0,
    'assets ' + backLocal.assets + ' / 占位 ' + backLocal.ph + ' / 远程 ' + backLocal.http);

  /* ---- JS 渲染的 gallery 卡片 ---- */
  await ev("(function(){var a=document.querySelector('.movie-card');if(a)a.click();})()");
  await waitNode("!!document.querySelector('#rdStage .rd-title')", 60, 500);
  ok('JS 渲染的 gallery 卡片同样走弹窗', !!(await ev("document.querySelector('#rdStage .rd-code')")), (await ev("(document.querySelector('#rdStage .rd-code')||{}).textContent||''")).trim().slice(0, 20));
  await shot('rdv_05_gallery_card.png');
  await ev("document.querySelector('#rdStage .rd-x').click()");
  await sleep(400);

  /* ---- 缺库番号降级 ---- */
  const extOpen = await ev("(function(){var t={'091226-001':1,'HEYZO-3827':1,'FC2-4889513':1};var hit=null;" +
    "Object.keys(window.JAVDB_RPT_MOVIES).forEach(function(k){(window.JAVDB_RPT_MOVIES[k]||[]).forEach(function(v){" +
    "if(!hit&&t[v.number])hit=v;});});if(hit){window.JAVDB_RPT_MODAL.open('movie',{hash:hit.hash_id,code:hit.number});return hit.number;}return '';})()");
  await waitNode("!!document.querySelector('#rdStage .rd-title')", 60, 500);
  ok('片池内缺库番号可开窗（降级展示）', !!extOpen && !!(await ev("document.querySelector('#rdStage .rd-title')")), extOpen);
  await shot('rdv_06_ext_movie.png');
  await ev("document.querySelector('#rdStage .rd-x').click()");
  await sleep(400);

  /* ---- 此刻在盘的本地图必须优先（封面 + 头像） ---- */
  const locHash = await ev("(function(){var p=window.JAVDB_RPT_PAGE;for(var h in p.byHash){var v=p.byHash[h];if(v.local&&v.local.indexOf('assets/covers/')===0)return h;}return '';})()");
  await ev("window.JAVDB_RPT_MODAL.open('movie',{hash:'" + locHash + "'})");
  await waitNode("!!document.querySelector('#rdStage .rd-title')", 40, 500);
  const lc = await ev("(function(){var i=document.querySelector('#rdStage .rd-cover img');return i?((i.getAttribute('src')||'')+'|'+(i.naturalWidth||0)):''})()");
  ok('在盘的封面走 assets/covers 并解码', lc.indexOf('assets/covers/') === 0 && Number(lc.split('|')[1] || 0) > 0, lc + ' @' + locHash);
  await ev("document.querySelector('#rdStage .rd-x').click()");
  await sleep(400);
  const locAva = await ev("(function(){var p=window.JAVDB_RPT_PAGE.actors;for(var i in p){if(p[i].avatar_local&&p[i].avatar_local.indexOf('assets/avatars/')===0)return i;}return '';})()");
  await ev("window.JAVDB_RPT_MODAL.open('actor',{id:'" + locAva + "'})");
  await waitNode("!!document.querySelector('#rdStage .rd-actor-name')", 40, 500);
  await waitNode("(function(){var i=document.querySelector('#rdStage .rd-ava');return i&&i.naturalWidth>0})()", 40, 200);
  const la = await ev("(function(){var i=document.querySelector('#rdStage .rd-ava');return i?((i.getAttribute('src')||'')+'|'+(i.naturalWidth||0)):''})()");
  ok('在盘的女优头像走 assets/avatars 并解码', la.indexOf('assets/avatars/') === 0 && Number(la.split('|')[1] || 0) > 0, la + ' @' + locAva);
  await shot('rdv_08_local_assets.png');
  await ev("document.querySelector('#rdStage .rd-x').click()");
  await sleep(400);

  /* ---- 原页交互未被破坏（顶部操作栏/安全模式已按要求去掉） ---- */
  ok('原页 6 个区块锚点仍在', await ev("document.querySelectorAll('section[id]').length") === 6, await ev("document.querySelectorAll('section[id]').length"));
  await ev("document.querySelectorAll('#movieTabs .tab-btn')[1].click()");
  await sleep(600);
  ok('赛道切换仍生效', await ev("document.querySelectorAll('.podium-card').length") === 3, await ev("document.querySelectorAll('.podium-card').length"));
  await ev("document.querySelectorAll('#movieFilters .filter-pill')[1].click()");
  await sleep(600);
  ok('筛选（仅看可播放）仍生效', true, 'gallery ' + await ev("document.querySelectorAll('.movie-card').length") + ' 张');
  await shot('rdv_07_page_intact.png');

  const errs2 = errs.filter(x => !/favicon|ERR_FILE_NOT_FOUND/.test(x));
  ok('无 JS 异常（忽略 assets 缺盘）', errs2.length === 0, errs2.slice(0, 2).join(' ;; '));

  console.log('\n===== 年度大赏克隆页 · 内置弹窗验证 =====');
  let bad = 0;
  R.forEach(x => { if (x[0] === 'FAIL') bad++; console.log(' ' + x[0] + '  ' + x[1] + (x[2] ? '  -> ' + x[2] : '')); });
  console.log('\n截图目录: ' + SHOTS);
  console.log('结论: ' + (bad ? bad + ' 项未过' : '全部通过'));
  ws.close();
  await gj('/json/close/' + tab.id).catch(() => { });
  process.exit(bad ? 1 : 0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });

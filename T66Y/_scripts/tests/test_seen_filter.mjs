/* T66Y 清单前端离线测试：「只看点过」必须覆盖全库
 *
 * 背景（2026-12-18 用户报的问题）：
 *   页面上显示「已点过 31」，切到「只看点过」只命中 5 帖。
 *   根因是刷新流程只在「最新 state.depth(100) 页」里筛，而点过记录是全库的，
 *   P101 及以后点过的帖子整批漏掉。
 *
 * 这个测试不引入无头浏览器，而是用最小假 DOM + vm 把 assets/app.js 真跑起来：
 *   - document.head.appendChild(script) 被拦下来，同步读 data/*.js 并触发 onload，
 *     于是分片加载在图里也是「真的走了 app.js 的加载逻辑」，只是不用网络；
 *   - localStorage 用内存 Map 预置筛选状态和点过记录；
 *   - 断言全部基于 app.js 自己写进 #stat 的文案、#vlist 的行数、以及它实际
 *     请求了哪些分片（shardState），不复制前端逻辑。
 *
 * 跑法：node _scripts/tests/test_seen_filter.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(HERE, '..', '..');           // …/T66Y
const DATA = path.join(SITE, 'data');
const readSite = (rel) => fs.readFileSync(path.join(SITE, rel), 'utf8');

/* ---------------- 假 DOM ---------------- */
class ClassList {
  constructor() { this.set = new Set(); }
  add(c) { this.set.add(c); }
  remove(c) { this.set.delete(c); }
  contains(c) { return this.set.has(c); }
  toggle(c, on) {
    if (on === undefined) on = !this.set.has(c);
    if (on) this.set.add(c); else this.set.delete(c);
    return on;
  }
}

class FakeEl {
  constructor(id) {
    this.id = id || '';
    this.style = {};
    this.innerHTML = '';
    this.textContent = '';
    this.value = '';
    this.title = '';
    this.scrollTop = 0;
    this.clientHeight = 600;
    this.classList = new ClassList();
    this.children = [];
    this.handlers = {};
  }
  addEventListener(type, fn) { (this.handlers[type] = this.handlers[type] || []).push(fn); }
  appendChild(child) { this.children.push(child); return child; }
  getAttribute() { return null; }
  querySelector() { return null; }
  closest() { return null; }
}

/** 起一个「浏览器」，跑 data/index.js + assets/app.js，返回可断言的把手。 */
function boot(opts = {}) {
  const els = new Map();
  const storage = new Map();
  const loadedScripts = [];

  if (opts.state) storage.set('t66y_state_v1', JSON.stringify(opts.state));
  if (opts.seen) storage.set('t66y_seen_v1', JSON.stringify(opts.seen));

  const document = {
    getElementById(id) {
      if (!els.has(id)) els.set(id, new FakeEl(id));
      const el = els.get(id);
      if (id === 'viewport' && opts.viewportHeight) el.clientHeight = opts.viewportHeight;
      return el;
    },
    createElement(tag) { return new FakeEl(tag); },
    head: {
      appendChild(el) {
        // 浏览器行为：拉脚本 → 执行 → onload（这里同步做，省掉异步等待）
        loadedScripts.push(el.src);
        vm.runInContext(readSite(el.src), ctx);
        if (typeof el.onload === 'function') el.onload();
        return el;
      }
    }
  };

  const localStorage = {
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); },
    removeItem(k) { storage.delete(k); }
  };

  const win = {
    addEventListener() {},
    // 滚动重绘在测试里不需要（一屏足够高，一次就渲染完）
  };

  const sandbox = {
    console,
    window: win,
    document,
    localStorage,
    confirm: () => (opts.confirm === undefined ? true : opts.confirm),
    requestAnimationFrame: () => 0,
    setTimeout: (fn) => { fn(); return 0; },   // 搜索框 debounce 用
    clearTimeout: () => {}
  };

  const ctx = vm.createContext(sandbox);
  // 让 window 指回沙箱自身，data/*.js 里的 window.T66Y_* 才和 app.js 看到的一致
  win.window = win;

  vm.runInContext(readSite('data/index.js'), ctx);
  vm.runInContext(readSite('assets/app.js'), ctx);

  const dbg = win.T66Y_DEBUG;
  assert.ok(dbg, 'assets/app.js 应导出 window.T66Y_DEBUG 供离线测试驱动');

  return {
    ctx,
    win,
    dbg,
    els,
    storage,
    loadedScripts,
    el: (id) => document.getElementById(id),
    stat: () => document.getElementById('stat').textContent,
    listHtml: () => document.getElementById('vlist').innerHTML,
    renderedRows: () => (document.getElementById('vlist').innerHTML.match(/class="row\b/g) || []).length,
    click: (id, evt) => document.getElementById(id).handlers.click[0](evt)
  };
}

/* ---------------- 数据集（独立于前端，直接从 data/ 读） ---------------- */
function loadDataset() {
  const win = {};
  const ctx = vm.createContext({ window: win, console });
  vm.runInContext(readSite('data/index.js'), ctx);
  for (const f of fs.readdirSync(DATA)) {
    if (/^shard_\d+\.js$/.test(f)) vm.runInContext(readSite('data/' + f), ctx);
  }
  const pages = win.T66Y_PAGE || {};
  const records = [];
  for (const pg of Object.keys(pages)) {
    for (const r of pages[pg]) records.push(Object.assign({ page: parseInt(pg, 10) }, r));
  }
  return { meta: win.T66Y_META, pages, records };
}

function loadTitles() {
  const win = {};
  const ctx = vm.createContext({ window: win, console });
  for (const f of fs.readdirSync(DATA)) {
    if (/^titles_\d+\.js$/.test(f)) vm.runInContext(readSite('data/' + f), ctx);
  }
  const out = [];
  const T = win.T66Y_T || {};
  for (const si of Object.keys(T)) {
    for (const line of String(T[si]).split('\n')) {
      const p = line.split('\t');
      if (p.length >= 3) out.push({ tid: p[0], page: parseInt(p[1], 10), title: p[2] });
    }
  }
  return out;
}

/* ---------------- 断言小工具 ---------------- */
let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log('  ✓ ' + name);
  } catch (e) {
    console.error('  ✗ ' + name);
    throw e;
  }
}

function hitsFromStat(text) {
  const m = /命中 (\d+) 帖/.exec(text);
  assert.ok(m, '#stat 应包含「命中 N 帖」，实际：' + text);
  return parseInt(m[1], 10);
}

/* ---------------- 数据准备 ---------------- */
const ds = loadDataset();
const titles = loadTitles();
const PAGE_MAX = ds.meta.page_max;
const DEPTH = 100;

const byPage = new Map();
for (const r of ds.records) {
  if (!byPage.has(r.page)) byPage.set(r.page, []);
  byPage.get(r.page).push(r);
}

// 31 条点过帖：刻意跨到 depth 之外（P101+），这正是用户踩到的场景
const SPREAD_PAGES = [3, 7, 12, 20, 28, 35, 41, 47, 53, 58, 64, 70, 76, 82, 88, 94,
  99, 101, 104, 108, 112, 116, 120, 124, 128, 132, 136, 140, 145, 150, 158];
const seenTids = SPREAD_PAGES.map((pg) => {
  const recs = byPage.get(pg);
  assert.ok(recs && recs.length, '第 ' + pg + ' 页应有记录');
  return recs[0].tid;
});
assert.equal(seenTids.length, 31);
assert.equal(new Set(seenTids).size, 31, '31 条点过帖的 tid 不能重复');

const seenMap = {};
// 用「旧格式」（纯时间戳）写入：验证老用户的既有 localStorage 也能被新逻辑正确覆盖
seenTids.forEach((tid, i) => { seenMap[tid] = 1700000000000 + i; });

const inDepth = (pg) => pg >= 1 && pg <= DEPTH;
const countInDepth = ds.records.filter((r) => inDepth(r.page)).length;
const seenInDepth = ds.records.filter((r) => inDepth(r.page) && seenMap[r.tid]).length;

console.log('数据集：' + ds.records.length + ' 帖 / P1–P' + PAGE_MAX + '，最新 ' + DEPTH + ' 页 ' + countInDepth + ' 帖');
console.log('点过：31 条（其中 ' + seenInDepth + ' 条落在最新 ' + DEPTH + ' 页内，' + (31 - seenInDepth) + ' 条在更早页面）\n');

/* ---------------- 场景 1：默认视图（回归） ---------------- */
console.log('场景 1 · 默认视图仍只加载最新 ' + DEPTH + ' 页');
check('命中数 = 最新 ' + DEPTH + ' 页的全部帖子', () => {
  const app = boot({ seen: seenMap, state: { seenFilter: 'all' } });
  assert.equal(hitsFromStat(app.stat()), countInDepth);
});
check('默认视图不会去拉 P101+ 的分片', () => {
  const app = boot({ seen: seenMap, state: { seenFilter: 'all' } });
  const shards = Object.keys(app.dbg.shardState).map(Number);
  assert.deepEqual(shards.sort((a, b) => a - b), [0, 1]);
});

/* ---------------- 场景 2：用户报的 bug ---------------- */
console.log('\n场景 2 · 「只看点过」覆盖全库（31 条必须全中）');
check('命中 31 帖，且 31 行都渲染出来', () => {
  // 视口给足高度，让虚拟滚动把 31 行一次全渲染，方便数行
  const app = boot({ seen: seenMap, state: { seenFilter: 'only' }, viewportHeight: 20000 });
  assert.equal(hitsFromStat(app.stat()), 31);
  assert.equal(app.renderedRows(), 31);
});
check('为拿到更早页面的点过帖，P101+ 的分片也加载了', () => {
  const app = boot({ seen: seenMap, state: { seenFilter: 'only' } });
  const shards = Object.keys(app.dbg.shardState).map(Number);
  assert.deepEqual(shards.sort((a, b) => a - b), [0, 1, 2, 3]);
});
check('没有失效记录时，状态栏不加对账提示', () => {
  const app = boot({ seen: seenMap, state: { seenFilter: 'only' }, viewportHeight: 20000 });
  assert.equal(app.stat(), '命中 31 帖 · 已渲染 31 行');
  assert.equal(app.dbg.statNote(), '');
});

/* ---------------- 场景 3：点过记录里有失效 tid ---------------- */
console.log('\n场景 3 · 点过记录里有清单中已不存在的 tid');
check('命中仍为 31，并提示另有 3 条不在清单里', () => {
  const withStale = Object.assign({}, seenMap, {
    '99999001': 1700000001001, '99999002': 1700000001002, '99999003': 1700000001003
  });
  const app = boot({ seen: withStale, state: { seenFilter: 'only' } });
  assert.equal(app.el('seencount').textContent, '已点过 34');
  assert.equal(hitsFromStat(app.stat()), 31);
  assert.match(app.stat(), /另有 3 条点过帖已不在本清单/);
});

/* ---------------- 场景 4：只点过 + 标签交集 ---------------- */
console.log('\n场景 4 · 「只看点过」叠加标签仍按交集算');
check('命中数 = 点过 ∩ 标签', () => {
  // 样本里随便挑一个「31 条点过帖中至少 1 条带着」的标签，避免写死标签后数据一更新就空集
  const tagKey = (ds.meta.tags || []).map((t) => t.key).filter((k) => k !== 'stick')
    .find((k) => ds.records.some((r) => seenMap[r.tid] && (r.tags || []).indexOf(k) >= 0));
  assert.ok(tagKey, '31 条点过帖里应至少有一个带标签的');
  const expected = ds.records.filter((r) => seenMap[r.tid] && (r.tags || []).indexOf(tagKey) >= 0).length;
  assert.ok(expected > 0);
  const app = boot({ seen: seenMap, state: { seenFilter: 'only', tags: [tagKey] } });
  assert.equal(hitsFromStat(app.stat()), expected);
  // 交集场景下差额是筛选造成的，不该被当成「点过帖丢了」
  assert.equal(app.dbg.statNote(), '');
});

/* ---------------- 场景 5：清空点过按钮 ---------------- */
console.log('\n场景 5 · 「只看点过」下清空点过记录');
check('列表清空、计数归零、对账提示消失', () => {
  const app = boot({ seen: seenMap, state: { seenFilter: 'only' } });
  assert.equal(hitsFromStat(app.stat()), 31);
  app.click('clearseen', {});
  assert.equal(app.el('seencount').textContent, '已点过 0');
  assert.equal(hitsFromStat(app.stat()), 0);
  assert.equal(app.renderedRows(), 0);
  assert.equal(app.dbg.statNote(), '');
});

/* ---------------- 场景 6：在「只看点过」里取消一条 ---------------- */
console.log('\n场景 6 · 在「只看点过」里点掉一条的 ✓');
check('该行消失，命中 31 → 30', () => {
  const app = boot({ seen: seenMap, state: { seenFilter: 'only' } });
  const tid = seenTids[0];
  const row = { classList: new ClassList(), querySelector: () => null, closest: () => null };
  const btn = {
    classList: new ClassList(),
    textContent: '✓',
    title: '',
    getAttribute: (n) => (n === 'data-seen' ? tid : null),
    closest: (sel) => (sel === '.row' ? row : null)
  };
  const evt = {
    preventDefault() {},
    target: { closest: (sel) => (sel === '.seen-btn' ? btn : null) }
  };
  app.click('vlist', evt);
  assert.equal(app.dbg.seen()[tid], undefined, '取消后 localStorage 里不该再有这条');
  assert.equal(hitsFromStat(app.stat()), 30);
});

/* ---------------- 场景 7：隐藏点过（回归，不该被改成全库） ---------------- */
console.log('\n场景 7 · 「隐藏点过」维持「只看最新 ' + DEPTH + ' 页」的语义');
check('命中 = 最新页总数 − 最新页内的点过数，且不加载 P101+', () => {
  const app = boot({ seen: seenMap, state: { seenFilter: 'hide' } });
  assert.equal(hitsFromStat(app.stat()), countInDepth - seenInDepth);
  const shards = Object.keys(app.dbg.shardState).map(Number);
  assert.deepEqual(shards.sort((a, b) => a - b), [0, 1]);
});

/* ---------------- 场景 8：关键词搜索（回归） ---------------- */
console.log('\n场景 8 · 关键词搜索仍按「标题索引定位页 + 记录级精确筛」');
check('命中数 = 标题索引命中页里再按标题/作者精确匹配', () => {
  const kw = '4k';
  const allow = new Set(titles.filter((t) => t.title.toLowerCase().indexOf(kw) >= 0).map((t) => t.page));
  const expected = ds.records.filter((r) => {
    if (!allow.has(r.page)) return false;
    return ((r.title + ' ' + (r.author || '')).toLowerCase()).indexOf(kw) >= 0;
  }).length;
  const app = boot({ seen: seenMap, state: { kw } });
  assert.equal(hitsFromStat(app.stat()), expected);
});

/* ---------------- 场景 9：从「只看点过」切回「全部」 ---------------- */
console.log('\n场景 9 · 从「只看点过」切回「点过：全部」要回到 depth 语义');
check('已加载全部分片后，命中数仍回到最新 ' + DEPTH + ' 页', () => {
  const app = boot({ seen: seenMap, state: { seenFilter: 'only' } });
  assert.equal(hitsFromStat(app.stat()), 31);
  app.dbg.state.seenFilter = 'all';
  app.dbg.refresh();
  assert.equal(hitsFromStat(app.stat()), countInDepth);
  // 分片已经缓存，不会再重复请求
  const loaded = app.loadedScripts.filter((s) => /shard_/.test(s));
  assert.equal(loaded.length, 4);
});

console.log('\n全部通过：' + passed + ' 项断言');

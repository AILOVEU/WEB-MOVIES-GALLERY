# -*- coding: utf-8 -*-
"""年度大赏「原页 1:1 克隆 + 内置弹窗」构建器。

输入：年报原页 HTML（javdb586.com/reports/<年>）
      --src 指定文件；缺省自动找最新的 _pipeline/<日期>/reports_<年>.html 或 _logs/*_reports<年>*.html
输出：
  1) data/site/reports<年>_page.js   window.JAVDB_RPT_PAGE = {year, origin, version, tabLabels, byHash, actors}
  2) reports<年>.html                原页逐字克隆 + 末尾内联弹窗层（模板见 _script/build/templates/）

改造点（除此之外与原页一致）：
  - 删掉 Cloudflare beacon 内联脚本（本地 file:// 下只会报错）
  - href="/" → index.html（返回主站 / 品牌标 / 回顶）；favicon 改绝对地址
  - /makers/ /video_codes/ /series/ /lists/ → 原站绝对地址（不在弹窗范围，保持跳站外）
  - /v/ 与 /actors/ 的 href 原样保留，由注入层在捕获阶段拦截 → 站内弹窗
  - 原页 `const MOVIES_BY_TYPE` 之后补一行 window 别名，供弹窗层复用（不复制数据）
  - 本地库数据（movies/ltx/actors/want/watched）改成**首次开弹窗时才注入**，保证首屏与原页一致

用法：
  python _script/build/reports_page.py --year=2026
  python _script/build/reports_page.py --year=2026 --src=_pipeline/2026-12-28/reports_2026.html
  python _script/build/reports_page.py --year=2026 --check      # 只报解析与命中率，不写盘
"""
# __JDB_BOOT__ 统一 ROOT/sys.path 引导：脚本可从 _script 任意子目录运行、跨目录彼此 import
import os as _os, sys as _sys
ROOT = _os.path.dirname(_os.path.abspath(__file__))
while not _os.path.isdir(_os.path.join(ROOT, "data")) and ROOT != _os.path.dirname(ROOT):
    ROOT = _os.path.dirname(ROOT)
SR = _os.path.join(ROOT, "_script")
for _d in [SR] + [_os.path.join(SR, _x) for _x in _os.listdir(SR)
               if _os.path.isdir(_os.path.join(SR, _x)) and _x not in ("legacy", "__pycache__") and not _x.startswith(".")]:
    if _d not in _sys.path:
        _sys.path.insert(0, _d)
# __JDB_BOOT_END__
import argparse
import glob
import html as H
import io
import json
import os
import re
import time

import win_utf8        # noqa: F401
import atomic_io
import covers_manifest as CM   # 封面分桶规则与 local 字段口径必须和全站一致

SITE = os.path.join(ROOT, "data", "site")
TPL = os.path.join(SR, "build", "templates")
ORIGIN = "https://javdb586.com"

# 严格本地/联网模式的占位图（本地没有对应文件时显示，绝不联网加载远程封面/头像）
PH_COVER = "data/site/ph_cover.svg"
PH_AVATAR = "data/site/ph_avatar.svg"

CODE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9 ._-]{2,}$")
ANCHOR_RE = re.compile(r"<a\b([^>]*)>([\s\S]*?)</a>")
HREF_RE = re.compile(r'href="([^"]*)"')
CLASS_RE = re.compile(r'class="([^"]*)"')
SRC_RE = re.compile(r"<img[^>]*src=\"([^\"]+)\"")
HASH_IN_SRC = re.compile(r"/(?:covers|thumbs|avatars)/[a-z0-9]+/([A-Za-z0-9]+)\.(?:jpg|png|webp)")
NUM_CLS = r"(?:mini-rank-title|month-num|classic-num|crown-name)"
SUB_CLS = r"(?:mini-rank-sub|month-actor|classic-actor|crown-meta)"

# 弹窗范围之外的站内链接：改成原站绝对地址，行为=原页（新窗口跳站外）
EXTERNAL_KINDS = ("makers", "video_codes", "series", "lists")


def log(*a):
    print("[reports_page]", *a, flush=True)


# ---------------------------------------------------------------- 源页定位
def find_src(year):
    pats = [os.path.join(ROOT, "_pipeline", "*", "reports_%s.html" % year),
            os.path.join(ROOT, "_logs", "*reports%s*" % year + ".html"),
            os.path.join(ROOT, "_logs", "*reports_%s*" % year + ".html")]
    cands = []
    for p in pats:
        cands += [f for f in glob.glob(p) if os.path.isfile(f) and os.path.getsize(f) > 50000]
    if not cands:
        return None
    return max(cands, key=os.path.getmtime)


# ---------------------------------------------------------------- 区块上下文
def section_marks(body):
    """返回 [(pos, 标题)]：section/h2/h3 都算，取锚点之前最近的一个作为「上榜位置」。"""
    marks = []
    for m in re.finditer(r'<section id="([a-z]+)"', body):
        marks.append((m.start(), "#" + m.group(1)))
    for m in re.finditer(r"<h[23]>([^<]{2,60})</h[23]>", body):
        marks.append((m.start(), m.group(1).strip()))
    marks.sort()
    return marks


def nearest_ctx(marks, pos):
    title = ""
    for p, t in marks:
        if p >= pos:
            break
        if not t.startswith("#"):
            title = t            # h3 优先，section id 只做兜底
        elif not title:
            title = ""
    return title


# ---------------------------------------------------------------- 影片抽取
def pick_code(inner):
    for m in re.finditer(r'alt="([^"]*)"', inner):
        c = H.unescape(m.group(1)).strip()
        if CODE_RE.match(c):
            return c
    m = re.search(NUM_CLS + r'">([^<]+)', inner)
    if m:
        return H.unescape(m.group(1)).strip()
    m = re.search(r"<strong>([^<]{3,40})</strong>", inner)
    if m:
        c = H.unescape(m.group(1)).strip()
        if CODE_RE.match(c):
            return c
    return ""


def movie_from_anchor(attrs, inner, ctx):
    href = HREF_RE.search(attrs).group(1)
    h = href.split("/v/")[-1].strip("/")
    if not h:
        return None
    code = pick_code(inner)
    rec = {"code": code, "ctx": ctx, "kind": (CLASS_RE.search(attrs) or [None, ""])[1]}
    sm = re.search(r"★\s*([\d.]+)", inner)
    if sm:
        rec["score"] = float(sm.group(1))
    im = SRC_RE.search(inner)
    if im:
        u = H.unescape(im.group(1))
        rec["cover"] = u
        rec["thumb"] = u
        if "/covers/" in u:
            rec["cover"] = u
            tm = re.search(r"/thumbs/[^\"']+", u)
            rec["thumb"] = tm.group(0) if tm else u
    fb = re.search(r'data-fallback="([^"]+)"', inner)
    if fb:
        rec["alt"] = H.unescape(fb.group(1))
    sub = re.search(SUB_CLS + r'">([^<]*)', inner)
    if sub:
        txt = H.unescape(sub.group(1)).strip()
        if txt and "代表作" not in txt:
            rec["actors"] = [x.strip() for x in re.split(r"\s*/\s*", txt) if x.strip()]
    tm = re.search(r"(?:release|month-label|classic-year)\">([^<]+)", inner)
    if tm:
        d = H.unescape(tm.group(1)).strip()
        if re.match(r"^\d{4}-\d{2}", d):
            rec["date"] = d
        else:
            rec["tag"] = d          # 「03 月」「2023 年」这类是榜单标记，不是发行日
    tt = re.search(r"<span>([^<]{20,})</span>", inner)
    if tt and rec["kind"] == "review-video-link":
        rec["title"] = H.unescape(tt.group(1)).strip()
    return h, rec


# ---------------------------------------------------------------- 女优抽取
ACTOR_NAME = r"(?:actor-podium-name|actor-grid-name|newcomer-name|mini-rank-title|crown-name)"


def actor_from_anchor(attrs, inner, ctx):
    href = HREF_RE.search(attrs).group(1)
    aid = href.split("/actors/")[-1].strip("/")
    if not aid:
        return None
    cls = (CLASS_RE.search(attrs) or [None, ""])[1]
    rec = {"kind": cls, "ctx": []}
    nm = re.search(ACTOR_NAME + r'">([^<]+)', inner)
    if nm:
        rec["name"] = H.unescape(nm.group(1)).strip()
    im = re.search(r'<img[^>]*src="([^"]+)"[^>]*alt="([^"]*)"', inner) or re.search(r'<img[^>]*alt="([^"]*)"[^>]*src="([^"]+)"', inner)
    if im:
        a, b = im.group(1), im.group(2)
        rec["avatar"] = H.unescape(a if "avatars" in a else b)
        alt = H.unescape(b if "avatars" in a else a).strip()
        if alt and not rec.get("name"):
            rec["name"] = alt
    g = (re.search(r'actor-podium-gain">.*?<strong>([^<]+)', inner, re.S)
         or re.search(r'actor-grid-gain">([^<]+)', inner)
         or re.search(r'newcomer-stats">.*?涨粉\s*<strong>([^<]+)', inner, re.S))
    if g:
        rec["gain"] = H.unescape(g.group(1)).strip()
    met = re.search(r'mini-rank-metric"><strong>([^<]+)</strong><small>([^<]+)', inner)
    if met:
        rec["metric"] = H.unescape(met.group(1)).strip() + H.unescape(met.group(2)).strip()
    for pat, key in ((r'actor-podium-sub">([^<]+)', "sub"),
                     (r'newcomer-debut">([^<]+)', "debut"),
                     (r'crown-sub">([^<]+)', "sub"),
                     (r'crown-stat">([^<]+)', "stat"),
                     (r'mini-rank-sub">([^<]+)', "sub"),
                     (r'actor-grid-sub">([^<]+)', "rep_code"),
                     (r"crown-badge\">([^<]+)", "badge")):
        mm = re.search(pat, inner)
        if mm:
            rec[key] = H.unescape(mm.group(1)).strip()
    tg = [H.unescape(x).strip() for x in re.findall(r'actor-tag">([^<]+)', inner)]
    if tg:
        rec["tags"] = tg
    md = re.search(r'actor-medal">([^<]+)', inner)
    if md:
        rec["medal"] = md.group(1).strip()
    avg = re.search(r"均分\s*★\s*([\d.]+)", inner)
    if avg:
        rec["avg"] = float(avg.group(1))
    # 代表作：/v/ 子锚点（actor-rep-bar）或 img 路径里的 hash / alt 里的番号
    reps, rep_codes = [], []
    for sub in re.finditer(r'<a[^>]*href="/v/([A-Za-z0-9]+)"[^>]*>([\s\S]*?)</a>', inner):
        reps.append(sub.group(1))
    for u in re.findall(r'src="([^"]*?/thumbs/[^"]+)"', inner):
        hm = HASH_IN_SRC.search(u)
        if hm and hm.group(1) not in reps:
            reps.append(hm.group(1))
    for c in re.findall(r'alt="([^"]+)"', inner):
        c = H.unescape(c).strip()
        if CODE_RE.match(c) and c not in rep_codes:
            rep_codes.append(c)
    m = re.search(r"代表作\s*([A-Za-z0-9 ._-]{3,})", inner)
    if m:
        c = m.group(1).strip()
        if CODE_RE.match(c) and c not in rep_codes:
            rep_codes.append(c)
    if reps:
        rec["reps"] = reps
    if rep_codes:
        rec["rep_codes"] = rep_codes
    if ctx:
        rec["ctx"] = [ctx]
    if rec.get("badge"):
        rec["ctx"] = [rec.pop("badge")] + rec["ctx"]
    return aid, rec


def merge(dst, src, listkeys=("tags", "ctx", "reps", "rep_codes")):
    for k, v in src.items():
        if k in listkeys:
            cur = dst.setdefault(k, [])
            for x in (v if isinstance(v, list) else [v]):
                if x and x not in cur:
                    cur.append(x)
        elif v not in (None, "", []) and not dst.get(k):
            dst[k] = v


# ---------------------------------------------------------------- 解析
def parse(html_text):
    body_start = html_text.find("<body>")
    script_start = html_text.find("const MOVIES_BY_TYPE")
    body = html_text[body_start:script_start if script_start > 0 else len(html_text)]

    m = re.search(r"const MOVIES_BY_TYPE = (\{[\s\S]*?\});\n", html_text)
    mbt = json.loads(m.group(1)) if m else {}
    tab_labels = {}
    tm = re.search(r'id="movieTabs"([\s\S]*?)</div>', html_text)
    if tm:
        for b in re.finditer(r'data-type="([^"]+)"[^>]*>([^<]+)<', tm.group(1)):
            tab_labels[b.group(1)] = b.group(2).strip()

    marks = section_marks(body)
    by_hash, actors = {}, {}
    n_v = n_a = 0
    for a in ANCHOR_RE.finditer(body):
        attrs, inner, pos = a.group(1), a.group(2), a.start()
        hm = HREF_RE.search(attrs)
        if not hm:
            continue
        href = hm.group(1)
        ctx = nearest_ctx(marks, pos)
        if href.startswith("/v/"):
            r = movie_from_anchor(attrs, inner, ctx)
            if not r:
                continue
            h, rec = r
            n_v += 1
            merge(by_hash.setdefault(h, {}), rec)
        elif href.startswith("/actors/"):
            r = actor_from_anchor(attrs, inner, ctx)
            if not r:
                continue
            aid, rec = r
            n_a += 1
            merge(actors.setdefault(aid, {}), rec)

    # 年报 80 部片池本身也进 by_hash（弹窗层优先读内联数据，这里只补 code/ctx 之外的静态锚点）
    pool = {}
    for k, arr in mbt.items():
        for i, v in enumerate(arr):
            h = v.get("hash_id")
            if not h:
                continue
            pool.setdefault(h, v)
    for h, v in pool.items():
        bh = by_hash.setdefault(h, {})
        bh.setdefault("code", v.get("number") or "")
        if v.get("release_date"):
            bh.setdefault("date", v["release_date"])
        # 片池自带的图源（静态锚点没覆盖到的那些片子，落本地封面全靠这三条）
        for k_src, k_dst in (("cover_url", "cover"), ("thumb_url", "thumb"), ("alt_cover_url", "alt")):
            if v.get(k_src):
                bh.setdefault(k_dst, v[k_src])
    for h in list(by_hash):
        if not by_hash[h].get("code") and h in pool:
            by_hash[h]["code"] = pool[h].get("number") or ""

    # 女优：把 rep_code 反查成 hash，便于弹窗直接开片
    code2hash = {}
    for h, v in pool.items():
        if v.get("number"):
            code2hash[v["number"]] = h
    for h, v in by_hash.items():
        if v.get("code") and v["code"] not in code2hash:
            code2hash[v["code"]] = h
    for aid, rec in actors.items():
        reps = list(rec.get("reps") or [])
        for c in rec.get("rep_codes") or []:
            if code2hash.get(c) and code2hash[c] not in reps:
                reps.append(code2hash[c])
        if reps:
            rec["reps"] = reps
        rec.pop("rep_code", None)
    log("锚点：/v/ %d 次（去重 %d）、/actors/ %d 次（去重 %d）、片池 %d 部"
        % (n_v, len(by_hash), n_a, len(actors), len(pool)))
    return {"mbt": mbt, "tabs": tab_labels, "by_hash": by_hash, "actors": actors, "code2hash": code2hash}


# ---------------------------------------------------------------- 产物 1：数据 js
def build_js(year, data, version):
    out = os.path.join(SITE, "reports%s_page.js" % year)
    # 保住 reports_assets.py 回填的 local / avatar_local（重跑解析不该把落图结果冲掉）；
    # 但此刻文件真不在盘的要摘掉，免得页面去读一个不存在的本地路径
    old = {}
    if os.path.isfile(out):
        try:
            t0 = io.open(out, encoding="utf-8").read()
            var0 = "window.JAVDB_RPT_PAGE = "
            old, _ = json.JSONDecoder().raw_decode(t0[t0.index(var0) + len(var0):].rstrip(";\n "))
        except Exception:                       # noqa: BLE001
            old = {}

    def keep(rel):
        if not rel:
            return ""
        f = os.path.join(ROOT, *rel.split("/"))
        return rel if os.path.isfile(f) and os.path.getsize(f) > 1024 else ""

    old_bh, old_ac = old.get("byHash") or {}, old.get("actors") or {}
    for h, v in data["by_hash"].items():
        c = (v.get("code") or "").strip()
        rel = keep((old_bh.get(h) or {}).get("local")) or keep(c and CM.local_field(c + ".jpg"))
        if rel:
            v["local"] = rel
    for i, v in data["actors"].items():
        rel = keep((old_ac.get(i) or {}).get("avatar_local")) or keep("assets/avatars/%s.jpg" % i)
        if rel:
            v["avatar_local"] = rel
    doc = {
        "year": year,
        "origin": ORIGIN,
        "page": "%s/reports/%s" % (ORIGIN, year),
        "version": version,
        "built": time.strftime("%Y-%m-%d %H:%M"),
        "tabLabels": data["tabs"] or {"all": "综合总榜", "0": "有码", "1": "无码", "2": "欧美", "3": "FC2"},
        "byHash": data["by_hash"],
        "actors": data["actors"],
        "assets": old.get("assets") or {},
    }
    doc["assets"].update({"cover_local": sum(1 for v in data["by_hash"].values() if v.get("local")),
                          "avatar_local": sum(1 for v in data["actors"].values() if v.get("avatar_local"))})
    body = ("/* 年度大赏原页索引：hash->番号、演员 id->年报卡片元信息、本地封面/头像路径（自动生成，勿手改）\n"
            "   配套页面 reports%s.html；片池明细在原页内联的 MOVIES_BY_TYPE 里，此处不重复\n"
            "   local/avatar_local 由 reports_assets.py 落盘后回填，本脚本重跑时按「此刻在盘」保留 */\n"
            "window.JAVDB_RPT_PAGE = %s;\n" % (year, json.dumps(doc, ensure_ascii=False, separators=(",", ":"))))
    atomic_io.write_verified(out, body, verify=False)
    log("数据 ->", out, "（%d KB，byHash %d / actors %d / 本地图 %d+%d）"
        % (len(body) // 1024, len(data["by_hash"]), len(data["actors"]),
           doc["assets"]["cover_local"], doc["assets"]["avatar_local"]))
    return out


# ---------------------------------------------------------------- 产物 2：克隆页
CF_RE = re.compile(r"<script>\(function\(\)\{function c\(\)\{var b=a\.contentDocument[\s\S]*?</script>\n?")

NAV_START = "\n<!-- ===== 通用站点导航（构建注入，勿手改；改模板 _script/build/templates/reports_sitenav.*） ===== -->\n"
NAV_END = "<!-- ===== /通用站点导航 ===== -->\n"

# 年报原页自带的顶部操作栏 / 安全模式（2026-12-29 按用户要求去掉：
# 顶部改用与 index.html 相同的通用 .sitenav，安全模式整个功能删除）
CHROME_CSS_SELECTORS = [
    r"body\.safe-mode img", r"body\.safe-mode \.safe-toggle", r"body\.safe-mode \.safe-banner",
    r"\.safe-banner", r"\.safe-toggle", r"\.safe-toggle:hover",
    r"\.topbar", r"\.topbar-inner", r"\.brand-group", r"\.brand-logo", r"\.brand-logo:hover",
    r"\.brand-logo \.javdb-logo-svg", r"\.brand-sep", r"\.brand", r"\.brand-year",
    r"\.brand-title", r"\.topbar-actions", r"\.home-link", r"\.home-link:hover",
    r"\.nav-links", r"\.nav-links::-webkit-scrollbar", r"\.nav-links a",
    r"\.nav-links a:hover,\s*\.nav-links a\.active", r"\.home-link,\s*\.safe-toggle",
]
CHROME_HTML_PATTERNS = [
    (r"<header class=\"topbar\">[\s\S]*?</header>[ \t]*\n?", "topbar"),
    (r"<div class=\"safe-banner\">[\s\S]*?</div>[ \t]*\n?", "safe-banner"),
]
CHROME_JS_PATTERNS = [
    (r"// Safe mode persistence[ \t]*\nfunction applySafeMode\(on\) \{[\s\S]*?\n\}\n"
     r"try \{\n  if \(localStorage\.getItem\(\"annual\d+_safe_mode\"\) === \"1\"\) applySafeMode\(true\);\n"
     r"\} catch \(e\) \{\}[ \t]*\n?", "safe-mode-js"),
    (r"[ \t]*/\* Safe Mode \*/[ \t]*\n", "safe-mode-comment"),
    (r"[ \t]*/\* Nav \*/[ \t]*\n", "nav-comment"),
]


def _drop_css_rules(s, selectors):
    for sel in selectors:
        pat = re.compile(r"^[ \t]*" + sel + r"[ \t]*\{[^{}]*\}[ \t]*\r?\n?", re.M)
        s, n = pat.subn("", s)
        if not n:
            raise SystemExit("原页里找不到要删的 CSS 规则 %r（结构变了？）" % sel)
    return s


def strip_chrome(t):
    """删掉年报原页自带的顶部操作栏（.topbar）与安全模式（按钮/横幅/CSS/JS）。"""
    for pat, name in CHROME_HTML_PATTERNS:
        t, n = re.subn(pat, "", t, count=1)
        if not n:
            raise SystemExit("原页里找不到要删的元素 %s（结构变了？）" % name)
    for pat, name in CHROME_JS_PATTERNS:
        t, n = re.subn(pat, "", t, count=1)
        if not n:
            raise SystemExit("原页里找不到要删的脚本/注释 %s（结构变了？）" % name)
    t = _drop_css_rules(t, CHROME_CSS_SELECTORS)
    return t


def sitenav_html(year):
    s = io.open(os.path.join(TPL, "reports_sitenav.html"), encoding="utf-8").read()
    return s.replace("{year}", str(year))


def core_html(html_text, year, urlmap=None):
    """克隆页里除「通用站点导航 + 弹窗层」之外的全部改写（verify 对账复用同一函数）。"""
    out = strip_chrome(html_text)
    out = CF_RE.sub("", out)
    if "cdn-cgi/challenge-platform" in out:
        log("警告：Cloudflare beacon 没删干净")

    # 站内根链接 → 本地入口
    out = out.replace('href="/"', 'href="index.html"')
    for tag in ("favicon.ico", "apple-touch-icon.png"):
        out = out.replace('href="/%s"' % tag, 'href="%s/%s"' % (ORIGIN, tag))
    # 非弹窗范围的站内链接 → 原站绝对地址
    for kind in EXTERNAL_KINDS:
        out = out.replace('href="/%s/' % kind, 'href="%s/%s/' % (ORIGIN, kind))
    # 严格本地模式：此刻在盘→本地图；不在盘→占位图（原远程地址存进 data-remote-src，
    # 切「联网」时由注入层还原，本地模式下浏览器不会发起任何远程封面/头像请求）
    nloc = 0
    if urlmap is not None:
        out, nloc = strict_localize(out, urlmap)

    # 原页内联数据补一个 window 别名（弹窗层要读，但不动原页逻辑）
    alias = "const MOVIES_BY_TYPE = "
    i = out.find(alias)
    if i < 0:
        raise SystemExit("原页里找不到 MOVIES_BY_TYPE，拒绝生成（结构变了？）")
    j = out.index(";\n", i) + 2
    out = out[:j] + "window.JAVDB_RPT_MOVIES = MOVIES_BY_TYPE;\n" + out[j:]
    return out, nloc


def local_url_map(year, only_disk=True):
    """从 data/site/reports<年>_page.js 取「远程图 URL -> 本地路径」映射。

    只收**此刻磁盘上确实有真图片**的那些：年报页那些「清单登记过但目录已搬走」的，
    保持远程地址（否则本地 file:// 下会先 404 再回退，白闪一下）。
    等哪天把归档合回来重跑一次，它们就自动本地化了。
    """
    p = os.path.join(SITE, "reports%s_page.js" % year)
    if not os.path.isfile(p):
        return {}
    t = io.open(p, encoding="utf-8").read()
    var = "window.JAVDB_RPT_PAGE = "
    if var not in t:
        return {}
    doc, _ = json.JSONDecoder().raw_decode(t[t.index(var) + len(var):].rstrip(";\n "))

    def ok(rel):
        if not rel:
            return False
        if not only_disk:
            return True
        f = os.path.join(ROOT, *rel.split("/"))
        return os.path.isfile(f) and os.path.getsize(f) > 1024

    m = {}
    for v in (doc.get("byHash") or {}).values():
        loc = v.get("local")
        if not ok(loc):
            continue
        for k in ("cover", "thumb", "alt"):
            u = v.get(k)
            if u and u.startswith("http"):
                m.setdefault(u, loc)
    for v in (doc.get("actors") or {}).values():
        loc = v.get("avatar_local")
        u = v.get("avatar")
        if ok(loc) and u and u.startswith("http"):
            m.setdefault(u, loc)
    return m


IMG_TAG_RE = re.compile(r"<img\b[^>]*>")
IMG_SRC_ATTR_RE = re.compile(r'(\ssrc=")([^"]+)(")')

# 原页 imgFallback：本地模式直接落占位图，不沿 data-fallback/data-thumb 走远程
_OLD_IMG_FALLBACK = """function imgFallback(img) {
  const step = Number(img.dataset.fbStep || "0");
  if (step === 0 && img.dataset.fallback && img.dataset.fallback !== img.src) {
    img.dataset.fbStep = "1";
    img.src = img.dataset.fallback;
  } else if (step <= 1 && img.dataset.thumb && img.dataset.thumb !== img.src) {
    img.dataset.fbStep = "2";
    img.src = img.dataset.thumb;
  } else {
    img.onerror = null;
    img.src = FALLBACK_SVG;
  }
}"""

_NEW_IMG_FALLBACK = """function imgFallback(img) {
  if (window.__rdImgMode !== "remote") {
    img.onerror = null;
    img.src = FALLBACK_SVG;
    return;
  }
  const step = Number(img.dataset.fbStep || "0");
  if (step === 0 && img.dataset.fallback && img.dataset.fallback !== img.src) {
    img.dataset.fbStep = "1";
    img.src = img.dataset.fallback;
  } else if (step <= 1 && img.dataset.thumb && img.dataset.thumb !== img.src) {
    img.dataset.fbStep = "2";
    img.src = img.dataset.thumb;
  } else {
    img.onerror = null;
    img.src = FALLBACK_SVG;
  }
}"""


def _strict_movies_json(html, urlmap):
    """MOVIES_BY_TYPE 每条补 cover_local（本地图或占位图），cover_url 保留远程供联网模式还原。"""
    m = re.search(r"const MOVIES_BY_TYPE = (\{[\s\S]*?\});\n", html)
    if not m:
        raise SystemExit("原页里找不到 MOVIES_BY_TYPE，拒绝生成（结构变了？）")
    mbt = json.loads(m.group(1))
    nloc = nph = 0
    for arr in mbt.values():
        for v in arr:
            if not isinstance(v, dict):
                continue
            cu = v.get("cover_url") or ""
            loc = (urlmap.get(cu)
                   or urlmap.get(v.get("alt_cover_url") or "")
                   or urlmap.get(v.get("thumb_url") or ""))
            if loc:
                nloc += 1
            else:
                loc = PH_COVER
                nph += 1
            v["cover_local"] = loc
    body = json.dumps(mbt, ensure_ascii=False, separators=(",", ":"))
    out = html[:m.start(1)] + body + html[m.end(1):]
    return out, nloc, nph


def strict_localize(html, urlmap):
    """严格本地/联网改写（替代旧的「只换在盘、其余保持远程」localize）。

    1) 静态 <img src="https://…"> → 本地图或占位图 + data-remote-src 保留原远程地址；
    2) MOVIES_BY_TYPE 补 cover_local，podium/gallery 的 Js 渲染模板改用 cover_local；
    3) renderMovieSection 的 <img> 补 data-remote-src；
    4) imgFallback 在本地模式直接落占位符，不再回退远程。
    返回 (新 HTML, 改写处数)；处数=静态 img 改写数 + 片池补本地/占位条目数。
    """
    html, nloc, nph = _strict_movies_json(html, urlmap)

    old_tpl = "'<img src=\"' + esc(v.cover_url) + '\" data-fallback=\"'"
    new_tpl = ("'<img src=\"' + esc(v.cover_local || v.cover_url) + '\" data-remote-src=\"'"
               " + esc(v.cover_url) + '\" data-fallback=\"'")
    n_tpl = html.count(old_tpl)
    if n_tpl != 2:
        raise SystemExit("renderMovieSection 的 img 模板变了（期望 2 处，实际 %d 处）" % n_tpl)
    html = html.replace(old_tpl, new_tpl)

    if _OLD_IMG_FALLBACK not in html:
        raise SystemExit("原页里的 imgFallback 函数变了，拒绝生成")
    html = html.replace(_OLD_IMG_FALLBACK, _NEW_IMG_FALLBACK, 1)

    n_img = 0

    def repl(m):
        nonlocal n_img
        tag = m.group(0)
        if "' +" in tag:                    # JS 模板字符串里的 <img>，上面已单独改写
            return tag
        if "data-remote-src=" in tag:
            return tag
        sm = IMG_SRC_ATTR_RE.search(tag)
        if not sm:
            return tag
        url = sm.group(2)
        if not url.startswith(("http://", "https://")):
            return tag
        cls = (CLASS_RE.search(tag) or [None, ""])[1]
        is_avatar = ("/avatars/" in url) or ("avatar" in cls.lower())
        loc = urlmap.get(url) or (PH_AVATAR if is_avatar else PH_COVER)
        n_img += 1
        return (tag[:sm.start()] + sm.group(1) + loc + sm.group(3) +
                ' data-remote-src="' + url + '"' + tag[sm.end():])

    html = IMG_TAG_RE.sub(repl, html)
    log("严格本地改写：静态 img %d 张，片池 cover_local 本地 %d / 占位 %d 部"
        % (n_img, nloc, nph))
    return html, nloc + nph


def transform(html_text, year, version, urlmap=None):
    n0 = len(html_text)
    out, nloc = core_html(html_text, year, urlmap)

    # 通用站点导航：放在 <body> 最前（sticky 顶部），与 index.html 同一套 .sitenav
    body_tag = "<body>"
    bi = out.find(body_tag)
    if bi < 0:
        raise SystemExit("原页没有 <body>")
    nav = NAV_START + sitenav_html(year) + NAV_END
    bj = bi + len(body_tag)
    out = out[:bj] + nav + out[bj:]

    nav_css = io.open(os.path.join(TPL, "reports_sitenav.css"), encoding="utf-8").read()
    nav_js = io.open(os.path.join(TPL, "reports_sitenav.js"), encoding="utf-8").read()
    css = io.open(os.path.join(TPL, "reports_modal.css"), encoding="utf-8").read()
    js = io.open(os.path.join(TPL, "reports_modal.js"), encoding="utf-8").read()
    small = ['reports%s_page.js' % year, 'reports%s.js' % year]
    tags = "\n".join('<script src="data/site/%s?v=%s"></script>' % (f, version) for f in small)
    inject = ("\n<!-- ===== 内置弹窗层（构建注入，勿手改；改模板 _script/build/templates/reports_modal.*） ===== -->\n"
              + tags + "\n<style>\n" + nav_css + "\n" + css + "\n</style>\n"
              + '<div id="rdMask" role="dialog" aria-modal="true"><div id="rdStage"></div></div>\n'
              + "<script>\n" + nav_js + "\n" + js + "\n</script>\n")
    k = out.rfind("</body>")
    if k < 0:
        raise SystemExit("原页没有 </body>")
    out = out[:k] + inject + out[k:]
    log("克隆页 %d KB -> %d KB（原页 %.1f KB，注入 %.1f KB，本地/占位改写 %d 处）"
        % (n0 // 1024, len(out) // 1024, n0 / 1024.0, (len(out) - n0) / 1024.0, nloc))
    return out


def main():
    ap = argparse.ArgumentParser(description="年度大赏原页克隆 + 内置弹窗")
    ap.add_argument("--year", default="2026")
    ap.add_argument("--src", default="", help="原页 HTML 路径（缺省自动找最新归档）")
    ap.add_argument("--check", action="store_true", help="只解析与对账，不写盘")
    ap.add_argument("--no-localize", action="store_true", help="不改写本地图（克隆页全用原页远程图）")
    a = ap.parse_args()
    year = a.year

    src = a.src or find_src(year) or ""
    if not src or not os.path.isfile(src):
        log("找不到原页归档，先跑：python _script/crawl/reports_update.py --year=%s" % year)
        return 2
    html_text = io.open(src, encoding="utf-8", errors="ignore").read()
    log("源页", src, "%d KB" % (len(html_text) // 1024))
    if len(html_text) < 50000:
        log("源页过小，疑似抓挂")
        return 2

    data = parse(html_text)
    if not data["actors"] or not data["by_hash"]:
        log("没解析到演员/影片锚点，原页结构可能变了")
        return 2

    movies = {}
    mp = os.path.join(SITE, "movies.js")
    if os.path.isfile(mp):
        t = io.open(mp, encoding="utf-8").read()
        movies, _ = json.JSONDecoder().raw_decode(t[t.index("window.JAVDB_MOVIES = ") + len("window.JAVDB_MOVIES = "):].lstrip())
    codes = set(v.get("code") for v in data["by_hash"].values() if v.get("code"))
    hit = len([c for c in codes if c in movies])
    log("番号 %d 个，本地 movies.js 命中 %d（%.0f%%）" % (len(codes), hit, 100.0 * hit / max(1, len(codes))))
    noact = [k for k, v in data["actors"].items() if not v.get("name")]
    if noact:
        log("没解析到名字的演员 %d 个：%s" % (len(noact), ",".join(noact[:10])))

    if a.check:
        log("--check：不写盘")
        return 0

    version = time.strftime("%Y%m%d")
    build_js(year, data, version)
    urlmap = None if a.no_localize else local_url_map(year)
    if urlmap is not None:
        log("本地图映射 %d 条（此刻在盘的才本地化，其余落占位图）" % len(urlmap))
    out_html = os.path.join(ROOT, "reports%s.html" % year)
    body = transform(html_text, year, version, urlmap)
    if os.path.isfile(out_html):
        io.open(atomic_io.backup_path(os.path.basename(out_html)), "w", encoding="utf-8").write(
            io.open(out_html, encoding="utf-8").read())
    io.open(out_html, "w", encoding="utf-8").write(body)
    log("克隆页 ->", out_html)

    try:
        import build_collection_js as b
        log("bump_refs ->", b.bump_refs(html_files=("index.html", "reports%s.html" % year)))
    except Exception as ex:            # noqa: BLE001
        log("bump_refs 失败（手动补一句）:", ex)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

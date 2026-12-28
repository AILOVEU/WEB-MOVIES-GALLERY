# -*- coding: utf-8 -*-
"""JavDB 年度影迷大赏（javdb586.com/reports/<年份>）→ 本地画廊榜单 + JavBus 补资源。

产出（全部可重复跑，只增不删）：
  1) data/site/reports<年份>.js
     - window.JAVDB_RANKINGS.reports<年份>：{name, updated, variants:{赛道: {name, items:[{rank, code}]}}}
       前端 TOP250 视图直接吃这个结构（variants = 榜单标签）。
     - window.JAVDB_EXT_MOVIES：本地 movies.js 查不到的番号，补 {code,title,actor,img,year?}
       （封面优先 JavBus 详情页 var img，取不到退回年报页缩略图 URL）。
     - window.__REPORTS_FIX.reports<年份>：同一份 ranking 的防覆盖备份
       （top250_versions/*.js 快照会整体重写 JAVDB_RANKINGS，切快照后要靠它补回年度榜）。
  2) 磁力并入 data/state/magnets.js（按 link 去重、只追加，tags 记 JAVBUS 来源），
     再调 magnet_buckets.rebuild() 重建 16 桶 → 弹窗「磁力链接」区自动展示。
     改 magnets.js 前快照到 _backup/<日期>/magnets.js。
  3) 原始年报 HTML 归档 _pipeline/<日期>/reports_<年份>.html。
  4) 收尾自动 bump_refs(html_files=('index.html',)) 刷数据文件版本号。

榜单选取：页面上所有「影视」区块（mini-rank-row / classic-card / crown 卡里的 /v/ 链接），
跳过「四大赛道年度冠军速览」（与四个 TOP5 头名重复）与女优/厂牌/题材类区块（无 /v/）。

用法：
  python _script/crawl/reports_update.py --year=2026            # 完整流程
  python _script/crawl/reports_update.py --year=2026 --dry-run  # 只解析+覆盖率，不抓 JavBus 不写盘
  python _script/crawl/reports_update.py --year=2026 --no-fetch # 跳过 JavBus（离线重建 JS，磁力沿用库里已有）
"""
# __JDB_BOOT__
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
import html as htmllib
import io
import json
import os
import random
import re
import shutil
import time

import win_utf8        # noqa: F401
import atomic_io
import javbus_magnet   # curl / fetch_detail（JavBus 磁力+封面+标题，2026-12-28 已扩 cover/title）
import magnet_buckets

SITE = os.path.join(ROOT, "data", "site")
STATE = os.path.join(ROOT, "data", "state")
UA = javbus_magnet.UA
REPORT_HOST = "https://javdb586.com"

# 区块标题 → variant key（英文稳定键，改中文名不动数据引用）
SECTION_KEYS = [
    (re.compile(r"有码.*TOP"), "censored"),
    (re.compile(r"无码.*TOP"), "uncensored"),
    (re.compile(r"欧美.*TOP"), "western"),
    (re.compile(r"FC2.*TOP"), "fc2"),
    (re.compile(r"最受期待"), "upcoming"),
    (re.compile(r"可播热播"), "hotplay"),
    (re.compile(r"经典翻红"), "classic"),
]
SKIP_SECTION = re.compile(r"冠军速览")


def log(*a):
    print("[reports]", *a, flush=True)


def fetch_page(url):
    """年报页抓取（走代理，与 javbus_magnet 同一 curl 通道）。"""
    r = __import__("subprocess").run(
        ["curl", "-s", "--ssl-no-revoke", "--max-time", "60",
         "-x", javbus_magnet.PROXY, "-A", UA,
         url],
        capture_output=True, text=True, encoding="utf-8", errors="ignore")
    return r.stdout or ""


def _parse_card(inner):
    """从卡片内 HTML 抽 code/score/metric/actor/img；返回 item dict 或 None。"""
    am = re.search(r'alt="([^"]*)"', inner)
    code = ""
    if am:
        c = htmllib.unescape(am.group(1)).strip()
        if re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]*$", c):
            code = c
    if not code:
        nm = re.search(r'(?:mini-rank-title|classic-num|crown-name)">([^<]+)', inner)
        if nm:
            code = re.sub(r"<[^>]+>|\s*\d{4}-\d{2}-\d{2}.*$", "", nm.group(1)).strip()
    if not code:
        return None
    it = {"code": code}
    sm = re.search(r'(?:mini-rank-score">★|classic-stat">.*?★)\s*([\d.]+)', inner, re.S)
    if sm:
        it["score"] = float(sm.group(1))
    wm = re.search(r'mini-rank-metric"><strong>([^<]+)</strong><small>([^<]+)', inner)
    if wm:
        it["metric"] = wm.group(1).strip()
        it["metric_label"] = wm.group(2).strip()
    sub = re.search(r'(?:mini-rank-sub|classic-actor|crown-meta)">([^<]*)', inner)
    if sub:
        it["actor"] = sub.group(1).strip()
    imgm = re.search(r'<img[^>]*src="([^"]+)"', inner)
    if imgm:
        it["img"] = htmllib.unescape(imgm.group(1))
    return it


def parse_sections(html_text):
    """返回 [(variant_key, 展示名, [items])]。按 h3 边界切片（同 panel 多榜单不串味），
    经典翻红的冠军 crown 卡（无 h3 容器）合并到 classic 组首位。"""
    out = []
    used = set()
    h3s = [(m.start(), m.group(1).strip()) for m in re.finditer(r"<h3>([^<]+)</h3>", html_text)]
    for i, (pos, title) in enumerate(h3s):
        if SKIP_SECTION.search(title):
            continue
        key = None
        for pat, k in SECTION_KEYS:
            if pat.search(title) and k not in used:
                key = k
                break
        if not key:
            continue
        used.add(key)
        end = h3s[i + 1][0] if i + 1 < len(h3s) else len(html_text)
        zone = html_text[pos:end]
        items = []
        for m in re.finditer(r'<a[^>]*class="(?:mini-rank-row|classic-card)"[^>]*href="/v/([A-Za-z0-9]+)"[^>]*>(.*?)</a>',
                             zone, re.S):
            it = _parse_card(m.group(2))
            if not it:
                continue
            rm = re.search(r'class="(?:mini-rank-num[^"]*|classic-rank)">\s*#?(\d+)', m.group(2))
            it["rank"] = int(rm.group(1)) if rm else len(items) + 1
            it["dbid"] = m.group(1)
            items.append(it)
        if items:
            out.append((key, title, items))
    # 经典翻红冠军：crown-card 且 badge 含「经典翻红」，插到 classic 组第一
    cm = re.search(r'<a[^>]*class="crown-card"[^>]*href="/v/([A-Za-z0-9]+)"[^>]*>(.*?)</a>', html_text, re.S)
    if cm and "经典翻红" in (cm.group(2)[:200]):
        it = _parse_card(cm.group(2))
        if it:
            it["dbid"] = cm.group(1)
            it["rank"] = 1
            for i, (k, t, its) in enumerate(out):
                if k == "classic":
                    its = [dict(x, rank=x["rank"] + 1) for x in its]
                    its.insert(0, it)
                    out[i] = (k, t, its)
                    break
    for i, (k, t, its) in enumerate(out):
        out[i] = (k, t, sorted(its, key=lambda x: x["rank"]))
    return out


def load_json_window(path, var):
    if not os.path.isfile(path):
        return None
    t = io.open(path, encoding="utf-8").read()
    i = t.index("=", t.index(var)) + 1
    body = t[i:].strip()
    body = body.rstrip(";").strip()
    return json.loads(body)


def merge_magnets(existing, code, mags):
    """只增不删：同 link 去重。返回新增条数。"""
    cur = existing.setdefault(code, [])
    seen = {m.get("link") for m in cur}
    added = 0
    for m in mags:
        if m["link"] in seen:
            continue
        seen.add(m["link"])
        tags = list(m.get("tags") or [])
        if "JAVBUS" not in tags:
            tags.append("JAVBUS")
        cur.append({"link": m["link"], "name": m.get("name", ""), "sizeMB": m.get("sizeMB", 0),
                    "size": m.get("size", ""), "files": m.get("files", 0),
                    "date": m.get("date", ""), "tags": tags})
        added += 1
    return added


def main():
    ap = argparse.ArgumentParser(description="JavDB 年度大赏 → 本地榜单 + JavBus 补资源")
    ap.add_argument("--year", default="2026")
    ap.add_argument("--dry-run", action="store_true", help="只解析+覆盖率报告，不抓 JavBus 不写盘")
    ap.add_argument("--no-fetch", action="store_true", help="跳过 JavBus 抓取（磁力用库里已有的）")
    a = ap.parse_args()
    year = a.year
    key = "reports" + year

    url = "%s/reports/%s" % (REPORT_HOST, year)
    log("抓取", url)
    html_text = fetch_page(url)
    if len(html_text) < 50000:
        log("页面异常（%d 字节），可能被拦或换域名" % len(html_text))
        return 2
    raw = atomic_io.record_path("reports_%s.html" % year)
    io.open(raw, "w", encoding="utf-8").write(html_text)
    log("原始页归档 ->", raw)

    sections = parse_sections(html_text)
    if not sections:
        log("没解析到任何影视榜单")
        return 2
    codes = []
    for _k, _t, its in sections:
        for it in its:
            if it["code"] not in codes:
                codes.append(it["code"])
    log("区块 %d 个 / 番号 %d 个" % (len(sections), len(codes)))
    for k, t, its in sections:
        log("  - %s: %d" % (t, len(its)))

    movies = load_json_window(os.path.join(SITE, "movies.js"), "window.JAVDB_MOVIES") or {}
    miss = [c for c in codes if c not in movies]
    log("movies.js 命中 %d / %d，缺 %d" % (len(codes) - len(miss), len(codes), len(miss)))

    ext = {}
    img_map = {}
    for _k, _t, its in sections:
        for it in its:
            # 同一番号多榜单出现时，保留第一个非空封面
            if it.get("img") and not img_map.get(it["code"]):
                img_map[it["code"]] = it["img"]
    new_mag_total = 0
    magnets_doc_path = os.path.join(STATE, "magnets.js")
    magnets = None
    if not a.dry_run:
        magnets = load_json_window(magnets_doc_path, "window.JAVDB_MAGNETS") or {}

    # 旧的 EXT（同文件 Object.assign 段）：--no-fetch 重跑时保住已抓到的 JavBus 封面/标题
    out_js = os.path.join(SITE, "reports%s.js" % year)
    old_ext = {}
    if os.path.isfile(out_js):
        try:
            t0 = io.open(out_js, encoding="utf-8").read()
            i0 = t0.rindex("Object.assign(window.JAVDB_EXT_MOVIES, ")
            old_ext, _ = json.JSONDecoder().raw_decode(
                t0[i0 + len("Object.assign(window.JAVDB_EXT_MOVIES, "):].rstrip(";\n "))
        except Exception:
            old_ext = {}

    for c in miss:
        oe = old_ext.get(c) or {}
        # 封面优先级：JavBus 图（旧的或本轮新抓）> 年报页 jdbstatic 缩略图
        old_img = oe.get("img") or ""
        e = {"code": c, "title": oe.get("title") or c,
             "img": old_img if old_img.startswith("https://www.javbus") else (img_map.get(c) or old_img)}
        if oe.get("javbus_title"):
            e["javbus_title"] = oe["javbus_title"]
        if not a.no_fetch and not a.dry_run:
            r = javbus_magnet.fetch_detail(c)
            if r:
                if r.get("cover"):
                    e["img"] = r["cover"]
                if r.get("title"):
                    t = re.sub(r"^%s[\s:：-]*" % re.escape(c), "", r["title"]).strip()
                    e["title"] = t or c
                    e["javbus_title"] = r["title"]
                if magnets is not None and r.get("magnets"):
                    n = merge_magnets(magnets, c, r["magnets"])
                    new_mag_total += n
                    log("  %s -> cover+magnets x%d (新增 %d)" % (c, len(r["magnets"]), n))
                else:
                    log("  %s -> cover only" % c)
            else:
                log("  %s -> JavBus 无此番号，用年报缩略图" % c)
            time.sleep(1.2 + random.random())
        ext[c] = e

    log("JavBus 磁力新增 %d 条" % new_mag_total)
    if a.dry_run:
        log("dry-run：不写盘")
        return 0

    # 1) magnets.js 源：备份 + 抗撕裂写（与 magnet_spider 同套路：JS 头尾不做 JSON 自检）
    if new_mag_total:
        bak = atomic_io.backup_path("magnets.js")
        if os.path.isfile(magnets_doc_path):
            shutil.copy2(magnets_doc_path, bak)
        import magnets_compact
        body = ("/* 磁力链接库：code -> [{link,name,sizeMB,size,files,date,tags}]（自动生成，紧凑格式，已安全瘦身） */\n"
                "window.JAVDB_MAGNETS = "
                + json.dumps(magnets_compact.normalize(magnets), ensure_ascii=False, separators=(",", ":")) + ";\n")
        atomic_io.write_verified(magnets_doc_path, body, verify=False)
        nb = magnet_buckets.rebuild()
        log("磁力桶已重建", nb)

    # 2) reports<year>.js（重跑时并入旧 EXT，只增不丢）
    ext_all = dict(old_ext)
    ext_all.update(ext)
    ranking = {}
    for k, t, its in sections:
        ranking[k] = {"name": t, "items": [{"rank": i["rank"], "code": i["code"]} for i in its]}
    js = ["/* JavDB %s 年度影迷大赏：榜单结构 + 本地缺库番号的补充信息（自动生成，勿手改） */\n" % year,
          "window.JAVDB_RANKINGS = window.JAVDB_RANKINGS || {};\n",
          "window.__REPORTS_FIX = window.__REPORTS_FIX || {};\n",
          "window.JAVDB_EXT_MOVIES = window.JAVDB_EXT_MOVIES || {};\n"]
    block = {"name": "%s年度大赏" % year, "updated": time.strftime("%Y-%m-%d"), "variants": ranking}
    js.append("window.JAVDB_RANKINGS['%s'] = %s;\n" % (key, json.dumps(block, ensure_ascii=False)))
    js.append("window.__REPORTS_FIX['%s'] = window.JAVDB_RANKINGS['%s'];\n" % (key, key))
    js.append("Object.assign(window.JAVDB_EXT_MOVIES, %s);\n"
              % json.dumps(ext_all, ensure_ascii=False))
    atomic_io.write_verified(out_js, "".join(js), verify=False)
    log("榜单 JS ->", out_js, "（EXT %d 条）" % len(ext_all))

    # 3) 刷版本
    try:
        import build_collection_js as b
        log("bump_refs ->", b.bump_refs(html_files=("index.html",)))
    except Exception as ex:            # noqa: BLE001
        log("bump_refs 失败（手动补一句）:", ex)
    log("完成：sections=%d codes=%d ext=%d new_magnets=%d" % (len(sections), len(codes), len(ext), new_mag_total))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

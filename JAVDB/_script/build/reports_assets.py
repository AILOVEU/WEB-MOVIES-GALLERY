# -*- coding: utf-8 -*-
"""年度大赏页的封面 / 女优头像落本地（assets/covers 分桶 + assets/avatars）。

年报页原页用的是 c0.jdbstatic.com 的远程图，离线站点要能断网看，就得把这批图落到
和其它站点同一套目录里：
    封面  assets/covers/<bucket>/<番号>.jpg     （bucket 规则与磁力/前端同一套，见 covers_manifest.cover_bucket）
    头像  assets/avatars/<演员id>.jpg           （与 avatars_localize.py 同一套）

铁律（RESUME 第 10 节）：**是否已下载只认清单，不认目录里有没有文件**。
  · 封面 → `covers_manifest.have(code)` 为真就跳过（哪怕 assets/covers 已被搬去别的硬盘）；
  · 头像 → `actors.js` 里已有 avatar_local 就跳过（那 8 位在你搬走的归档里）。
  本站这边只新增，绝不把老资源当成缺失重抽一遍。

产出：
  1) 图片落盘 + `data/state/covers_manifest.json` 登记（改前快照到 _backup/<日期>/）
  2) 回填 `data/site/reports<年>_page.js`：byHash[*].local、actors[*].avatar_local
     → 克隆页与弹窗层据此优先读本地图（远程地址留在 data-fallback 里兜底）

用法：
  python _script/build/reports_assets.py --year=2026                 # 8 路
  python _script/build/reports_assets.py --year=2026 --dry-run       # 只报缺口
  python _script/build/reports_assets.py --year=2026 --workers=6 --force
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
import concurrent.futures as cf
import io
import json
import os
import shutil
import subprocess
import threading
import time

import win_utf8        # noqa: F401
import atomic_io
import covers_manifest as CM
import javbus_magnet

SITE = os.path.join(ROOT, "data", "site")
STATE = os.path.join(ROOT, "data", "state")
ASSETS = os.path.join(ROOT, "assets")
AVDIR = os.path.join(ASSETS, "avatars")
UNAVAIL = os.path.join(STATE, "avatars_unavailable.json")
UA = javbus_magnet.UA
PROXY = os.environ.get("JDB_PROXY", javbus_magnet.PROXY)
_lock = threading.Lock()
_stat = {"cover_new": 0, "cover_have": 0, "cover_fail": 0,
         "ava_new": 0, "ava_have": 0, "ava_fail": 0, "bytes": 0}


def log(*a):
    print("[reports_assets]", *a, flush=True)


def fetch(url, dst, timeout=40):
    """curl 走代理下二进制图；返回 True/False（不抛异常，主循环要能一路跑完）。"""
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + ".part"
    r = subprocess.run(["curl", "-sSL", "--ssl-no-revoke", "--max-time", str(timeout),
                        "-x", PROXY, "-A", UA, "-o", tmp,
                        "-w", "%{http_code} %{size_download}", url],
                       capture_output=True, text=True, encoding="utf-8", errors="ignore")
    out = (r.stdout or "").strip().split()
    code = out[0] if out else "000"
    size = int(out[1]) if len(out) > 1 and out[1].isdigit() else 0
    if code not in ("200", "201") or not os.path.exists(tmp):
        if os.path.exists(tmp):
            os.remove(tmp)
        return False, code, size
    if not CM.is_valid_image(tmp):          # CF 拦截页/残缺：宁可不落盘（RESUME 第 5 节坑 9）
        os.remove(tmp)
        return False, "BADIMG", size
    shutil.move(tmp, dst)
    return True, code, size


def load_page_js(year):
    p = os.path.join(SITE, "reports%s_page.js" % year)
    if not os.path.isfile(p):
        raise SystemExit("找不到 %s，先跑 reports_page.py" % p)
    t = io.open(p, encoding="utf-8").read()
    var = "window.JAVDB_RPT_PAGE = "
    doc, _ = json.JSONDecoder().raw_decode(t[t.index(var) + len(var):].rstrip(";\n "))
    return p, doc


def load_registered_avatars():
    """actors.js 里已登记 avatar_local 的 id —— 按铁律这些不重下。"""
    p = os.path.join(SITE, "actors.js")
    if not os.path.isfile(p):
        return set()
    t = io.open(p, encoding="utf-8").read()
    var = "window.JAVDB_ACTORS = "
    doc, _ = json.JSONDecoder().raw_decode(t[t.index(var) + len(var):].rstrip(";\n "))
    return set(a.get("id") for a in doc.get("items", []) if a.get("avatar_local"))


def load_movies_locals():
    p = os.path.join(SITE, "movies.js")
    if not os.path.isfile(p):
        return {}
    t = io.open(p, encoding="utf-8").read()
    var = "window.JAVDB_MOVIES = "
    d, _ = json.JSONDecoder().raw_decode(t[t.index(var) + len(var):].rstrip(";\n "))
    return {c: v.get("local") for c, v in d.items() if v.get("local")}


def load_unavail():
    if not os.path.isfile(UNAVAIL):
        return set()
    try:
        return set(json.loads(io.open(UNAVAIL, encoding="utf-8").read()).get("ids") or [])
    except Exception:                       # noqa: BLE001
        return set()


def save_unavail(ids):
    doc = {"desc": "CDN 上确实取不到的演员头像（403/404/410），avatars 本地化默认不再重试；"
                   "这些演员在前端会退回名字首字",
           "ids": sorted(ids), "total": len(ids),
           "updated_at": time.strftime("%Y-%m-%d %H:%M:%S"), "version": 1}
    atomic_io.write_verified(UNAVAIL, json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
                             verify=False)


def do_cover(code, urls, force, dry, movies_local):
    """一张封面：清单有就算过；没有就按 cover→DMM alt→thumb 依次试。返回 local 相对路径或 ''。"""
    if not code:
        return ""
    if not force and CM.have(code):
        with _lock:
            _stat["cover_have"] += 1
        return movies_local.get(code) or CM.local_field(code + ".jpg")
    if dry:
        return ""
    dst = os.path.join(CM.cover_dir(code), CM.code_of(code) + ".jpg")
    if CM.is_valid_image(dst):                          # 目录里确实有（比如刚搬回来）
        CM.mark_downloaded(code, dst, origin="disk")
        return CM.local_field(os.path.basename(dst))
    for u in [x for x in urls if x][:3]:
        ok, code_http, size = fetch(u, dst)
        if ok:
            CM.mark_downloaded(code, dst, origin="reports")
            with _lock:
                _stat["cover_new"] += 1
                _stat["bytes"] += size
            return CM.local_field(os.path.basename(dst))
        if code_http in ("403", "404", "410"):
            break                                       # 源站没有，换下一张图也没意义
    with _lock:
        _stat["cover_fail"] += 1
    return ""


def do_avatar(aid, url, force, dry, unavail):
    dst = os.path.join(AVDIR, aid + ".jpg")
    if CM.is_valid_image(dst) and not force:
        with _lock:
            _stat["ava_have"] += 1
        return "assets/avatars/%s.jpg" % aid
    if not force and (aid in unavail or aid in DO_AV_SKIP):
        with _lock:
            _stat["ava_have"] += 1
        return "assets/avatars/%s.jpg" % aid            # 已登记但文件在搬走的归档里
    if dry or not url:
        return ""
    ok, code_http, size = fetch(url, dst)
    if ok:
        with _lock:
            _stat["ava_new"] += 1
            _stat["bytes"] += size
        return "assets/avatars/%s.jpg" % aid
    with _lock:
        _stat["ava_fail"] += 1
    if code_http in ("403", "404", "410"):
        unavail.add(aid)
    return ""


DO_AV_SKIP = set()


def main():
    ap = argparse.ArgumentParser(description="年度大赏封面/头像落本地")
    ap.add_argument("--year", default="2026")
    ap.add_argument("--workers", type=int, default=8)
    ap.add_argument("--force", action="store_true", help="无视清单/登记，全部重下")
    ap.add_argument("--dry-run", action="store_true", help="只报缺口，不下图不写盘")
    ap.add_argument("--no-covers", action="store_true")
    ap.add_argument("--no-avatars", action="store_true")
    a = ap.parse_args()

    path, doc = load_page_js(a.year)
    by_hash, actors = doc.get("byHash") or {}, doc.get("actors") or {}
    movies_local = load_movies_locals()
    global DO_AV_SKIP
    DO_AV_SKIP = set() if a.force else load_registered_avatars()
    unavail = load_unavail()

    # 同一番号可能在多个区块重复出现，先去重
    jobs_c = {}
    for h, v in by_hash.items():
        c = (v.get("code") or "").strip()
        if not c:
            continue
        urls = [v.get("cover"), v.get("alt"), v.get("thumb")]
        jobs_c.setdefault(c, []).extend(urls)
    log("封面待处理 %d 个番号（清单已登记 %d）"
        % (len(jobs_c), sum(1 for c in jobs_c if CM.have(c))))
    jobs_a = {i: v.get("avatar") for i, v in actors.items() if v.get("avatar")}
    log("头像待处理 %d 位（actors.js 已登记 %d）"
        % (len(jobs_a), len([i for i in jobs_a if i in DO_AV_SKIP])))
    if a.dry_run:
        need_c = [c for c in jobs_c if not CM.have(c)]
        need_a = [i for i in jobs_a if i not in DO_AV_SKIP and not CM.is_valid_image(os.path.join(AVDIR, i + ".jpg"))]
        log("dry-run：需新下封面 %d 张、头像 %d 张" % (len(need_c), len(need_a)))
        log("  缺封面的番号（前 30）:", ", ".join(need_c[:30]))
        return 0

    if not a.no_covers:
        os.makedirs(CM.COVERS, exist_ok=True)
    if not a.no_avatars:
        os.makedirs(AVDIR, exist_ok=True)
    if not a.dry_run and os.path.isfile(CM.MANIFEST):
        bak = atomic_io.backup_path("covers_manifest.json")
        shutil.copyfile(CM.MANIFEST, bak)
        log("清单快照 ->", bak)

    t0 = time.time()
    got_c, got_a = {}, {}
    with cf.ThreadPoolExecutor(max_workers=a.workers) as pool:
        futs = {}
        if not a.no_covers:
            for c, urls in jobs_c.items():
                futs[pool.submit(do_cover, c, urls, a.force, False, movies_local)] = ("c", c)
        if not a.no_avatars:
            for i, u in jobs_a.items():
                futs[pool.submit(do_avatar, i, u, a.force, False, unavail)] = ("a", i)
        done = 0
        for fu in cf.as_completed(futs):
            kind, key = futs[fu]
            try:
                v = fu.result()
            except Exception as ex:            # noqa: BLE001
                log("  ! %s %s: %s" % (kind, key, ex))
                v = ""
            (got_c if kind == "c" else got_a)[key] = v
            done += 1
            if done % 20 == 0 or done == len(futs):
                log("  进度 %d/%d  新封面 %d 已有 %d 失败 %d | 新头像 %d 已有 %d 失败 %d"
                    % (done, len(futs), _stat["cover_new"], _stat["cover_have"], _stat["cover_fail"],
                       _stat["ava_new"], _stat["ava_have"], _stat["ava_fail"]))

    # 回填 page js
    for h, v in by_hash.items():
        c = (v.get("code") or "").strip()
        if c and got_c.get(c):
            v["local"] = got_c[c]
    for i, v in actors.items():
        if got_a.get(i):
            v["avatar_local"] = got_a[i]
    doc["assets"] = {"built": time.strftime("%Y-%m-%d %H:%M"),
                     "cover_local": sum(1 for h, v in by_hash.items() if v.get("local")),
                     "avatar_local": sum(1 for v in actors.values() if v.get("avatar_local"))}
    body = ("/* 年度大赏原页索引：hash->番号、演员 id->年报卡片元信息、本地封面/头像路径（自动生成，勿手改）\n"
            "   配套页面 reports%s.html；片池明细在原页内联的 MOVIES_BY_TYPE 里，此处不重复\n"
            "   local/avatar_local 由 reports_assets.py 落盘后回填；清单判定见 RESUME 第 10 节 */\n"
            "window.JAVDB_RPT_PAGE = %s;\n" % (a.year, json.dumps(doc, ensure_ascii=False, separators=(",", ":"))))
    atomic_io.write_verified(path, body, verify=False)
    if not a.no_covers:
        CM.save()
    if unavail:
        save_unavail(unavail)

    log("完成 用时 %.1fs" % (time.time() - t0))
    log("  封面：新下 %d / 清单已有 %d / 失败 %d" % (_stat["cover_new"], _stat["cover_have"], _stat["cover_fail"]))
    log("  头像：新下 %d / 已登记或已在盘 %d / 失败 %d" % (_stat["ava_new"], _stat["ava_have"], _stat["ava_fail"]))
    log("  体积 %.1f MB；回填 local %d 条、avatar_local %d 条 -> %s"
        % (_stat["bytes"] / 1048576.0, doc["assets"]["cover_local"], doc["assets"]["avatar_local"], path))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

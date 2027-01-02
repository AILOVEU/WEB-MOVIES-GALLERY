# -*- coding: utf-8 -*-
"""LTX 资源领取并入 ltx.js（2027-01-01 上线，接替 harvest 的 link 空窗）。

背景：2026-12-28 站方迁移后 items 的 link 全空，磁力/ed2k 链接改由 res: 资源系统按配额领取
（POST /api/resources/claim，见 _script/cookie/ltx_claim.js）；匿名 60/天，登录 tier1 120/天。

流程：
  1) 读当日 harvest 存档 _pipeline/<日期>/items_all.json（带 resources 的作品）
  2) 排优先级：movies.js 命中（最新 added_at 优先）→ 尚未在 ltx.js 的新番号 → 其余
  3) 写 _pipeline/<日期>/claim_plan.json，调 node ltx_claim.js <port> plan out [max]
     （配额缺省用服务器 remaining；不超花）
  4) 领取结果去重并入 data/site/ltx.js（只增不删，复用 ltx_fetch.parse_link / write_ltxjs）
  5) 刷版本号 bump_refs(html_files=('index.html',))

用法：
  python _script/crawl/ltx_claim_update.py                 # 用当日 items_all.json + 全部剩余配额
  python _script/crawl/ltx_claim_update.py --max=20        # 本轮最多 20 条
  python _script/crawl/ltx_claim_update.py --dry-run       # 只排计划、不调 claim、不写盘
  python _script/crawl/ltx_claim_update.py --port=9334 --items=<json> --out=<json>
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
import io
import json
import os
import shutil
import subprocess
import time

import win_utf8        # noqa: F401
import atomic_io
import ltx_fetch

NODE_DEFAULT = r"C:\Users\wh\.workbuddy\binaries\node\versions\22.22.2-6\node.exe"


def load_js_var(path, var):
    if not os.path.isfile(path):
        return {}
    t = io.open(path, encoding="utf-8").read()
    i = t.index("=", t.index(var)) + 1
    obj, _ = json.JSONDecoder().raw_decode(t[i:].lstrip())
    return obj


def main():
    ap = argparse.ArgumentParser(description="LTX claim 领取并并入 ltx.js（只增不删）")
    ap.add_argument("--port", default="9334", help="Chrome CDP 端口（默认 9334）")
    ap.add_argument("--items", help="items_all.json（缺省 _pipeline/<今天>/items_all.json）")
    ap.add_argument("--out", help="claim 结果 JSON（缺省 _pipeline/<今天>/claim_result.json）")
    ap.add_argument("--max", type=int, default=0, help="本轮最多领多少条（0=用服务器剩余配额）")
    ap.add_argument("--dry-run", action="store_true", help="只排计划，不调用 claim、不写盘")
    ap.add_argument("--node", default=NODE_DEFAULT)
    a = ap.parse_args()

    items_path = a.items or atomic_io.record_path("items_all.json")
    if not os.path.isfile(items_path):
        print("[ERR] 找不到 harvest 结果：", items_path)
        return 2
    items = json.loads(io.open(items_path, encoding="utf-8").read())
    if not isinstance(items, list):
        print("[ERR] items_all.json 不是数组")
        return 2

    movies = load_js_var(os.path.join(ROOT, "data", "site", "movies.js"), "window.JAVDB_MOVIES") or {}
    ltx = ltx_fetch.load_existing()

    # 当日已领过的番号（claim_result*.json 的 claimed）跳过，避免重跑空转
    prior_claimed = set()
    pdir = os.path.dirname(items_path)
    for name in os.listdir(pdir):
        if name.startswith("claim_result") and name.endswith(".json"):
            try:
                d0 = json.loads(io.open(os.path.join(pdir, name), encoding="utf-8").read())
                for c0 in (d0.get("claimed") or []):
                    if c0.get("code"):
                        prior_claimed.add(c0["code"])
            except Exception:
                pass
    if prior_claimed:
        print("[plan] 当日已领过 %d 个番号，跳过" % len(prior_claimed))

    # 跨天持久「已尝试」名单：领过或试过（pending 无链接）的番号以后不再重跑（2027-01-01 定）
    ATTEMPTED_PATH = os.path.join(ROOT, "data", "state", "ltx_claim_attempted.json")
    attempted = {}
    if os.path.isfile(ATTEMPTED_PATH):
        try:
            attempted = json.loads(io.open(ATTEMPTED_PATH, encoding="utf-8").read()) or {}
        except Exception:
            attempted = {}
    if attempted:
        print("[plan] 历史已尝试 %d 个番号，不再重跑" % len(attempted))

    cand = []
    for it in items:
        code = (it.get("code") or "").strip()
        if not code or not code.isascii():
            # 非 ASCII / 空番号跳过（claim 按高 ASCII 番号索引）
            continue
        if code in prior_claimed or code in attempted:
            continue
        # 2027-01-02 起站方不再下发 resources 数组，主资源改在顶层 linkId（hasLink/linkType/linkPending）
        res = it.get("resources") or []
        rid = it.get("linkId") or (res[0].get("id") if isinstance(res[0], dict) else "")
        if not rid:
            continue
        cand.append({"code": code, "resourceId": rid or "", "added_at": it.get("added_at") or 0})

    # 优先级：movies 命中（新入库优先）→ ltx 里没有的新番号 → 其余（全部 added_at 倒序）
    def key(x):
        return x["added_at"] or 0
    p1 = sorted([x for x in cand if x["code"] in movies], key=key, reverse=True)
    p2 = sorted([x for x in cand if x["code"] not in movies and x["code"] not in ltx], key=key, reverse=True)
    p3 = sorted([x for x in cand if x["code"] not in movies and x["code"] in ltx], key=key, reverse=True)
    plan = p1 + p2 + p3
    print("[plan] 带 resources 作品 %d | movies 命中 %d | 新番号 %d | 其余 %d"
          % (len(cand), len(p1), len(p2), len(p3)))

    plan_path = atomic_io.record_path("claim_plan.json")
    io.open(plan_path, "w", encoding="utf-8").write(json.dumps(
        [{"code": x["code"], "resourceId": x["resourceId"]} for x in plan], ensure_ascii=False))
    print("[plan] ->", plan_path)
    if a.dry_run:
        print("[dry-run] 不调用 claim、不写盘")
        return 0

    out_path = a.out or atomic_io.record_path("claim_result.json")
    node_js = os.path.join(ROOT, "_script", "cookie", "ltx_claim.js")
    r = subprocess.run([a.node, node_js, str(a.port), plan_path, out_path, str(a.max)],
                       capture_output=True, text=True, encoding="utf-8", errors="replace")
    if r.stdout:
        print(r.stdout.rstrip())
    if r.returncode != 0:
        if r.stderr:
            print(r.stderr.rstrip())
        print("[ERR] ltx_claim.js rc=%d" % r.returncode)
        return r.returncode

    doc = json.loads(io.open(out_path, encoding="utf-8").read())
    claimed = doc.get("claimed") or []
    # 把本轮真正试过的番号写进持久「已尝试」名单（含 pending 无链接的），之后不再重跑
    today_s = time.strftime("%Y-%m-%d")
    for c0 in (doc.get("attempted") or []):
        if c0:
            attempted[c0] = today_s
    for c0 in claimed:
        if c0.get("code"):
            attempted[c0["code"]] = today_s
    if attempted:
        io.open(ATTEMPTED_PATH, "w", encoding="utf-8").write(
            json.dumps(attempted, ensure_ascii=False, sort_keys=True))
        print("[plan] 已尝试名单累计 %d 个番号 -> %s" % (len(attempted), ATTEMPTED_PATH))
    new_codes = new_links = 0
    touched = set()
    merged = ltx
    for c in claimed:
        code = (c.get("code") or "").strip()
        lk = c.get("link")
        if not code or not lk:
            continue
        cur = merged.get(code, [])
        have = {m.get("link") for m in cur}
        if lk in have:
            continue
        additions = [ltx_fetch.parse_link(lk, code)]
        touched.add(code)
        if code not in merged:
            new_codes += 1
            merged[code] = additions
        else:
            merged[code] = cur + additions
        new_links += 1
    print("[claim] 领取 %d 条；去重后新增番号 +%d，新增链接 +%d（总番号 %d / 总链接 %d）"
          % (len(claimed), new_codes, new_links, len(merged), sum(len(v) for v in merged.values())))
    if new_links == 0:
        print("[claim] 无新增链接，ltx.js 不变")
        return 0
    LTXJS = ltx_fetch.LTXJS
    if os.path.isfile(LTXJS):
        bp = atomic_io.backup_path("ltx.js")
        if os.path.exists(bp):
            bp = os.path.join(os.path.dirname(bp), "ltx_before_%s.js" % time.strftime("%H%M%S"))
        shutil.copy2(LTXJS, bp)
        print("[claim] 已备份旧 ltx.js ->", bp)
    ltx_fetch.write_ltxjs(merged)
    print("[claim] 已写 data/site/ltx.js")
    lst = atomic_io.record_path("ltx_claimed_codes.txt")
    io.open(lst, "w", encoding="utf-8").write("\n".join(sorted(touched)) + ("\n" if touched else ""))
    try:
        import build_collection_js as b
        print("[bump] ->", b.bump_refs(html_files=("index.html",)))
    except Exception as ex:           # noqa: BLE001
        print("[bump] 失败（可手动补）：", ex)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

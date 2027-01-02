# -*- coding: utf-8 -*-
"""下载影片剧照到 <dir>/assets/screenshots/{id}_{n}.{ext} (断点续传 + 下载账本)

读取 <dir>/_rawdata/details.json 的 shots 字段。
跳过规则（满足任一即跳过，不重下）:
  1) 本地文件存在且 >1KB;
  2) 文件名已记在账本 <dir>/_rawdata/shots_downloaded.json 里（以前下过, 即使文件已被移走）。
下载成功的文件会记入账本; 账本缺失时用磁盘现有文件自动补建。
想强制重下某张: 从账本 JSON 里删掉对应文件名。
用法:
  python _scripts/pipeline/05_download_shots.py                # 全量
  python _scripts/pipeline/05_download_shots.py --ids=1,2,3    # 只下指定影片的剧照
  python _scripts/pipeline/05_download_shots.py --dir=<画廊目录>
"""
import json, os, sys, time, random, threading, urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))  # -> _scripts/（common.py 所在）
from common import (gallery_dir, meta_file, shots_dir, parse_ids_arg,
                    UA, CTX, load_ledger, save_ledger)

GDIR = gallery_dir()
DETAILS = meta_file(GDIR, "details.json")
LEDGER = meta_file(GDIR, "shots_downloaded.json")
OUT = shots_dir(GDIR)
os.makedirs(OUT, exist_ok=True)

LEDGER_NOTE = ("已成功下载过的剧照文件名清单（含之后被移走的）；"
               "05_download_shots.py 命中即跳过，不再重下。想强制重下请删掉对应文件名。")


with open(DETAILS, encoding="utf-8") as f:
    details = json.load(f)

ledger = load_ledger(LEDGER)
n_before = len(ledger)
for fn in os.listdir(OUT):
    p = os.path.join(OUT, fn)
    if os.path.isfile(p) and os.path.getsize(p) > 1024:
        ledger.add(fn)
if len(ledger) != n_before:      # 账本缺失/落后时用磁盘现有文件自动补记
    save_ledger(LEDGER, ledger, LEDGER_NOTE)

only = parse_ids_arg()
if only:
    only = {str(i) for i in only}
    details = {k: v for k, v in details.items() if k in only}

jobs = []  # (url, path, filename)
moved_skipped = 0
for pid, v in details.items():
    for n, url in enumerate(v.get("shots", []), 1):
        ext = os.path.splitext(url.split("?")[0])[1] or ".jpg"
        fn = "%s_%d%s" % (pid, n, ext)
        path = os.path.join(OUT, fn)
        if os.path.exists(path) and os.path.getsize(path) > 1024:
            continue
        if fn in ledger:         # 以前下过、现已被移走: 不重下
            moved_skipped += 1
            continue
        # URL 可能含中文, 需 percent-encode
        from urllib.parse import quote, urlsplit, urlunsplit
        sp = urlsplit(url)
        url_enc = urlunsplit((sp.scheme, sp.netloc,
                              quote(sp.path), quote(sp.query, safe="=&"), ""))
        jobs.append((url_enc, path, fn))

print("shots to download: %d | skipped (moved away, in ledger): %d"
      % (len(jobs), moved_skipped), flush=True)

_lock = threading.Lock()


def record_download(fn):
    with _lock:
        if fn in ledger:
            return
        ledger.add(fn)
        save_ledger(LEDGER, ledger, LEDGER_NOTE)


def fetch(job):
    url, path, fn = job
    last = None
    for attempt in range(3):
        try:
            req = urllib.request.Request(url, headers={
                "User-Agent": UA, "Referer": "https://www.9dy.top/"})
            with urllib.request.urlopen(req, timeout=30, context=CTX) as r:
                data = r.read()
            if len(data) < 1024:
                raise RuntimeError("too small: %d" % len(data))
            with open(path, "wb") as f:
                f.write(data)
            record_download(fn)
            return True, None
        except Exception as e:
            last = e
            time.sleep(1 + attempt + random.random())
    return False, str(last)


t0 = time.time()
ok = fail = 0
errs = []
with ThreadPoolExecutor(max_workers=8) as ex:
    futs = [ex.submit(fetch, j) for j in jobs]
    for n, fut in enumerate(as_completed(futs), 1):
        good, err = fut.result()
        if good:
            ok += 1
        else:
            fail += 1
            errs.append(err)
        if n % 100 == 0:
            print("progress %d/%d ok=%d fail=%d" % (n, len(jobs), ok, fail), flush=True)

print("DONE ok=%d fail=%d elapsed=%.0fs" % (ok, fail, time.time() - t0), flush=True)
for e in errs[:20]:
    print("ERR:", e, flush=True)

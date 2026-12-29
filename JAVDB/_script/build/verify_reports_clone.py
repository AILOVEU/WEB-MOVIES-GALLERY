# -*- coding: utf-8 -*-
"""核对：克隆页去掉注入块后，是否 = 原页 + 预期改写（逐字节）。
用法：python _script/build/verify_reports_clone.py --year=2026 [--src=原页]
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
import os

import win_utf8        # noqa: F401
import reports_page as R


def expected(a, year):
    """把 transform() 里的改写规则原样重放一遍（不含注入块）。"""
    t = R.CF_RE.sub("", a)
    t = t.replace('href="/"', 'href="index.html"')
    for tag in ("favicon.ico", "apple-touch-icon.png"):
        t = t.replace('href="/%s"' % tag, 'href="%s/%s"' % (R.ORIGIN, tag))
    for kind in R.EXTERNAL_KINDS:
        t = t.replace('href="/%s/' % kind, 'href="%s/%s/' % (R.ORIGIN, kind))
    t, _n = R.localize(t, R.local_url_map(year))      # 本地图改写（只换此刻在盘的）
    k = t.find("const MOVIES_BY_TYPE = ")
    kk = t.index(";\n", k) + 2
    return t[:kk] + "window.JAVDB_RPT_MOVIES = MOVIES_BY_TYPE;\n" + t[kk:]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--year", default="2026")
    ap.add_argument("--src", default="")
    a = ap.parse_args()
    src = a.src or R.find_src(a.year) or ""
    page = os.path.join(ROOT, "reports%s.html" % a.year)
    if not (src and os.path.isfile(src) and os.path.isfile(page)):
        print("缺源页或克隆页：", src, page)
        return 2
    orig = io.open(src, encoding="utf-8", errors="ignore").read()
    clone = io.open(page, encoding="utf-8").read()
    i = clone.find("\n<!-- ===== 内置弹窗层")
    j = clone.rfind("</body>")
    core = clone[:i] + clone[j:]
    exp = expected(orig, a.year)
    print("原页 %d B / 预期改写 %d B / 克隆去注入 %d B" % (len(orig), len(exp), len(core)))
    ok = exp == core
    print("去掉注入块后逐字节等于「原页+预期改写」：", ok)
    if not ok:
        p = 0
        while p < min(len(exp), len(core)) and exp[p] == core[p]:
            p += 1
        print("首个差异 @", p)
        print("  预期:", repr(exp[max(0, p - 60):p + 90]))
        print("  实际:", repr(core[max(0, p - 60):p + 90]))
    inj = clone[i:j]
    print("注入块 %d KB" % (len(inj) // 1024))
    for probe in ("reports%s_page.js" % a.year, "reports%s.js" % a.year, "#rdMask", 'id="rdStage"', "__rdImgErr"):
        print("  注入含 %-20s : %s" % (probe, probe in inj))
    for left in ('href="/v/', 'href="/actors/'):
        print("  保留站内 %s : %d 处（交给弹窗层拦截）" % (left, core.count(left)))
    for kind in R.EXTERNAL_KINDS:
        print("  改原站 %s : %d 处" % (kind, core.count('href="%s/%s/' % (R.ORIGIN, kind))))
    print("  残留 href=\"/\" : %d" % core.count('href="/"'))
    print("  残留 challenge-platform : %d" % core.count("challenge-platform"))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())

"""Route check for the React portal (briefs/react-portal.md finish line 4).

Opens every route at 1440 and 390 against a running Worker that serves portal/web/dist with the sample loaded, and
asserts: 0 console errors, no horizontal scroll at 390, no app text under 14px or faint grey at 1440 (type_floor.js), no jargon on the first screen at 1440 and 390 (jargon_check.js),
the sample's headline numbers, legacy *.html redirects, and
that API paths still reach the Worker (run_worker_first). Screenshots go to --out.

    python -I portal/web/scripts/routes_check.py --base http://127.0.0.1:8811 --out .runs/routes
Exit 0 only when every check passes.
"""
import argparse, json, re, sys, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright

ap = argparse.ArgumentParser()
ap.add_argument("--base", default="http://127.0.0.1:8811")
ap.add_argument("--out", type=Path, default=Path(".runs/routes"))
a = ap.parse_args()
B = a.base.rstrip("/")
a.out.mkdir(parents=True, exist_ok=True)
api = lambda p: json.load(urllib.request.urlopen(f"{B}/v1/workspaces/sample{p}"))
TRACE = api("/traces?project=reinvent-2026&page_size=1")["items"][0]["id"]

# route, text the page must show once drawn (regex), which widths
ROUTES = [
    ("/", r"Plumb"), ("/signin", r"Sign in with email"),
    ("/audit?project=reinvent-2026", r"105 leads.*about\s+11 meetings"),
    ("/audit?project=kubecon-2026", r"Top fix|No lead here|Biggest"),
    ("/projects?project=reinvent-2026", r"140 leads"),
    ("/traces?project=reinvent-2026", r"of 140"), ("/traces?project=kubecon-2026", r"of 60"), ("/traces?project=inbound-selfserve", r"of 42"),
    (f"/traces/{TRACE}?project=reinvent-2026", r"spans"),
    ("/evaluators", r"Evaluators"), ("/evaluators?name=followup_24h", r"Pass rate per version"), ("/evaluators?view=context", r"Context docs"),
    ("/evaluators/new", r"evaluator"), ("/monitors", r"Alerts\s*23"), ("/datasets", r"Datasets"), ("/experiments", r"Experiments"),
    ("/annotation", r"32\s*pending"), ("/playground", r"Playground"), ("/settings", r"Settings|Workspace"),
]
LEGACY = [("/audit.html?project=kubecon-2026", "/audit?project=kubecon-2026"), (f"/trace.html?id={TRACE}&project=reinvent-2026", f"/traces/{TRACE}?project=reinvent-2026"),
          ("/index.html?project=kubecon-2026", "/projects?project=kubecon-2026"), ("/new-evaluator.html", "/evaluators/new"), ("/monitors.html#alerts", "/monitors#alerts")]
fails, rows = [], []
TYPE_FLOOR = (Path(__file__).parent / "type_floor.js").read_text(encoding="utf8")
TYPE_FLOOR = TYPE_FLOOR[TYPE_FLOOR.index("() =>"):]  # the function expression after the header comment
JARGON = (Path(__file__).parent / "jargon_check.js").read_text(encoding="utf8")
JARGON = JARGON[JARGON.index("() =>"):]

def check_api():
    try:
        urllib.request.urlopen(f"{B}/v1/workspaces/sample/no-such-path")
        fails.append("API 404 path answered 200")
    except urllib.error.HTTPError as e:
        ct = e.headers.get("content-type", "")
        if "json" not in ct: fails.append(f"/v1 unknown path served {ct}, not the Worker's problem JSON")
    html = urllib.request.urlopen(f"{B}/traces/{TRACE}").read().decode()
    if '<div id="root">' not in html: fails.append("deep route did not get index.html (SPA fallback)")

with sync_playwright() as p:
    # The installed Python playwright may pin an older Chromium build than the one on disk; use whichever exists.
    exe = next(iter(sorted(Path.home().glob("AppData/Local/ms-playwright/chromium-*/chrome-win64/chrome.exe"))), None)
    br = p.chromium.launch(**({"executable_path": str(exe)} if exe else {}))
    check_api()
    for w, h in [(1440, 900), (390, 844)]:
        ctx = br.new_context(viewport={"width": w, "height": h})
        pg = ctx.new_page()
        errs = []
        pg.on("console", lambda m: m.type == "error" and errs.append(m.text))
        pg.on("pageerror", lambda e: errs.append(str(e)))
        for path, want in ROUTES:
            errs.clear()
            pg.goto(B + path, wait_until="networkidle")
            try:
                pg.wait_for_function("re => new RegExp(re, 's').test(document.body.innerText)", arg=want, timeout=15000)
                ok_text = True
            except Exception:
                ok_text = False
            pg.wait_for_timeout(400)
            sw = pg.evaluate("document.documentElement.scrollWidth"); iw = pg.evaluate("innerWidth")
            name = re.sub(r"[^\w-]+", "_", path.strip("/") or "home")[:60]
            pg.screenshot(path=str(a.out / f"{name}-{w}.png"), full_page=False)
            bad = []
            if not ok_text: bad.append(f"missing /{want}/")
            if errs: bad.append(f"console errors: {errs[:3]}")
            if w == 390 and sw > iw: bad.append(f"horizontal scroll {sw}>{iw}")
            pg.evaluate("scrollTo(0, 0)")
            jc = pg.evaluate(JARGON)  # every route, both widths: the first screen in a GTM person's words
            if jc["hits"]: bad.append(f"jargon on the first screen: {jc['hits'][:3]}")
            if w == 1440 and path != "/":  # app pages: 14px floor outside badges, grey text >= 7:1 on white
                tf = pg.evaluate(TYPE_FLOOR)
                if tf["small"]: bad.append(f"text under 14px: {tf['small'][:3]}")
                if tf["faint"]: bad.append(f"grey under 7:1: {tf['faint'][:3]}")
            rows.append((w, path, "ok" if not bad else "; ".join(bad)))
            if bad: fails.append(f"{w} {path}: {'; '.join(bad)}")
        if w == 1440:
            for old, new in LEGACY:
                pg.goto(B + old, wait_until="networkidle")
                got = pg.url[len(B):]
                if got != new: fails.append(f"legacy {old} -> {got}, want {new}")
                rows.append((w, old, "ok" if got == new else f"-> {got}"))
        ctx.close()
    # Reduced motion: a route change and a first paint must move nothing (opacity may still fade).
    ctx = br.new_context(viewport={"width": 1440, "height": 900}, reduced_motion="reduce")
    pg = ctx.new_page()
    pg.goto(B + "/audit?project=reinvent-2026", wait_until="networkidle")
    pg.click("nav.mainnav a[href^='/traces']")
    moved = pg.evaluate("""() => new Promise((res) => { const seen = []; const t0 = performance.now();
      const tick = () => { document.querySelectorAll('main *').forEach((el) => { const m = getComputedStyle(el).transform;
        if (m !== 'none' && !/matrix\\(1, 0, 0, 1, 0, 0\\)/.test(m) && el.closest('[style*="transform"]')) seen.push(m); });
        performance.now() - t0 < 600 ? requestAnimationFrame(tick) : res(seen.slice(0, 3)); }; tick(); })""")
    rows.append(("rm", "/audit -> /traces", "ok" if not moved else f"moved: {moved}"))
    if moved: fails.append(f"reduced motion: elements moved {moved}")
    ctx.close()
    br.close()

for r in rows: print(*r, sep="  ")
print(f"\n{len(rows)} checks, {len(fails)} failed")
for f in fails: print("FAIL", f)
sys.exit(1 if fails else 0)

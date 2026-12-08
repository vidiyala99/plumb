// The app shell (top bar, nav counts, meta) and the small pieces every page uses: useLoad, Problem, Skel, Html,
// Chart, Limits, Time. Pages render inside <AppShell> through the route table (routes.tsx).
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Link, Outlet, useLocation, useNavigate } from "react-router-dom";
import { api, settings, onSample, ApiError } from "./lib/api.js";
import { setNow, setGo, exact, rel, project } from "./lib/ui.js";
import { PageTransition } from "./motion";

export type Meta = { now: string; limits: string[]; [k: string]: unknown };
const MetaCtx = createContext<Meta | null>(null);
export const useMeta = () => useContext(MetaCtx);

// Same-origin <a> clicks (JSX or string-built HTML from lib/) become router navigations, so the whole portal is one
// page load. API paths, new tabs, downloads, modified clicks and same-page hash jumps keep the browser default.
export function useLinkRouting() {
  const navigate = useNavigate();
  useEffect(() => {
    setGo((u: string) => navigate(u));
    const onClick = (e: MouseEvent) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = (e.target as Element).closest?.("a[href]") as HTMLAnchorElement | null;
      if (!a || a.target || a.hasAttribute("download") || a.origin !== location.origin) return;
      if (/^\/(v1|oauth|webhooks|cdn-cgi)\//.test(a.pathname)) return;
      if (a.pathname === location.pathname && a.search === location.search && a.hash) return;
      e.preventDefault();
      navigate(a.pathname + a.search + a.hash);
    };
    document.addEventListener("click", onClick);
    return () => document.removeEventListener("click", onClick);
  }, [navigate]);
}

// Data for a screen. Re-runs when deps change and keeps the previous data while it does (no flash on a filter
// change). A stale answer (deps changed again meanwhile) is dropped.
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]) {
  const [state, set] = useState<{ data?: T; error?: unknown; loading: boolean }>({ loading: true });
  const run = useRef(0);
  const reload = () => {
    const n = ++run.current;
    set((s) => ({ ...s, loading: true }));
    fn().then((data) => n === run.current && set({ data, loading: false }), (error) => n === run.current && set({ error, loading: false }));
  };
  useEffect(reload, deps); // eslint-disable-line react-hooks/exhaustive-deps
  return { ...state, reload, setData: (data: T) => set({ data, loading: false }) };
}
// Default deps for a page: its URL (path and query).
export const useUrlKey = () => { const l = useLocation(); return l.pathname + l.search; };

export const Skel = () => <div className="skel" aria-busy="true" aria-label="Loading"><i></i><i></i><i></i></div>;

// The old fail(): what failed, and the way out.
export function Problem({ error }: { error: unknown }) {
  const s = settings(), e = error as ApiError & Error;
  const api = e instanceof ApiError;
  useEffect(() => { if (!api) console.warn(error); }, [error, api]);
  // Signed out (or a wrong password): say so in her words, never the raw 401 or a workspace name she did not pick.
  if (api && e.status === 401) return (
    <section className="sheet problem" role="alert">
      <h1>Sign in to see your data</h1>
      <p>Open the sign-in link from your Plumb setup in this browser, or paste your Plumb password in Settings.</p>
      <Link className="btn primary" to="/settings">Open Settings</Link>
    </section>
  );
  return (
    <section className="sheet problem" role="alert">
      <h1>{api ? `${e.title}${e.status ? ` (${e.status})` : ""}` : "This screen failed to draw"}</h1>
      <p>{e.detail || e.message}</p>
      <p className="note">API {s.base}, workspace <span className="mono">{s.ws}</span></p>
      {api && (e.status === 401 || e.status === 0)
        ? <Link className="btn primary" to="/settings">Open Settings</Link>
        : <a className="btn" href={location.href} onClick={(ev) => { ev.preventDefault(); location.reload(); }}>Try again</a>}
    </section>
  );
}

// String HTML from the ported libs (charts, pager, grade). Everything else is JSX.
export function Html({ html, as = "div", className, ...rest }: { html: string; as?: "div" | "span" | "p" | "section"; className?: string; id?: string }) {
  const T = as;
  return <T className={className} {...rest} dangerouslySetInnerHTML={{ __html: html }} />;
}

// A chart drawn at its slot's measured width (SVG text stays at 12px) and redrawn when that width changes.
export function Chart({ draw, className }: { draw: (w: number) => string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current!;
    const key = () => Math.floor(el.clientWidth);
    setW(key());
    let t: ReturnType<typeof setTimeout>;
    const ro = new ResizeObserver(() => { clearTimeout(t); t = setTimeout(() => setW(key()), 80); });
    ro.observe(el);
    return () => { ro.disconnect(); clearTimeout(t); };
  }, []);
  return <div ref={ref} className={className} dangerouslySetInnerHTML={{ __html: w ? draw(w) : "" }} />;
}

// The API's notes describe the sample workspace (its fictional data, its stub judge, its connect date): demo only.
export function Limits({ i = [0] }: { i?: number[] }) {
  const m = useMeta();
  return m && onSample() ? <p className="note foot">{i.map((k) => m.limits[k] || "").join(" ")}</p> : null;
}

export const Time = ({ iso }: { iso: string }) => <time dateTime={iso} title={exact(iso)}>{rel(iso)}</time>;

// Nav approved by the owner 23:05 (briefs/page-audit-2026-12-07.md); Settings sits top-right.
const NAV: [string, string][] = [
  ["Overview", "/overview"], ["Sources", "/sources"], ["Incidents", "/incidents"], ["Opportunities", "/opportunities"],
  ["Accounts", "/traces"], ["Experiments", "/experiments"], ["Evaluators", "/evaluators"],
];
const Mark = () => (
  <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M2 3 L7 8 L11 8 L16 15" fill="none" stroke="#c3341b" strokeWidth="2.5" /><path d="M2 3 L9 3 L16 9" fill="none" stroke="#eef1ec" strokeWidth="1.5" /></svg>
);

// The app: top bar, then the page once the server clock (meta) is in, since times and ages read it. Settings draws
// without meta, so a wrong base URL or token can be fixed there.
export function AppShell() {
  useLinkRouting();
  const { pathname, search } = useLocation();
  const ws = settings().ws, token = settings().token;
  const meta = useLoad(async () => { const m = await api.meta(); setNow(m.now); return m as Meta; }, [ws, token]);
  const [n, setN] = useState<Record<string, number>>({});
  useEffect(() => {
    api.evaluators({ page_size: 1 }).then((e) => setN({ Evaluators: e.total }), () => {});
  }, [ws, token]);
  const top = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const el = top.current!;
    const ro = new ResizeObserver(() => document.documentElement.style.setProperty("--top", el.offsetHeight + "px"));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // On phones the tabs are one sideways-scrolling row: keep the current tab in view after each route change.
  const navRef = useRef<HTMLElement>(null);
  // Re-run once counts arrive, the web font swaps in, or the strip resizes (desktop to phone): all move the tabs. Rects,
  // not offsetLeft, since the strip is not the tabs' offsetParent. Scrolls only the strip, never the page. The fade
  // (--fl / --fr) sits only on a side that hides tabs.
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const fade = () => { nav.style.setProperty("--fl", nav.scrollLeft > 1 ? "32px" : "0px");
      nav.style.setProperty("--fr", nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 1 ? "32px" : "0px"); };
    const show = () => { const cur = nav.querySelector<HTMLElement>('[aria-current="page"]');
      if (cur && nav.scrollWidth > nav.clientWidth) { const a = nav.getBoundingClientRect(), b = cur.getBoundingClientRect();
        nav.scrollLeft += b.left + b.width / 2 - (a.left + a.width / 2); }
      fade(); };
    show(); document.fonts?.ready.then(show);
    const ro = new ResizeObserver(show); ro.observe(nav);
    nav.addEventListener("scroll", fade, { passive: true });
    return () => { ro.disconnect(); nav.removeEventListener("scroll", fade); };
  }, [pathname, n]);
  const proj = new URLSearchParams(search).get("project") || project();
  const q = proj ? `?project=${encodeURIComponent(proj)}` : "";
  const on = (h: string) => pathname === h || pathname.startsWith(h + "/");
  const isSettings = pathname === "/settings";
  const sample = onSample() && !!meta.data;
  const page = isSettings ? <Outlet /> : meta.error && !meta.data ? <Problem error={meta.error} /> : meta.data ? <Outlet /> : <Skel />;
  return (
    <MetaCtx.Provider value={meta.data ?? null}>
      <a className="skip" href="#main">Skip to content</a>
      <header className="top" ref={top}><div className="row">
        <Link className="brand" to="/" title="Plumb home"><Mark /><span>Plumb</span></Link>
        <nav aria-label="Main" className="mainnav" ref={navRef}>{NAV.map(([l, h]) => (
          <Link key={l} to={h === "/overview" ? h : h + q} aria-current={on(h) ? "page" : undefined}>{l} <span className="n">{n[l] ?? ""}</span></Link>
        ))}
        </nav>
        {sample && <Link className="demo" to="/sources" title={meta.data!.limits[0]}><span><b>Demo</b><span className="hide-s"> (sample data)</span></span><span className="go">Connect your data</span></Link>}
        <div className="act">
          {!token && <Link className="btn" to="/signin">Sign in</Link>}
          <Link className="btn ghost" to={"/settings" + q} aria-current={isSettings ? "page" : undefined}>Settings</Link>
        </div>
      </div></header>
      <main id="main"><PageTransition>{page}</PageTransition></main>
    </MetaCtx.Provider>
  );
}

// Routes outside the app bar (home, sign-in) still need SPA links.
export function Bare({ children }: { children?: ReactNode }) { useLinkRouting(); return <>{children ?? <Outlet />}</>; }


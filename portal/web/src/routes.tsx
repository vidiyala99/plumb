// The one route table. Page files are owned one each (briefs/react-style.md); only this file registers them.
import { Navigate, useLocation, type RouteObject } from "react-router-dom";
import { AppShell, Bare } from "./shell";
import Home from "./pages/Home";
import Signin from "./pages/Signin";
import Settings from "./pages/Settings";
import Sources from "./pages/Sources";
import Traces from "./pages/Traces";
import Trace from "./pages/Trace";
import Evaluators from "./pages/Evaluators";
import NewEvaluator from "./pages/NewEvaluator";
import Experiments from "./pages/Experiments";
import Playground from "./pages/Playground";
import Overview from "./pages/Overview";
import Incidents from "./pages/Incidents";
import Opportunities from "./pages/Opportunities";
import Sends from "./pages/Sends";

// Old vanilla pages (portal/app/*.html) and their ?/# deep links: send each to its route, query and hash kept.
export function legacy(pathname: string, search: string, hash: string): string | null {
  const m = pathname.match(/^\/(?:([\w-]+)\.html)?$/);
  if (!m || (!m[1] && pathname !== "/")) return null;
  const page = m[1], p = new URLSearchParams(search);
  const to = (path: string) => path + (p.toString() ? "?" + p : "") + hash;
  if (!page) return null;
  if (page === "index") return to("/overview");
  if (page === "trace") { const id = p.get("id"); p.delete("id"); return id ? to(`/traces/${encodeURIComponent(id)}`) : to("/traces"); }
  if (page === "new-evaluator") return to("/evaluators/new");
  if (/^audit(-[abc]|-rollouts)?$/.test(page)) return to("/opportunities");
  if (["traces", "evaluators", "monitors", "datasets", "experiments", "annotation", "playground", "settings", "signin"].includes(page)) return to("/" + page);
  return null;
}

function NotFound() {
  const { pathname, search, hash } = useLocation();
  const to = legacy(pathname, search, hash);
  if (to) return <Navigate to={to} replace />;
  return <section className="sheet problem" role="alert"><h1>No page at {pathname}</h1><p><a href="/overview">Open the Overview</a> or <a href="/">go home</a>.</p></section>;
}

// A page that throws keeps the nav and offers a way on, never a stack trace (the 12-08 Overview crash).
function PageError() {
  const { pathname } = useLocation();
  return <section className="sheet problem" role="alert"><h1>This page could not load</h1><p>Something in its data did not read right. <a href={pathname}>Try again</a> or <a href="/overview">open the Overview</a>.</p></section>;
}

// Old pages replaced by the IA v2 ones (briefs/ia-v2.md): same query and hash, no 404.
function Moved({ to }: { to: string }) {
  const { search, hash } = useLocation();
  return <Navigate to={to + search + hash} replace />;
}

// The asset server answers /index.html with a redirect to /, so an old index.html?project=X link lands here.
function Root() {
  const { search, hash } = useLocation();
  return new URLSearchParams(search).has("project") ? <Navigate to={"/overview" + search + hash} replace /> : <Home />;
}

export const routes: RouteObject[] = [
  { element: <Bare />, errorElement: <PageError />, children: [
    { path: "/", element: <Root /> },
    { path: "/signin", element: <Signin /> },
  ] },
  { element: <AppShell />, children: [{ errorElement: <PageError />, children: [
    { path: "/overview", element: <Overview /> },
    { path: "/sources", element: <Sources /> },
    { path: "/incidents", element: <Incidents /> },
    { path: "/opportunities", element: <Opportunities /> },
    { path: "/audit", element: <Moved to="/opportunities" /> },
    { path: "/monitors", element: <Moved to="/incidents" /> },
    { path: "/projects", element: <Moved to="/overview" /> },
    { path: "/accounts", element: <Moved to="/traces" /> }, // the nav says Accounts; the page lives at /traces
    { path: "/traces", element: <Traces /> },
    { path: "/channels/:channel", element: <Sends /> },
    { path: "/channels/:channel/sends", element: <Sends /> },
    { path: "/traces/:id", element: <Trace /> },
    { path: "/evaluators", element: <Evaluators /> },
    { path: "/evaluators/new", element: <NewEvaluator /> },
    { path: "/datasets", element: <Navigate to="/evaluators?view=labels" replace /> },
    { path: "/experiments", element: <Experiments /> },
    { path: "/annotation", element: <Navigate to="/evaluators?review=all" replace /> },
    { path: "/playground", element: <Playground /> },
    { path: "/settings", element: <Settings /> },
    { path: "*", element: <NotFound /> },
  ] }] },
];

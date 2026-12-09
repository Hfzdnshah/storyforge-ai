import { Series } from "./Series";
import { Styles } from "./Styles";
import { useCallback, useEffect, useState } from "react";
import { Studio } from "./Studio";
import { Creator } from "./Creator";
import { Dashboard } from "./Dashboard";
import { Engines } from "./Engines";
import { LogPanel, NotifyProvider, useLog } from "./notify";

/** Tiny path router: /, /creator[/:projectId], /studio[/:workflowId]. The API serves index.html for these paths. */
export interface Route { view: "dashboard" | "creator" | "studio" | "engines" | "series" | "styles"; id?: string }
const parse = (p: string): Route => { const m = /^\/(studio|creator|engines|series|styles)(?:\/([^/]+))?/.exec(p); return m ? { view: m[1] as Route["view"], id: m[2] } : { view: "dashboard" }; };
const path = (view: Route["view"], id?: string) => (view === "dashboard" ? "/" : `/${view}${id ? `/${id}` : ""}`);

const ITEMS: { view: Route["view"]; label: string; glyph: string; hint: string }[] = [
  { view: "dashboard", label: "Dashboard", glyph: "▦", hint: "All projects and what needs you" },
  { view: "creator", label: "Creator Studio", glyph: "▶", hint: "Make a video step by step" },
  { view: "series", label: "Series", glyph: "☰", hint: "Series bible and batch of episodes" },
  { view: "styles", label: "Styles", glyph: "◐", hint: "Make your own caption look from a built-in style" },
  { view: "studio", label: "Node Studio", glyph: "⬡", hint: "Edit the production graph" },
  { view: "engines", label: "Engines", glyph: "⚙", hint: "ComfyUI, Ollama, voice: status and settings" },
];

function Shell() {
  const [route, setRoute] = useState<Route>(() => parse(location.pathname));
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("sf.sidebar") === "1");
  const [logOpen, setLogOpen] = useState(false);
  const log = useLog(); const errors = log.filter(l => l.level === "error").length;
  useEffect(() => { const f = () => setRoute(parse(location.pathname)); window.addEventListener("popstate", f); return () => window.removeEventListener("popstate", f); }, []);
  const nav = useCallback((view: Route["view"], id?: string) => { const p = path(view, id); if (p !== location.pathname) history.pushState({}, "", p); setRoute({ view, id }); }, []);
  const toggle = () => setCollapsed(c => { localStorage.setItem("sf.sidebar", c ? "0" : "1"); return !c; });
  return (
    <div className={`app ${collapsed ? "collapsed" : ""}`}>
      <nav className="sidebar" aria-label="Main">
        <div className="row side-top"><span className="brand">{collapsed ? "SF" : "STORYFORGE"}</span></div>
        {ITEMS.map(i => (
          <button key={i.view} className={`navitem ${route.view === i.view ? "active" : ""}`} title={i.hint} aria-current={route.view === i.view ? "page" : undefined} onClick={() => nav(i.view)} data-testid={`nav-${i.view}`}>
            <span className="glyph" aria-hidden>{i.glyph}</span><span className="lab">{i.label}</span>
          </button>
        ))}
        <span className="grow" />
        <button className="navitem" onClick={() => setLogOpen(o => !o)} aria-pressed={logOpen} title="Technical diagnostics" data-testid="nav-log">
          <span className="glyph" aria-hidden>≣</span><span className="lab">Log</span>{errors > 0 && <span className="count" aria-label={`${errors} errors`}>{errors}</span>}
        </button>
        <button className="navitem" onClick={toggle} aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"} aria-expanded={!collapsed} data-testid="sidebar-toggle">
          <span className="glyph" aria-hidden>{collapsed ? "»" : "«"}</span><span className="lab">Collapse</span>
        </button>
      </nav>
      <div className="workarea">
        <div className="main">
          {route.view === "dashboard" ? <Dashboard nav={nav} /> : route.view === "creator" ? <Creator projectId={route.id} nav={nav} /> : route.view === "engines" ? <Engines /> : route.view === "series" ? <Series id={route.id} nav={nav} /> : route.view === "styles" ? <Styles /> : <Studio workflowId={route.id} nav={nav} />}
        </div>
        {logOpen && <LogPanel onClose={() => setLogOpen(false)} />}
      </div>
    </div>
  );
}
export const App = () => <NotifyProvider><Shell /></NotifyProvider>;
export type Nav = (view: Route["view"], id?: string) => void;

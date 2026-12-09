import { useCallback, useEffect, useState } from "react";
import { Studio } from "./Studio";
import { Creator } from "./Creator";

/** Tiny path router: /creator[/:projectId], /studio[/:workflowId]. The API serves index.html for these paths. */
export interface Route { view: "creator" | "studio"; id?: string }
const parse = (p: string): Route => { const m = /^\/(studio|creator)(?:\/([^/]+))?/.exec(p); return m ? { view: m[1] as Route["view"], id: m[2] } : { view: "creator" }; };

export function App() {
  const [route, setRoute] = useState<Route>(() => parse(location.pathname));
  useEffect(() => { const f = () => setRoute(parse(location.pathname)); window.addEventListener("popstate", f); return () => window.removeEventListener("popstate", f); }, []);
  const nav = useCallback((view: Route["view"], id?: string) => { const p = `/${view}${id ? `/${id}` : ""}`; if (p !== location.pathname) history.pushState({}, "", p); setRoute({ view, id }); }, []);
  return (
    <div className="app">
      <nav className="topnav" aria-label="Main">
        <span className="brand">STORYFORGE</span>
        <button className={`tab ${route.view === "creator" ? "active" : ""}`} onClick={() => nav("creator")}>Creator Mode</button>
        <button className={`tab ${route.view === "studio" ? "active" : ""}`} onClick={() => nav("studio")}>Node Studio</button>
      </nav>
      <div className="main">
        {route.view === "creator" ? <Creator projectId={route.id} nav={nav} /> : <Studio workflowId={route.id} nav={nav} />}
      </div>
    </div>
  );
}
export type Nav = (view: Route["view"], id?: string) => void;

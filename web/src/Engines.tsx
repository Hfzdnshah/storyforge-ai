import { useCallback, useEffect, useState } from "react";
import { api, type EngineSettings, type ProviderStatus } from "./api";
import { Badge } from "./shared";
import { useNotify } from "./notify";

const STATE: Record<ProviderStatus["state"], { label: string; badge: string }> = { ready: { label: "Ready", badge: "succeeded" }, needs_setup: { label: "Needs setup", badge: "waiting_approval" }, unavailable: { label: "Not running", badge: "failed" } };

/** Engine settings and capability report. Everything here is local and free; paid cloud nodes are blocked, not offered. */
export function Engines() {
  const { fail, ok } = useNotify();
  const [list, setList] = useState<ProviderStatus[] | null>(null); const [set, setSet] = useState<EngineSettings | null>(null); const [busy, setBusy] = useState(false);
  const load = useCallback(async () => { setBusy(true); try { const r = await api.providers(); setList(r.providers); setSet(s => s ?? r.settings); } catch (e) { fail(e, "engines"); } finally { setBusy(false); } }, [fail]);
  useEffect(() => { load(); }, [load]);
  const save = async (which: "comfy" | "ollama") => { if (!set) return; try { await api.saveProviders({ [which]: set[which] }); ok("Saved"); await load(); } catch (e) { fail(e, "engines-save"); } };
  return (
    <div className="dash" data-testid="engines">
      <header className="row dash-head"><h1>Engines</h1><span className="badge succeeded" title="All engines run on your computer. Paid cloud API nodes are blocked.">100% free and local</span><span className="grow" /><button onClick={load} disabled={busy} data-testid="engines-refresh">{busy ? "Checking…" : "Test connections"}</button></header>
      <p className="muted" style={{ maxWidth: 720 }}>StoryForge works without any of these: the built-in look and offline script need only FFmpeg. Add ComfyUI for AI images and Ollama for AI-written scripts to improve quality. Neither costs anything to run, but check each model's licence before you publish commercially.</p>
      <div className="cards">
        {list?.map(p => (
          <section key={p.id} className="card" data-testid={`engine-${p.id}`} data-state={p.state}>
            <div className="row"><h3 className="grow" style={{ margin: 0 }}>{p.name}</h3><Badge status={STATE[p.state].badge}>{STATE[p.state].label}</Badge></div>
            <div className="muted" style={{ margin: "4px 0 8px" }}>{p.role}</div>
            <div>{p.detail}</div>
            {p.hint && <div className="muted" style={{ marginTop: 6 }}>{p.hint}</div>}
            {set && (p.id === "comfyui" || p.id === "ollama") && (() => { const k = p.id === "comfyui" ? "comfy" : "ollama"; return (
              <div style={{ marginTop: 10 }}>
                <label className="field"><span>Address</span><input aria-label={`${p.name} address`} value={set[k].url} onChange={e => setSet({ ...set, [k]: { ...set[k], url: e.target.value } })} /></label>
                <label className="field"><span>{p.id === "comfyui" ? "Default image model" : "Default script model"}</span>
                  <select aria-label={`${p.name} model`} value={set[k].model} onChange={e => setSet({ ...set, [k]: { ...set[k], model: e.target.value } })}><option value="">(choose when creating)</option>{(p.models ?? []).map(m => <option key={m} value={m}>{m}</option>)}</select></label>
                <button onClick={() => save(k)} data-testid={`save-${k}`}>Save</button>
              </div>); })()}
            <details style={{ marginTop: 10 }}><summary className="muted">What it can do</summary><table className="t"><tbody>{Object.entries(p.capabilities).map(([k, v]) => <tr key={k}><td className="muted">{k}</td><td>{String(v)}</td></tr>)}</tbody></table></details>
          </section>))}
      </div>
    </div>
  );
}

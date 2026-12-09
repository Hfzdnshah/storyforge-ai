import { useEffect, useMemo, useState } from "react";
import { api, type CreatorProject } from "./api";
import { Badge } from "./shared";
import { useNotify } from "./notify";
import type { Nav } from "./App";

const isDoneS = (s?: string) => s === "succeeded" || s === "cached";
const GATE_NODES = ["approve_script", "approve_look", "approve_preview", "approve_export"];
interface Card { projectId: string; name: string; revision: number; updatedAt: number; customized: boolean; p?: CreatorProject }

/** Steps of the production pipeline completed (approved gates) out of four. */
export function progressOf(p?: CreatorProject): { done: number; waiting?: string; status: string } {
  const run = p?.latestRun; if (!run) return { done: 0, status: "not started" };
  const nodes = new Map((run.nodes ?? []).map(n => [n.nodeId, n.status]));
  const done = GATE_NODES.filter(g => isDoneS(nodes.get(g))).length;
  const waiting = p!.pendingApprovals[0]?.nodeId;
  return { done, waiting, status: run.status };
}
const ago = (t: number) => { const s = Math.max(0, (Date.now() - t) / 1000); return s < 90 ? "just now" : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };

export function Dashboard({ nav }: { nav: Nav }) {
  const { fail } = useNotify();
  const [cards, setCards] = useState<Card[] | null>(null);
  const [health, setHealth] = useState<any>(null); const [q, setQ] = useState("");
  useEffect(() => {
    let live = true;
    const load = async () => {
      try {
        const ws = (await api.workflows()).filter(w => w.creatorProjectId).sort((a, b) => b.updatedAt - a.updatedAt);
        const full = await Promise.all(ws.map(async w => ({ projectId: w.creatorProjectId!, name: w.name, revision: w.revision, updatedAt: w.updatedAt, customized: w.customized, p: await api.creator(w.creatorProjectId!).catch(() => undefined) })));
        if (live) setCards(full);
      } catch (e) { if (live) { fail(e, "dashboard"); setCards([]); } }
    };
    load(); const t = setInterval(load, 4000);
    api.health().then(h => live && setHealth(h)).catch(() => live && setHealth({ ok: false }));
    return () => { live = false; clearInterval(t); };
  }, [fail]);
  const shown = useMemo(() => (cards ?? []).filter(c => c.name.toLowerCase().includes(q.toLowerCase())), [cards, q]);
  const attention = (cards ?? []).filter(c => progressOf(c.p).waiting);
  const running = (cards ?? []).filter(c => ["running", "queued"].includes(progressOf(c.p).status));

  return (
    <div className="dash" data-testid="dashboard">
      <header className="row dash-head">
        <h1>Production dashboard</h1><span className="grow" />
        <input className="search" aria-label="Search projects" placeholder="Search projects" value={q} onChange={e => setQ(e.target.value)} />
        <button className="primary" onClick={() => nav("creator")} data-testid="dash-new">New video</button>
      </header>
      <div className="stats">
        <div className="stat"><div className="lbl">Projects</div><b>{cards?.length ?? "…"}</b></div>
        <div className="stat"><div className="lbl">Need your review</div><b className={attention.length ? "amber" : ""}>{cards ? attention.length : "…"}</b></div>
        <div className="stat"><div className="lbl">Rendering now</div><b>{cards ? running.length : "…"}</b></div>
        <div className="stat"><div className="lbl">Engine</div><b className={health?.ok ? "okc" : health ? "badc" : ""}>{health ? (health.ok ? "Ready" : "Offline") : "…"}</b>
          {health?.ok && <div className="muted">FFmpeg {health.ffmpeg?.ok === false ? "missing" : "found"} · queue {health.queue?.depth ?? 0}</div>}</div>
      </div>
      {attention.length > 0 && <div className="banner warn attn" role="status">{attention.length} project{attention.length > 1 ? "s are" : " is"} waiting for your approval: {attention.map(c => <a key={c.projectId} href={`/creator/${c.projectId}`} onClick={e => { e.preventDefault(); nav("creator", c.projectId); }}>{c.name}</a>).reduce<React.ReactNode[]>((a, x, i) => (i ? [...a, ", ", x] : [x]), [])}</div>}
      {cards && cards.length === 0 && <div className="empty"><h2>No videos yet</h2><p className="muted">Describe an idea and StoryForge will draft a script, storyboard, preview and final render, pausing for your approval at each step.</p><button className="primary" onClick={() => nav("creator")}>Create your first video</button></div>}
      <div className="cards">
        {shown.map(c => { const pr = progressOf(c.p); return (
          <button key={c.projectId} className="pcard" onClick={() => nav("creator", c.projectId)} data-testid="project-card">
            <div className="row"><b className="grow ell">{c.name}</b><Badge status={pr.waiting ? "waiting_approval" : pr.status === "not started" ? "queued" : pr.status}>{pr.waiting ? "needs review" : pr.status === "not started" ? "not started" : undefined}</Badge></div>
            <div className="steps" aria-label={`${pr.done} of 4 steps approved`}>{GATE_NODES.map((g, i) => <i key={g} className={i < pr.done ? "on" : i === pr.done && pr.waiting ? "wait" : ""} />)}</div>
            <div className="muted">{pr.done}/4 approved · rev {c.revision}{c.customized ? " · customized" : ""} · {ago(c.updatedAt)}</div>
          </button>); })}
      </div>
      {cards && cards.length > 0 && shown.length === 0 && <div className="muted">No project matches “{q}”.</div>}
    </div>
  );
}

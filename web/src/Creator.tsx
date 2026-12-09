import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError, api, errMsg, type PlatformFitApi, type ProviderStatus, type AssetRef, type CreatorProject, type NodeDetail, type NodeRunView, type StyleInfo, type WorkflowSummary } from "./api";
import { AssetView, Badge } from "./shared";
import type { Nav } from "./App";
import { Splitter, usePanelSize } from "./Panels";
import { explain, useNotify } from "./notify";
import { AudioProps, EditorBar, SceneProps, Storyboard, Timeline, useSceneDraft, type SceneDraftApi } from "./Editor";

const GATES = [
  { node: "approve_script", title: "1. Script", blurb: "Narration and scene beats" },
  { node: "approve_look", title: "2. Look", blurb: "Storyboard frames in the chosen style" },
  { node: "approve_preview", title: "3. Preview", blurb: "Opening cut with sound bed" },
  { node: "approve_export", title: "4. Export", blurb: "Final render and QA report" },
] as const;
/** A node that was replayed from cache counts as done: its approval is still valid for identical inputs. */
export const isDone = (s?: string) => s === "succeeded" || s === "cached";
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
const short = (h?: string) => (h ? h.slice(0, 12) : "");

export function Creator({ projectId, nav }: { projectId?: string; nav: Nav }) {
  const [styles, setStyles] = useState<StyleInfo[]>([]);
  const [projects, setProjects] = useState<WorkflowSummary[]>([]);
  const [form, setForm] = useState({ title: "", idea: "", language: "en", durationSeconds: 15, styleId: "SF01", draft: false, scriptEngine: "offline", visuals: "procedural", voice: "none", rec: null as null | { file: string; durationSec: number; name: string }, model: "", character: "" });
  const [engines, setEngines] = useState<ProviderStatus[]>([]);
  const [creating, setCreating] = useState(false);
  const { fail } = useNotify();
  const [leftW, setLeftW] = usePanelSize("creator.left", 320, 240, 480);
  const [rightW, setRightW] = usePanelSize("creator.right", 320, 240, 520);

  useEffect(() => { api.styles().then(s => { setStyles(s); if (s.length) setForm(f => (s.some(x => x.id === f.styleId) ? f : { ...f, styleId: s[0].id })); }).catch(e => fail(e, "styles")); }, [fail]);
  useEffect(() => { api.providers().then(r => { setEngines(r.providers); setForm(f => ({ ...f, model: f.model || r.settings.comfy.model || r.providers.find(p => p.id === "comfyui")?.models?.[0] || "" })); }).catch(() => {}); }, []);
  const comfy = engines.find(p => p.id === "comfyui"), ollama = engines.find(p => p.id === "ollama"), tts = engines.find(p => p.id === "tts"); const espeakReady = tts?.state === "ready" && /espeak/i.test(tts.detail);
  const refreshProjects = useCallback(() => api.workflows().then(w => setProjects(w.filter(x => x.creatorProjectId))).catch(() => {}), []);
  useEffect(() => { refreshProjects(); }, [refreshProjects, projectId]);

  const create = async () => {
    setCreating(true);
    try {
      const options = form.draft ? { finalScale: 0.25, previewScale: 0.25, openingSeconds: 2 } : undefined;
      const ai = form.visuals === "comfyui";
      const r = await api.createCreator({ brief: { title: form.title, idea: form.idea, language: form.language, durationSeconds: form.durationSeconds, styleId: form.styleId, ...(form.voice === "espeak-ng" ? { voice: { engine: "espeak-ng" } } : form.voice === "import" && form.rec ? { voice: { engine: "import", file: form.rec.file, durationSec: form.rec.durationSec } } : {}), ...(ai ? { visuals: { engine: "comfyui", model: form.model, ...(form.character.trim() ? { characterPrompt: form.character.trim() } : {}) } } : {}) }, ...(form.scriptEngine === "ollama" ? { scriptEngine: "ollama" } : {}), ...(options ? { options } : {}) });
      nav("creator", r.projectId);
    } catch (e) { fail(e, "create-project"); } finally { setCreating(false); }
  };
  const valid = form.title.trim().length > 0 && form.idea.trim().length > 0 && (form.visuals !== "comfyui" || !!form.model) && (form.voice !== "import" || !!form.rec);

  return (
    <div className="creator" style={{ "--l": `${leftW}px`, "--r": projectId ? `${rightW}px` : "0px" } as React.CSSProperties}>
      <aside className="side" aria-label="New project">
        <h3 style={{ marginTop: 0 }}>New video</h3>
        <label className="field"><span>Title</span><input aria-label="Title" value={form.title} maxLength={120} onChange={e => setForm({ ...form, title: e.target.value })} /></label>
        <label className="field"><span>Idea</span><textarea aria-label="Idea" rows={5} maxLength={2000} value={form.idea} onChange={e => setForm({ ...form, idea: e.target.value })} /></label>
        <div className="row">
          <label className="field grow"><span>Language</span><select aria-label="Language" value={form.language} onChange={e => setForm({ ...form, language: e.target.value })}><option value="en">English</option><option value="ms">Bahasa Melayu</option></select></label>
          <label className="field grow"><span>Length</span><select aria-label="Length" value={form.durationSeconds} onChange={e => setForm({ ...form, durationSeconds: Number(e.target.value) })}>{[15, 30, 60].map(d => <option key={d} value={d}>{d} s</option>)}</select></label>
        </div>
        <label className="field"><span>Style</span><select aria-label="Style" value={form.styleId} onChange={e => setForm({ ...form, styleId: e.target.value })}>{styles.map(s => <option key={s.id} value={s.id}>{s.id} · {s.name}</option>)}</select></label>
        {styles.find(s => s.id === form.styleId)?.description && <div className="muted" style={{ marginBottom: 10 }}>{styles.find(s => s.id === form.styleId)!.description}</div>}
        <label className="field"><span>Script</span><select aria-label="Script engine" value={form.scriptEngine} onChange={e => setForm({ ...form, scriptEngine: e.target.value })}><option value="offline">Offline draft (instant)</option><option value="ollama" disabled={ollama?.state !== "ready"}>Local AI with Ollama (free){ollama?.state !== "ready" ? ": not ready" : ""}</option></select></label>
        <label className="field"><span>Voice-over</span><select aria-label="Voice-over" value={form.voice} onChange={e => setForm({ ...form, voice: e.target.value })}><option value="none">None (ambient music bed only)</option><option value="espeak-ng" disabled={!espeakReady}>Local voice with eSpeak NG (free){!espeakReady ? ": not installed" : ""}</option><option value="import">My own recording (upload a file)</option></select></label>
        {form.voice === "import" && <div className="field" data-testid="voice-upload">
          <label><span>Recording (wav, mp3, m4a, flac, ogg)</span><input type="file" aria-label="Voice recording" accept="audio/*,.wav,.mp3,.m4a,.flac,.ogg,.opus,.aac" onChange={async e => { const f = e.target.files?.[0]; if (!f) return; try { const r = await api.uploadVoice(f); setForm(x => ({ ...x, rec: { ...r, name: f.name } })); } catch (err) { setForm(x => ({ ...x, rec: null })); fail(err, "voice-upload"); } }} /></label>
          {form.rec && <div className="muted" data-testid="voice-length">{form.rec.name}: {form.rec.durationSec.toFixed(1)}s. The video will be {(form.rec.durationSec + 0.5).toFixed(1)}s long so it matches your recording; scene lengths are shared by word count and you can trim them after.</div>}
          <div className="muted">Loudness is normalised. Captions are timed to when you actually speak (spread by word count, not per word).</div></div>}
        <label className="field"><span>Visuals</span><select aria-label="Visuals" value={form.visuals} onChange={e => setForm({ ...form, visuals: e.target.value })}><option value="procedural">Built-in look (fast, any computer)</option><option value="comfyui" disabled={comfy?.state !== "ready"}>AI images with ComfyUI (free, needs GPU){comfy?.state !== "ready" ? ": not ready" : ""}</option></select></label>
        {form.visuals === "comfyui" && <>
          <label className="field"><span>Image model</span><select aria-label="Image model" value={form.model} onChange={e => setForm({ ...form, model: e.target.value })}>{(comfy?.models ?? []).map(m => <option key={m} value={m}>{m}</option>)}</select></label>
          <label className="field"><span>Main character (kept in every scene)</span><input aria-label="Main character" placeholder="e.g. a small red fox with a green scarf" maxLength={600} value={form.character} onChange={e => setForm({ ...form, character: e.target.value })} /></label></>}
        {(ollama?.state !== "ready" || comfy?.state !== "ready" || !espeakReady) && engines.length > 0 && <div className="muted" style={{ marginBottom: 8 }}>Local AI options are off until the engine runs. <a href="/engines" onClick={e => { e.preventDefault(); nav("engines"); }}>Open Engines</a></div>}
        <label className="row" style={{ marginBottom: 12 }}><input type="checkbox" style={{ width: "auto" }} aria-label="Draft quality" checked={form.draft} onChange={e => setForm({ ...form, draft: e.target.checked })} /> Draft quality (25% resolution, 2 s opening; quick check, not for publishing)</label>
        <button className="primary" disabled={!valid || creating} onClick={create} data-testid="create-project">{creating ? "Creating..." : "Create project"}</button>
        <div className="muted" style={{ marginTop: 8 }}>Script is a clearly labelled offline draft built from your idea; edit or replace it in Node Studio.</div>
        {projects.length > 0 && <><h3>Projects</h3>{projects.map(p => <button key={p.id} className="ghost" style={{ display: "block", width: "100%", textAlign: "left", marginBottom: 3, borderColor: p.creatorProjectId === projectId ? "var(--amber)" : undefined }} onClick={() => nav("creator", p.creatorProjectId)}>{p.name}{p.customized ? " (customized)" : ""}</button>)}</>}
      </aside>
      <Splitter size={leftW} set={setLeftW} side="left" label="Resize project panel" min={240} max={480} />
      {projectId ? <Project key={projectId} id={projectId} nav={nav} rightW={rightW} setRightW={setRightW} /> : <div className="content"><div className="muted" style={{ maxWidth: 560 }}><h2 style={{ color: "var(--text)" }}>Creator Mode</h2>Describe an idea. StoryForge builds an editable graph with four approval gates (script, look, preview, export) and renders on this machine with no GPU. Each approval is bound to the exact artifact and graph revision you reviewed.</div></div>}
    </div>
  );
}

function Project({ id, nav, rightW, setRightW }: { id: string; nav: Nav; rightW: number; setRightW: (n: number) => void }) {
  const { fail } = useNotify();
  const [frames, setFrames] = useState<AssetRef[]>([]); const [sel, setSel] = useState<string | null>(null); const [safe, setSafe] = useState(false);
  const [p, setP] = useState<CreatorProject | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [bound, setBound] = useState<Record<string, string>>({});
  const refresh = useCallback(async () => { try { setP(await api.creator(id)); } catch (e) { setErr(errMsg(e)); } }, [id]);
  useEffect(() => { refresh(); const t = setInterval(refresh, 900); return () => clearInterval(t); }, [refresh]);

  const wf = p?.workflow; const run = p?.latestRun ?? null;
  const nodeRuns = useMemo(() => new Map((run?.nodes ?? []).map(n => [n.nodeId, n])), [run]);
  const pending = useMemo(() => new Map((p?.pendingApprovals ?? []).map(a => [a.nodeId, a])), [p]);
  const stale = !!(run && wf && run.revision !== wf.revision);
  const ed = useSceneDraft(id, wf ?? null, refresh); const framesFresh = !stale;
  const active = !!run && !TERMINAL.has(run.status) && run.status !== "waiting_approval";
  useEffect(() => {
    if (!run) return;
    for (const g of GATES) if (isDone(nodeRuns.get(g.node)?.status) && !bound[`${run.id}:${g.node}`])
      api.nodeDetail(run.id, g.node).then(d => { const h = (d.outputs as any)?.approval?.artifactHash; if (h) setBound(b => ({ ...b, [`${run.id}:${g.node}`]: h })); }).catch(() => {});
  }, [run?.id, nodeRuns, bound]); // eslint-disable-line react-hooks/exhaustive-deps
  const upstreamOf = (gate: string) => wf?.edges.find(e => e.to.nodeId === gate && e.to.port === "in")?.from.nodeId;

  const start = async () => {
    if (!wf) return; setBusy(true);
    try { await api.run(wf.id, wf.revision, []); await refresh(); } catch (e) { fail(e, "start-run", { label: "Retry", run: start }); } finally { setBusy(false); }
  };
  const decide = async (gate: string, decision: "approve" | "reject") => {
    const pa = pending.get(gate); if (!run || !pa) return; setBusy(true);
    try { await api.approve(run.id, { nodeId: gate, artifactHash: pa.artifactHash, decision, actor: "owner" }); await refresh(); }
    catch (e) { fail(e, "approve"); await refresh(); }
    finally { setBusy(false); }
  };
  const lookNode = upstreamOf("approve_look");
  const lookDone = !!run && !!lookNode && isDone(nodeRuns.get(lookNode)?.status);
  useEffect(() => { if (run && lookNode && lookDone) api.nodeDetail(run.id, lookNode).then(d => setFrames(d.assets ?? [])).catch(() => {}); }, [run?.id, lookNode, lookDone]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!p || !wf) return <div className="muted">{err ?? "Loading project..."}</div>;
  const meta: any = wf.meta ?? {};
  const final = [...p.artifacts].reverse().find(a => a.asset.mime === "video/mp4" && (a.nodeId === "approve_export" || a.nodeId === "export"));
  const waitingGate = GATES.find(g => pending.has(g.node));

  const previewAsset = final?.asset ?? (waitingGate ? undefined : [...p.artifacts].reverse().find(x => x.asset.mime.startsWith("video/"))?.asset);
  return (
    <>
    <div className="content" data-testid="project">
      <div className="row" style={{ marginBottom: 6 }}>
        <h2 style={{ margin: 0 }}>{meta.title ?? wf.name}</h2>
        {run && <span data-testid="project-run-status" data-status={run.status}><Badge status={run.status} /></span>}
        <span className="grow" />
        <button onClick={() => nav("studio", wf.id)} data-testid="open-in-studio">Open in Node Studio</button>
      </div>
      <div className="muted" style={{ marginBottom: 12 }}>
        {meta.styleId} · {meta.durationSeconds}s · {meta.language} · graph revision {wf.revision}{run ? ` · run ${run.id} on revision ${run.revision}` : ""}
        {meta.finalScale && meta.finalScale < 1 ? <> · <span className="badge warn" title="Final render below 1080x1920">DRAFT {Math.round(meta.finalScale * 100)}% resolution</span></> : null}
        {meta.heuristic ? <> · <span className="badge" title="Script built offline from your idea, not authored by an LLM">offline draft script</span></> : null}
      </div>
      {p.customized && <div className="banner warn" style={{ borderRadius: 6, marginBottom: 10 }}>This graph was customized in Node Studio. Creator Mode shows it as-is and will never overwrite it.</div>}
      {stale && <div className="banner warn" role="status" data-testid="stale-banner" style={{ borderRadius: 6, marginBottom: 10 }}>The graph changed since this run (run on revision {run!.revision}, graph now {wf.revision}). Approvals below belong to the old revision and are disabled; start a new run.</div>}
      {run?.status === "failed" && <div className="banner err" style={{ borderRadius: 6, marginBottom: 10 }}>Run failed: {run.nodes?.filter(n => n.status === "failed").map(n => `${n.nodeId}: ${n.error}`).join("; ") || run.error}<div className="muted" data-testid="retry-hint">Retry picks up where it stopped: scenes already finished are reused, only the failed scene is redone.</div></div>}

      <div className="stage" aria-label="Video preview">
        {previewAsset
          ? <div data-testid={final ? "final-video" : undefined}><AssetView asset={previewAsset} label={final ? (stale ? "final export, OUTDATED: edited since this render" : "final export") : "preview (not final)"} safeZone={safe} /><div className="muted" style={{ marginTop: 6 }}>{final ? "Served with HTTP Range, so you can seek without downloading the whole file." : "Preview only. Nothing is published until the export is approved."}</div></div>
          : <div className="stage-empty" role="status"><div className="phone" aria-hidden><span>9:16</span></div><div><b>{!run ? "Nothing rendered yet" : active ? "Rendering…" : waitingGate ? `Waiting for you: ${waitingGate.title.replace(/^\d\. /, "")}` : "No video yet"}</b><div className="muted">{!run ? "Press Start to generate your script and storyboard." : "Your video appears here as soon as it is ready."}</div></div></div>}
      </div>

      <div className="row" style={{ marginBottom: 14 }}>
        <button className="primary" onClick={start} disabled={busy || active || (run?.status === "waiting_approval" && !stale)} data-testid="start-run">{!run ? "Start" : run.status === "succeeded" ? "Run again" : run.status === "waiting_approval" ? (stale ? "Start new run" : "Waiting for your approval") : active ? "Running..." : run?.status === "failed" ? "Retry failed step" : "Restart"}</button>
        {active && <span className="muted">Rendering on CPU. Opening and full renders take the longest.</span>}
      </div>

      {ed.editable ? (
        <section className="card editor" aria-label="Edit video" data-testid="editor">
          <EditorBar api={ed} stale={!!run && run.status !== "failed"} safe={safe} setSafe={setSafe} />
          <Storyboard a={ed} frames={frames} framesFresh={framesFresh} sel={sel} setSel={setSel} />
          <Timeline a={ed} sel={sel} setSel={setSel} />
        </section>
      ) : <div className="banner warn" style={{ borderRadius: 6, marginBottom: 10 }}>Scene editing is unavailable because the script step was replaced in Node Studio. Edit it there.</div>}

      <div className="gates" role="list" aria-label="Approval gates">
        {GATES.map(g => {
          const nr: NodeRunView | undefined = nodeRuns.get(g.node); const pa = pending.get(g.node);
          const state = pa ? "waiting" : isDone(nr?.status) ? "done" : nr?.status === "failed" ? "stale" : "";
          return (
            <div key={g.node} role="listitem" className={`gate ${state}`} data-testid={`gate-${g.node}`} data-state={pa ? "waiting_approval" : nr?.status ?? "pending"}>
              <h4>{g.title}</h4>
              <div className="muted" style={{ fontSize: 12, marginBottom: 6 }}>{g.blurb}</div>
              {pa ? <Badge status="waiting_approval">needs your review</Badge> : isDone(nr?.status) ? <Badge status="succeeded">approved</Badge> : nr?.status === "failed" ? <Badge status="failed">rejected</Badge> : <Badge status={nr?.status === "blocked" || !nr ? "queued" : nr.status}>{nr?.status === "blocked" || !nr ? "not reached" : undefined}</Badge>}
              {isDone(nr?.status) && run && bound[`${run.id}:${g.node}`] && <div className="muted mono" style={{ marginTop: 4 }} title={bound[`${run.id}:${g.node}`]}>bound to {short(bound[`${run.id}:${g.node}`])}</div>}
            </div>
          );
        })}
      </div>

      {waitingGate && run && <ReviewCard key={`${run.id}:${waitingGate.node}:${pending.get(waitingGate.node)!.artifactHash}`} gate={waitingGate.node} title={waitingGate.title} runId={run.id} revision={run.revision} upstream={upstreamOf(waitingGate.node)} extraUpstream={waitingGate.node === "approve_export" ? "qa" : undefined}
        artifactHash={pending.get(waitingGate.node)!.artifactHash} disabled={busy || stale} onDecide={d => decide(waitingGate.node, d)} />}

      {run?.status === "succeeded" && final && <PublishPanel projectId={p.projectId} asset={final.asset} />}

      {p.artifacts.length > 0 && <details className="card"><summary>All artifacts ({p.artifacts.length})</summary><table className="t"><tbody>{p.artifacts.map((a, i) => <tr key={i}><td className="mono">{a.nodeId}</td><td>{a.asset.mime}</td><td className="mono">{a.asset.sha256.slice(0, 12)}</td><td><a href={`/api/assets/${a.asset.sha256}/content`} target="_blank" rel="noreferrer">open</a></td></tr>)}</tbody></table></details>}
    </div>
    <Splitter size={rightW} set={setRightW} side="right" label="Resize inspector" min={240} max={520} />
    <Inspector pid={p!.projectId} ed={ed} frames={frames} framesFresh={framesFresh} sel={sel} setSel={setSel} wf={wf} run={run} gates={GATES.map(g => ({ ...g, state: pending.has(g.node) ? "needs review" : isDone(nodeRuns.get(g.node)?.status) ? "approved" : "not reached" }))} nav={nav} />
    </>
  );
}

/** Context-sensitive properties: the selected scene when one is chosen, otherwise the project. */
function Inspector({ pid, ed, frames, framesFresh, sel, setSel, wf, run, gates, nav }: { pid: string; ed: SceneDraftApi; frames: AssetRef[]; framesFresh: boolean; sel: string | null; setSel: (s: string | null) => void; wf: CreatorProject["workflow"]; run: RunLike; gates: { node: string; title: string; state: string }[]; nav: Nav }) {
  const scene = ed.draft.scenes.find(s => s.id === sel);
  const meta: any = wf.meta ?? {};
  return (
    <aside className="inspector" aria-label="Properties" data-testid="inspector">
      {scene && ed.editable ? <SceneProps a={ed} id={scene.id} frame={frames.find(f => String(f.meta?.scene ?? "") === scene.id)} framesFresh={framesFresh} onClose={() => setSel(null)} /> : <>
        <h3 style={{ margin: 0 }}>Project</h3>
        <table className="t"><tbody>
          <tr><td className="muted">Style</td><td>{meta.styleId}</td></tr><tr><td className="muted">Length</td><td>{(ed.draft.scenes.reduce((a, s) => a + s.targetFrames, 0) / ed.fps).toFixed(1)}s</td></tr>
          <tr><td className="muted">Language</td><td>{meta.language}</td></tr><tr><td className="muted">Graph revision</td><td>{wf.revision}</td></tr>
          {run && <tr><td className="muted">Run</td><td className="mono">{run.id}</td></tr>}
        </tbody></table>
        {ed.editable && <div style={{ marginTop: 12 }}><AudioProps a={ed} /></div>}
        <PlatformFit pid={pid} refreshKey={`${wf.revision}:${(run as any)?.id ?? ""}:${(run as any)?.status ?? ""}`} />
        <h4 className="lbl" style={{ marginTop: 14 }}>Approval steps</h4>
        <ul className="gatelist">{gates.map(g => <li key={g.node}><span className="grow">{g.title}</span><Badge status={g.state === "needs review" ? "waiting_approval" : g.state === "approved" ? "succeeded" : "queued"}>{g.state}</Badge></li>)}</ul>
        <div className="muted" style={{ marginTop: 10 }}>Select a scene in the storyboard or timeline to edit its words, length and look.</div>
        <button style={{ marginTop: 14 }} onClick={() => nav("studio", wf.id)}>Edit graph in Node Studio</button>
      </>}
    </aside>
  );
}
type RunLike = { id: string } | null;

function ReviewCard({ gate, title, runId, revision, upstream, extraUpstream, artifactHash, disabled, onDecide }: { gate: string; title: string; runId: string; revision: number; upstream?: string; extraUpstream?: string; artifactHash: string; disabled: boolean; onDecide: (d: "approve" | "reject") => void }) {
  const [d, setD] = useState<NodeDetail | null>(null); const [qa, setQa] = useState<NodeDetail | null>(null);
  useEffect(() => { if (upstream) api.nodeDetail(runId, upstream).then(setD).catch(() => {}); if (extraUpstream) api.nodeDetail(runId, extraUpstream).then(setQa).catch(() => {}); }, [runId, upstream, extraUpstream]);
  const script: any = d?.outputs && (d.outputs as any).script;
  const assets: AssetRef[] = d?.assets ?? [];
  return (
    <div className="card" style={{ borderColor: "var(--amber)" }} data-testid="review-card" data-gate={gate}>
      <h3>Review: {title}</h3>
      <div className="muted" style={{ marginBottom: 8 }}>You are approving the exact artifact below. If anything upstream changes, this approval is rejected as stale.</div>
      {script?.scenes && <table className="t" style={{ marginBottom: 10 }}><thead><tr><th>#</th><th>Narration</th><th>Frames</th></tr></thead><tbody>{script.scenes.map((s: any) => <tr key={s.id}><td>{s.order + 1}</td><td>{s.narration}</td><td className="mono">{s.targetFrames}</td></tr>)}</tbody></table>}
      {gate === "approve_look" && <div className="thumbs">{assets.map(a => <AssetView key={a.sha256} asset={a} label={String(a.meta?.scene ?? "")} />)}</div>}
      {(gate === "approve_preview" || gate === "approve_export") && assets.filter(a => a.mime.startsWith("video/")).map(a => <AssetView key={a.sha256} asset={a} label={upstream} />)}
      {qa?.outputs && <details open><summary>QA report</summary><pre className="json mono">{JSON.stringify((qa.outputs as any).report ?? qa.outputs, null, 1)}</pre></details>}
      {!d && upstream && <div className="muted">Loading artifact...</div>}
      <div className="lbl" style={{ marginTop: 8 }}>Bound to</div>
      <div className="mono hash" data-testid="bound-hash">artifact {artifactHash}</div><div className="mono">graph revision {revision} · run {runId}</div>
      <div className="row" style={{ marginTop: 10 }}>
        <button className="primary" disabled={disabled} onClick={() => onDecide("approve")} data-testid="approve">Approve {title.replace(/^\d\. /, "").toLowerCase()}</button>
        <button className="danger" disabled={disabled} onClick={() => onDecide("reject")} data-testid="reject">Reject</button>
      </div>
    </div>
  );
}

const PLAT_LABEL: Record<string, string> = { youtube: "YouTube Shorts", tiktok: "TikTok", instagram: "Instagram Reels" };
function PublishPanel({ projectId, asset }: { projectId: string; asset: AssetRef }) {
  const [info, setInfo] = useState<{ provider: string; dryRun: boolean; accounts: { id: string; platform: string; username?: string; idSuffix: string; canPost: boolean }[] } | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [title, setTitle] = useState(""); const [summary, setSummary] = useState("");
  const [results, setResults] = useState<{ platform: string; account: string; status: string; error?: string; preview?: unknown }[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api.publishAccounts().then(setInfo).catch(e => setLoadErr(errMsg(e))); }, []);
  const [def, setDef] = useState<Awaited<ReturnType<typeof api.publishDefaults>> | null>(null);
  useEffect(() => { api.publishDefaults(projectId).then(d => { setDef(d); setTitle(t => t || d.title); setSummary(x => x || d.summary); }).catch(() => {}); }, [projectId]);
  const dry = info?.dryRun === true;

  const go = async () => {
    if (!info || !dry) return; setBusy(true); setResults([]);
    const out: typeof results = [];
    try {
      const accts = info.accounts.filter(a => picked.has(a.id));
      const d = await api.publishDraft({ projectId, exportId: asset.sha256.slice(0, 16), assetPath: asset.path,
        media: { sha256: asset.sha256, sizeBytes: asset.size, mime: asset.mime, width: asset.width, height: asset.height, durationMs: asset.durationMs },
        destinations: accts.map(a => ({ platform: a.platform, accountId: a.id, generate: { title, summary, aiGenerated: true, ...(def?.hashtags.length ? { hashtags: def.hashtags } : {}), ...(def ? { language: def.language } : {}) } })) });
      for (const dest of d.destinations) {
        const a = accts.find(x => x.platform === dest.platform); const label = `${PLAT_LABEL[dest.platform] ?? dest.platform} · ${a?.idSuffix ?? ""}`;
        if (!dest.job) { out.push({ platform: dest.platform, account: label, status: "rejected", error: dest.error ?? "draft rejected" }); continue; }
        try { await api.publishApprove(dest.job.id); const r = await api.publishDryRun(dest.job.id); out.push({ platform: dest.platform, account: label, status: r.run?.dryRun ? "dry run only: nothing sent" : (r.run?.status ?? r.job.status), preview: r.run?.requestPreview, error: r.run?.blocked ?? r.run?.error }); }
        catch (e) { out.push({ platform: dest.platform, account: label, status: "failed", error: errMsg(e) }); }
      }
    } catch (e) { out.push({ platform: "-", account: "-", status: "failed", error: errMsg(e) }); }
    setResults(out); setBusy(false);
  };

  return (
    <div className="card" data-testid="publish-panel">
      <h3>Publish <span className="badge warn" style={{ marginLeft: 6 }}>DRY RUN</span></h3>
      {def?.source === "series" && <div className="muted" data-testid="publish-from-series" style={{ marginBottom: 6 }}>Filled from {def.series}, episode {def.episode}: caption and hashtags ({def.hashtags.map(h => h).join(" ") || "none"}). Edit them below if needed.</div>}
      <div className="muted" style={{ marginBottom: 8 }}>This builds and validates the publish request and shows what would be sent. Nothing is uploaded or posted from this screen.</div>
      {loadErr && <div className="banner warn" style={{ borderRadius: 6 }} data-testid="publish-unavailable">Publishing provider unavailable: {loadErr}. Configure the provider on the server; this UI stays dry-run.</div>}
      {info && !dry && <div className="banner err" style={{ borderRadius: 6 }}>The server reports live publishing is enabled. This UI is dry-run only and will not submit.</div>}
      {info && <>
        <div className="muted" style={{ marginBottom: 6 }}>Provider: <b>{info.provider}</b></div>
        {info.accounts.length === 0 && <div className="muted">No connected accounts.</div>}
        {info.accounts.map(a => <label key={a.id} className="row" style={{ marginBottom: 4 }}><input type="checkbox" style={{ width: "auto" }} disabled={!a.canPost} checked={picked.has(a.id)} onChange={e => { const n = new Set(picked); e.target.checked ? n.add(a.id) : n.delete(a.id); setPicked(n); }} aria-label={`${a.platform} ${a.idSuffix}`} /> {PLAT_LABEL[a.platform] ?? a.platform} · {a.username ?? ""} <span className="muted mono">{a.idSuffix}</span></label>)}
        <label className="field" style={{ marginTop: 8 }}><span>Title</span><input aria-label="Publish title" value={title} onChange={e => setTitle(e.target.value)} /></label>
        <label className="field"><span>Description</span><textarea aria-label="Publish description" rows={2} value={summary} onChange={e => setSummary(e.target.value)} /></label>
        <div className="muted" style={{ marginBottom: 8 }}>Marked as AI-generated. Visibility defaults to private.</div>
        <button disabled={!dry || busy || !picked.size || !title.trim() || !summary.trim()} onClick={go} data-testid="publish-dry-run">{busy ? "Working..." : "Run dry-run publish"}</button>
      </>}
      {results.length > 0 && <table className="t" style={{ marginTop: 10 }} data-testid="publish-results"><tbody>{results.map((r, i) => <tr key={i}><td>{r.account}</td><td data-testid="publish-status">{r.status}{r.error ? `: ${r.error}` : ""}</td><td>{r.preview ? <details><summary>request preview</summary><pre className="json mono">{JSON.stringify(r.preview, null, 1)}</pre></details> : null}</td></tr>)}</tbody></table>}
    </div>
  );
}

const FIT_LABEL: Record<string, string> = { tiktok: "TikTok", instagram: "Instagram Reels", youtube: "YouTube Shorts" };
const FIT_BADGE: Record<string, string> = { ok: "succeeded", warn: "waiting_approval", blocked: "failed" };
/** Does the video fit each platform's published limits? Re-checked whenever the graph or run changes. */
function PlatformFit({ pid, refreshKey }: { pid: string; refreshKey: string }) {
  const [fit, setFit] = useState<{ rendered: boolean; platforms: PlatformFitApi[] } | null>(null);
  useEffect(() => { let live = true; api.platformFit(pid).then(r => { if (live) setFit(r); }).catch(() => { if (live) setFit(null); }); return () => { live = false; }; }, [pid, refreshKey]);
  if (!fit) return null;
  return (<div data-testid="platform-fit" style={{ marginTop: 14 }}>
    <h4 className="lbl">Platform fit {!fit.rendered && <span className="muted">(estimate until the final render)</span>}</h4>
    <ul className="gatelist">{fit.platforms.map(f => <li key={f.platform} data-testid={`fit-${f.platform}`} data-status={f.status} title={[...f.problems, ...f.warnings].join("\n") || `Within the ${f.limits.maxDurationSec}s / ${f.limits.maxMB} MB limits`}>
      <span className="grow">{FIT_LABEL[f.platform]}</span><Badge status={FIT_BADGE[f.status]}>{f.status === "ok" ? "fits" : f.status === "warn" ? "check" : "won't post"}</Badge></li>)}</ul>
    {fit.platforms.filter(f => f.problems.length).map(f => <div key={f.platform} className="muted" style={{ marginTop: 4 }}>{FIT_LABEL[f.platform]}: {f.problems[0]}</div>)}
  </div>);
}

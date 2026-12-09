import { narrationFit } from "./narration";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, assetUrl, type AssetRef, type SceneOp, type Workflow } from "./api";
import { useNotify } from "./notify";

/** Editable copy of the creator script (the `script` node params) plus the ambient bed level. Server state stays the source of truth. */
export interface DraftScene { id: string; order: number; narration: string; captionText: string; targetFrames: number; variant: number }
export interface Draft { scenes: DraftScene[]; volume: number }
export const MIN_FRAMES = 15, MAX_FRAMES = 1800;

export function draftFromWorkflow(wf: Workflow): { draft: Draft; fps: number; editable: boolean } {
  const node = wf.nodes.find(n => n.id === "script" && n.type === "core.script_inline");
  const sc: any[] = ((node?.params as any)?.script?.scenes ?? []).slice().sort((a: any, b: any) => a.order - b.order);
  const bed = wf.nodes.find(n => n.type === "core.ambient_bed");
  const fps = Number((wf.nodes.find(n => n.id === "timeline")?.params as any)?.fps) || 30;
  return { editable: !!node, fps, draft: { volume: Number((bed?.params as any)?.volume ?? 0.35), scenes: sc.map((s, i) => ({ id: s.id, order: i, narration: s.narration, captionText: s.captionText, targetFrames: s.targetFrames, variant: s.variant ?? 0 })) } };
}

/** Minimal op list that turns `base` into `d`. Deletes first, then per-scene changes, then order, then audio (server applies in sequence). */
export function diffOps(base: Draft, d: Draft): SceneOp[] {
  const ops: SceneOp[] = []; const mine = new Map(d.scenes.map(s => [s.id, s]));
  for (const b of base.scenes) if (!mine.has(b.id)) ops.push({ op: "delete", id: b.id });
  const kept = base.scenes.filter(b => mine.has(b.id));
  for (const b of kept) {
    const s = mine.get(b.id)!; const u: any = { op: "update", id: b.id };
    if (s.narration !== b.narration) u.narration = s.narration; if (s.captionText !== b.captionText) u.captionText = s.captionText;
    if (u.narration !== undefined || u.captionText !== undefined) ops.push(u);
    if (s.targetFrames !== b.targetFrames) ops.push({ op: "trim", id: b.id, targetFrames: s.targetFrames });
    if (s.variant !== b.variant) ops.push({ op: "regenerate", id: b.id, variant: s.variant });
  }
  const order = d.scenes.map(s => s.id);
  if (kept.some((b, i) => b.id !== order[i])) ops.push({ op: "reorder", ids: order });
  if (Math.abs(d.volume - base.volume) > 1e-9) ops.push({ op: "audio", volume: d.volume });
  return ops;
}
export const draftError = (d: Draft): string | null => {
  for (const s of d.scenes) { if (!s.narration.trim() || !s.captionText.trim()) return `Scene ${s.order + 1} needs narration and caption text.`; if (s.targetFrames < MIN_FRAMES || s.targetFrames > MAX_FRAMES) return `Scene ${s.order + 1} must be between 0.5 s and 60 s.`; }
  return null;
};
const reindex = (s: DraftScene[]) => s.map((x, i) => ({ ...x, order: i }));

export type SaveState = "saved" | "dirty" | "saving" | "invalid" | "conflict";
/** Draft + undo/redo + debounced autosave. Each save is one graph revision (so Node Studio history shows it and approvals go stale). */
export function useSceneDraft(projectId: string, wf: Workflow | null, refresh: () => Promise<void>) {
  const { fail } = useNotify();
  const src = useMemo(() => (wf ? draftFromWorkflow(wf) : { draft: { scenes: [], volume: 0.35 } as Draft, fps: 30, editable: false }), [wf]);
  const wfRev = wf?.revision ?? 0;
  const [draft, setDraft] = useState<Draft>(src.draft); const [state, setState] = useState<SaveState>("saved");
  const past = useRef<Draft[]>([]); const future = useRef<Draft[]>([]); const [, bump] = useState(0);
  const base = useRef<Draft>(src.draft); const rev = useRef(wfRev); const reload = useRef(false); const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined); const saving = useRef(false);
  const cur = useRef(draft); cur.current = draft; const last = useRef<{ key: string; at: number }>({ key: "", at: 0 }); const conflict = useRef(false);

  // adopt server changes (new revision) unless local edits are pending; on a detected conflict wait for the user to choose "Reload latest"
  useEffect(() => {
    if (!wf || (wfRev === rev.current && !conflict.current)) return;
    if (conflict.current && !reload.current) return;
    if (!conflict.current && diffOps(base.current, cur.current).length > 0) return;
    base.current = src.draft; rev.current = wfRev; conflict.current = false; reload.current = false;
    cur.current = src.draft; setDraft(src.draft); past.current = []; future.current = []; bump(n => n + 1); setState("saved");
  }, [wf, wfRev, src]);

  const save = useCallback(async () => {
    if (saving.current || conflict.current) return; const d = cur.current; const err = draftError(d); if (err) { setState("invalid"); return; }
    const ops = diffOps(base.current, d); if (!ops.length) { setState("saved"); return; }
    saving.current = true; setState("saving");
    try { const r = await api.editScenes(projectId, rev.current, ops); base.current = d; rev.current = r.revision; await refresh(); setState(diffOps(base.current, cur.current).length ? "dirty" : "saved"); }
    catch (e: any) { if (e?.code === "STALE_REVISION") { conflict.current = true; setState("conflict"); fail(e, "scene-edit", { label: "Reload latest", run: () => { reload.current = true; refresh(); } }); } else { setState("dirty"); fail(e, "scene-edit", { label: "Retry", run: () => { save(); } }); } }
    finally { saving.current = false; if (!conflict.current && diffOps(base.current, cur.current).length) timer.current = setTimeout(save, 700); }
  }, [projectId, refresh, fail]);
  const schedule = useCallback(() => { setState(draftError(cur.current) ? "invalid" : "dirty"); clearTimeout(timer.current); timer.current = setTimeout(save, 800); }, [save]);
  useEffect(() => () => clearTimeout(timer.current), []);

  /** `key` coalesces rapid edits of the same field into one undo step. */
  const apply = useCallback((next: Draft) => { cur.current = next; setDraft(next); bump(n => n + 1); schedule(); }, [schedule]);
  const change = useCallback((fn: (d: Draft) => Draft, key = "") => {
    const now = Date.now(); const merge = key !== "" && last.current.key === key && now - last.current.at < 1200; last.current = { key, at: now };
    if (!merge) past.current = [...past.current.slice(-99), cur.current]; future.current = []; apply(fn(cur.current));
  }, [apply]);
  const undo = useCallback(() => { const prev = past.current.pop(); if (!prev) return; future.current.unshift(cur.current); last.current = { key: "", at: 0 }; apply(prev); }, [apply]);
  const redo = useCallback(() => { const nx = future.current.shift(); if (!nx) return; past.current.push(cur.current); last.current = { key: "", at: 0 }; apply(nx); }, [apply]);

  const vn = wf?.nodes.find(n => n.id === "final_voice" && n.type === "voice.tts_local"); const voiceWpm: number | null = vn ? Number((vn.params as any)?.wpm) || 150 : null;
  return { draft, voiceWpm, fps: src.fps, editable: src.editable, state, change, undo, redo, canUndo: past.current.length > 0, canRedo: future.current.length > 0 };
}
export type SceneDraftApi = ReturnType<typeof useSceneDraft>;
const fmt = (frames: number, fps: number) => `${(frames / fps).toFixed(1)}s`;
const STATE_LABEL: Record<SaveState, string> = { saved: "All changes saved", dirty: "Unsaved changes…", saving: "Saving…", invalid: "Fix highlighted text to save", conflict: "Changed elsewhere, reload needed" };

export function EditorBar({ api: a, stale, safe, setSafe }: { api: SceneDraftApi; stale: boolean; safe: boolean; setSafe: (b: boolean) => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement; if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return; // native text undo inside fields
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") { e.preventDefault(); e.shiftKey ? a.redo() : a.undo(); } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") { e.preventDefault(); a.redo(); }
    };
    window.addEventListener("keydown", k); return () => window.removeEventListener("keydown", k);
  }, [a]);
  return (
    <div className="row editorbar" role="toolbar" aria-label="Edit tools">
      <button onClick={a.undo} disabled={!a.canUndo} aria-label="Undo edit" data-testid="ed-undo">Undo</button>
      <button onClick={a.redo} disabled={!a.canRedo} aria-label="Redo edit" data-testid="ed-redo">Redo</button>
      <span className={`savestate ${a.state}`} data-testid="ed-save-state" data-state={a.state} role="status">{STATE_LABEL[a.state]}</span>
      <span className="grow" />
      <label className="row"><input type="checkbox" style={{ width: "auto" }} checked={safe} onChange={e => setSafe(e.target.checked)} data-testid="ed-safe" /> Social safe zones</label>
      {stale && <span className="badge warn" title="Edits create a new graph revision. Earlier approvals no longer apply.">edits reset approvals</span>}
    </div>
  );
}

function thumb(frames: AssetRef[], id: string) { return frames.find(f => String(f.meta?.scene ?? "") === id); }

export function Storyboard({ a, frames, framesFresh, sel, setSel }: { a: SceneDraftApi; frames: AssetRef[]; framesFresh: boolean; sel: string | null; setSel: (id: string | null) => void }) {
  const { draft, change, fps } = a; const drag = useRef<string | null>(null);
  const move = (id: string, to: number) => change(d => { const i = d.scenes.findIndex(s => s.id === id); if (i < 0 || to < 0 || to >= d.scenes.length) return d; const s = [...d.scenes]; const [m] = s.splice(i, 1); s.splice(to, 0, m); return { ...d, scenes: reindex(s) }; });
  return (
    <ol className="storyboard" aria-label="Storyboard" data-testid="storyboard">
      {draft.scenes.map((s, i) => { const f = thumb(frames, s.id); return (
        <li key={s.id} className={`sbcard ${sel === s.id ? "sel" : ""}`} data-testid="scene-card" data-scene={s.id} draggable
          onDragStart={() => { drag.current = s.id; }} onDragOver={e => e.preventDefault()} onDrop={e => { e.preventDefault(); if (drag.current && drag.current !== s.id) move(drag.current, i); drag.current = null; }}>
          <button className="sbthumb" onClick={() => setSel(s.id)} aria-label={`Select scene ${i + 1}`}>
            {f ? <img src={assetUrl(f)} alt="" className={framesFresh ? "" : "old"} /> : <span className="muted">No frame yet</span>}
            {s.variant > 0 && <span className="badge" style={{ position: "absolute", top: 4, right: 4 }}>look {s.variant + 1}</span>}
          </button>
          <div className="sbmeta"><b>{i + 1}</b> <span className="muted mono">{fmt(s.targetFrames, fps)}</span><span className="grow" />
            <button className="ghost" aria-label={`Move scene ${i + 1} earlier`} disabled={i === 0} onClick={() => move(s.id, i - 1)} data-testid="scene-left">◀</button>
            <button className="ghost" aria-label={`Move scene ${i + 1} later`} disabled={i === draft.scenes.length - 1} onClick={() => move(s.id, i + 1)} data-testid="scene-right">▶</button></div>
          {a.voiceWpm && narrationFit(s.narration, s.targetFrames / fps, a.voiceWpm).over && <div className="badge warn" data-testid="overrun-badge" title="The voice-over is likely longer than this scene and will be cut off. Select the scene to fix it.">⚠ voice too long</div>}
          <div className="sbtext">{s.narration}</div>
        </li>); })}
    </ol>
  );
}

/** Three tracks over one shared time axis. Drag a scene's right edge to trim; click to select. */
export function Timeline({ a, sel, setSel }: { a: SceneDraftApi; sel: string | null; setSel: (id: string | null) => void }) {
  const { draft, change, fps } = a; const total = draft.scenes.reduce((x, s) => x + s.targetFrames, 0) || 1; const box = useRef<HTMLDivElement>(null);
  const start = useRef<{ id: string; x: number; f: number } | null>(null);
  const px = (frames: number) => `${(frames / total) * 100}%`;
  const ticks = Array.from({ length: Math.floor(total / fps / 5) + 1 }, (_, i) => i * 5);
  return (
    <div className="timeline" data-testid="timeline" aria-label="Timeline">
      <div className="tl-row ruler"><div className="tl-label" />{<div className="tl-track" ref={box}>{ticks.map(t => <span key={t} className="tick mono" style={{ left: px(t * fps) }}>{t}s</span>)}</div>}</div>
      <div className="tl-row"><div className="tl-label">Video</div>
        <div className="tl-track">{(() => { let acc = 0; return draft.scenes.map((s, i) => { const left = acc; acc += s.targetFrames; return (
          <div key={s.id} className={`clip ${sel === s.id ? "sel" : ""}`} style={{ left: px(left), width: px(s.targetFrames) }} data-testid="clip" data-scene={s.id} onClick={() => setSel(s.id)} title={`Scene ${i + 1}: ${fmt(s.targetFrames, fps)}`}>
            <span className="ell">{i + 1}</span>
            <div className="trim" role="slider" tabIndex={0} aria-label={`Trim scene ${i + 1}`} aria-valuemin={MIN_FRAMES} aria-valuemax={MAX_FRAMES} aria-valuenow={s.targetFrames} data-testid="trim-handle"
              onPointerDown={e => { e.stopPropagation(); start.current = { id: s.id, x: e.clientX, f: s.targetFrames }; (e.target as HTMLElement).setPointerCapture(e.pointerId); }}
              onPointerMove={e => { const st = start.current; if (!st || !box.current) return; const w = box.current.getBoundingClientRect().width; const nf = Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, Math.round(st.f + ((e.clientX - st.x) / w) * total))); change(d => ({ ...d, scenes: d.scenes.map(x => x.id === st.id ? { ...x, targetFrames: nf } : x) }), `trim:${st.id}`); }}
              onPointerUp={() => { start.current = null; }}
              onKeyDown={e => { const dlt = e.key === "ArrowRight" ? 5 : e.key === "ArrowLeft" ? -5 : 0; if (!dlt) return; e.preventDefault(); change(d => ({ ...d, scenes: d.scenes.map(x => x.id === s.id ? { ...x, targetFrames: Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, x.targetFrames + dlt)) } : x) }), `trim:${s.id}`); }} />
          </div>); }); })()}</div></div>
      <div className="tl-row"><div className="tl-label">Captions</div>
        <div className="tl-track">{(() => { let acc = 0; return draft.scenes.map(s => { const left = acc; acc += s.targetFrames; return <div key={s.id} className={`clip cap ${sel === s.id ? "sel" : ""}`} style={{ left: px(left), width: px(s.targetFrames) }} onClick={() => setSel(s.id)}><span className="ell">{s.captionText}</span></div>; }); })()}</div></div>
      <div className="tl-row"><div className="tl-label">Audio</div>
        <div className="tl-track"><div className="clip audio" style={{ left: 0, width: "100%" }}><span className="ell">Ambient bed · {Math.round(draft.volume * 100)}%</span></div></div></div>
      <div className="muted" style={{ marginTop: 4 }}>Total {fmt(total, fps)}. Drag a clip's right edge (or focus it and press ←/→) to trim. Narration follows each scene's words and is re-synthesised when you edit them.</div>
    </div>
  );
}

export function SceneProps({ a, id, frame, framesFresh, onClose }: { a: SceneDraftApi; id: string; frame?: AssetRef; framesFresh: boolean; onClose: () => void }) {
  const { draft, change, fps } = a; const s = draft.scenes.find(x => x.id === id); if (!s) return null;
  const set = (patch: Partial<DraftScene>, key: string) => change(d => ({ ...d, scenes: d.scenes.map(x => x.id === id ? { ...x, ...patch } : x) }), key);
  const bad = (t: string) => !t.trim();
  return (
    <div data-testid="scene-props">
      <div className="row"><h3 style={{ margin: 0 }} className="grow">Scene {s.order + 1}</h3><button className="ghost" onClick={onClose}>Back to project</button></div>
      {frame ? <div style={{ position: "relative", display: "inline-block", margin: "8px 0" }}><img src={assetUrl(frame)} alt={`Storyboard frame for scene ${s.order + 1}`} style={{ height: 150, borderRadius: 6, border: "1px solid var(--line)", opacity: framesFresh ? 1 : .5 }} />{!framesFresh && <span className="badge warn" style={{ position: "absolute", left: 4, top: 4 }}>outdated</span>}</div> : <div className="muted" style={{ margin: "8px 0" }}>No storyboard frame yet. It appears after the Look step.</div>}
      <label className="field"><span>Narration</span><textarea aria-label="Narration" rows={4} maxLength={600} aria-invalid={bad(s.narration)} value={s.narration} onChange={e => set({ narration: e.target.value }, `n:${id}`)} /></label>
      {a.voiceWpm && (() => { const f = narrationFit(s.narration, s.targetFrames / fps, a.voiceWpm!); return f.over ? (
        <div role="alert" className="warnbox" data-testid="overrun-warning" style={{ border: "1px solid var(--warn)", borderRadius: 6, padding: 8, margin: "6px 0" }}>
          ⚠ The narration needs about {f.needSec.toFixed(1)}s but this scene is {f.sceneSec.toFixed(1)}s, so the voice would be cut off.{" "}
          <button onClick={() => set({ targetFrames: Math.min(MAX_FRAMES, Math.round(f.suggestSec * fps)) }, "")} data-testid="extend-scene">Extend scene to {f.suggestSec.toFixed(1)}s</button>
          <span className="muted"> (the video gets longer), or shorten the narration.</span></div>) : null; })()}
      <label className="field"><span>Caption (what viewers read)</span><textarea aria-label="Caption" rows={2} maxLength={600} aria-invalid={bad(s.captionText)} value={s.captionText} onChange={e => set({ captionText: e.target.value }, `c:${id}`)} /></label>
      <label className="field"><span>Length (seconds)</span><input aria-label="Length in seconds" type="number" step={0.5} min={MIN_FRAMES / fps} max={MAX_FRAMES / fps} value={+(s.targetFrames / fps).toFixed(2)} onChange={e => { const f = Math.round(Number(e.target.value) * fps); if (Number.isFinite(f)) set({ targetFrames: Math.min(MAX_FRAMES, Math.max(MIN_FRAMES, f)) }, `l:${id}`); }} /></label>
      <div className="row" style={{ flexWrap: "wrap" }}>
        <button onClick={() => set({ variant: s.variant + 1 }, "")} data-testid="regen-scene" title="New visual variation for this scene only. Other scenes are not re-rendered.">Regenerate look</button>
        <button className="danger" disabled={draft.scenes.length < 2} onClick={() => { change(d => ({ ...d, scenes: reindex(d.scenes.filter(x => x.id !== id)) })); onClose(); }} data-testid="delete-scene">Delete scene</button>
      </div>
      <div className="muted" style={{ marginTop: 8 }}>Changes save automatically as a new graph revision. Only scenes whose content changed are re-rendered.</div>
    </div>
  );
}

export function AudioProps({ a }: { a: SceneDraftApi }) {
  return (
    <label className="field"><span>Background music level: {Math.round(a.draft.volume * 100)}%</span>
      <input aria-label="Background level" data-testid="bed-volume" type="range" min={0} max={1} step={0.05} value={a.draft.volume} onChange={e => a.change(d => ({ ...d, volume: Number(e.target.value) }), "vol")} />
      <span className="muted">The procedural ambient bed. Set to 0 for a silent video. With a voice-over, this bed is mixed under the narration.</span></label>
  );
}

import { Fragment, useCallback, useEffect, useState } from "react";
import { api, type SeriesApi, type SeriesBibleApi, type SeriesEpisodeApi, type StyleInfo } from "./api";
import { Badge } from "./shared";
import { useNotify } from "./notify";
import type { Nav } from "./App";

const lines = (t: string) => t.split("\n").map(x => x.trim()).filter(Boolean);
const toForm = (b?: SeriesBibleApi) => ({ premise: b?.premise ?? "", tone: b?.tone ?? "", language: (b?.language ?? "en") as string, styleId: b?.styleId ?? "SF01", durationSeconds: (b?.durationSeconds ?? 30) as number, characters: (b?.characters ?? []).map(c => `${c.name}: ${c.look}`).join("\n"), rules: (b?.rules ?? []).join("\n"), hashtags: (b?.hashtags ?? []).join(" "), callToAction: b?.callToAction ?? "", voice: b?.voice?.engine ?? "none" });
type BibleForm = ReturnType<typeof toForm>;
const fromForm = (f: BibleForm): SeriesBibleApi => ({ premise: f.premise.trim(), ...(f.tone.trim() ? { tone: f.tone.trim() } : {}), language: f.language as "en" | "ms", styleId: f.styleId, durationSeconds: Number(f.durationSeconds) as 15 | 30 | 60,
  characters: lines(f.characters).map(l => { const i = l.indexOf(":"); return i > 0 ? { name: l.slice(0, i).trim(), look: l.slice(i + 1).trim() } : { name: l.slice(0, 40), look: l }; }), rules: lines(f.rules), hashtags: f.hashtags.split(/[\s,]+/).filter(Boolean),
  ...(f.callToAction.trim() ? { callToAction: f.callToAction.trim() } : {}), ...(f.voice === "espeak-ng" ? { voice: { engine: "espeak-ng" as const } } : {}) });

function BibleEditor({ initial, styles, submit, label }: { initial?: SeriesBibleApi; styles: StyleInfo[]; submit: (b: SeriesBibleApi) => Promise<void>; label: string }) {
  const [f, setF] = useState(() => toForm(initial)); const [busy, setBusy] = useState(false); const set = (p: Partial<BibleForm>) => setF(x => ({ ...x, ...p }));
  return (
    <div data-testid="bible-form">
      <label className="field"><span>Premise (what every episode is about)</span><textarea aria-label="Premise" rows={3} maxLength={600} value={f.premise} onChange={e => set({ premise: e.target.value })} /></label>
      <label className="field"><span>Tone</span><input aria-label="Tone" maxLength={200} value={f.tone} onChange={e => set({ tone: e.target.value })} /></label>
      <label className="field"><span>Characters (one per line: Name: how they look)</span><textarea aria-label="Characters" rows={3} value={f.characters} onChange={e => set({ characters: e.target.value })} /></label>
      <label className="field"><span>Rules (one per line)</span><textarea aria-label="Rules" rows={2} value={f.rules} onChange={e => set({ rules: e.target.value })} /></label>
      <div className="row" style={{ flexWrap: "wrap", gap: 12 }}>
        <label className="field"><span>Language</span><select aria-label="Language" value={f.language} onChange={e => set({ language: e.target.value })}><option value="en">English</option><option value="ms">Bahasa Melayu</option></select></label>
        <label className="field"><span>Look</span><select aria-label="Look" value={f.styleId} onChange={e => set({ styleId: e.target.value })}>{styles.map(s => <option key={s.id} value={s.id}>{s.name ?? s.id}</option>)}</select></label>
        <label className="field"><span>Length</span><select aria-label="Length" value={f.durationSeconds} onChange={e => set({ durationSeconds: Number(e.target.value) })}><option value={15}>15 s</option><option value={30}>30 s</option><option value={60}>60 s</option></select></label>
        <label className="field"><span>Voice-over</span><select aria-label="Voice" value={f.voice} onChange={e => set({ voice: e.target.value })}><option value="none">None</option><option value="espeak-ng">eSpeak NG (local, if installed)</option></select></label>
      </div>
      <label className="field"><span>Hashtags for every episode (space separated)</span><input aria-label="Hashtags" value={f.hashtags} onChange={e => set({ hashtags: e.target.value })} /></label>
      <label className="field"><span>Call to action line</span><input aria-label="Call to action" maxLength={160} value={f.callToAction} onChange={e => set({ callToAction: e.target.value })} /></label>
      <button className="primary" disabled={busy || !f.premise.trim()} data-testid="bible-save" onClick={async () => { setBusy(true); try { await submit(fromForm(f)); } finally { setBusy(false); } }}>{label}</button>
    </div>
  );
}

export function Series({ id, nav }: { id?: string; nav: Nav }) { return id ? <SeriesDetail id={id} nav={nav} /> : <SeriesList nav={nav} />; }
const useStyles = () => { const [s, setS] = useState<StyleInfo[]>([]); useEffect(() => { api.styles().then(setS).catch(() => {}); }, []); return s; };

function SeriesList({ nav }: { nav: Nav }) {
  const { fail } = useNotify(); const styles = useStyles(); const [list, setList] = useState<{ id: string; name: string; episodes: number }[]>([]); const [name, setName] = useState("");
  const load = useCallback(() => api.seriesList().then(r => setList(r.series)).catch(e => fail(e, "series")), [fail]); useEffect(() => { load(); }, [load]);
  return (
    <div className="dash" data-testid="series-list">
      <header className="row dash-head"><h1>Series</h1></header>
      <p className="muted" style={{ maxWidth: 720 }}>A series keeps one bible (premise, characters, look, voice) so every episode feels the same. Add many episodes at once; each is a normal project that still waits for your approval at every step. Nothing is posted automatically.</p>
      <div className="cards">{list.map(s => <button key={s.id} className="card" onClick={() => nav("series", s.id)} data-testid="series-card"><h3 style={{ margin: 0 }}>{s.name}</h3><div className="muted">{s.episodes} episode{s.episodes === 1 ? "" : "s"}</div></button>)}</div>
      <section className="card" style={{ maxWidth: 720, marginTop: 16 }}>
        <h3 style={{ marginTop: 0 }}>New series</h3>
        <label className="field"><span>Series name</span><input aria-label="Series name" maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label>
        {name.trim() && <BibleEditor styles={styles} label="Create series" submit={async b => { try { const s = await api.seriesCreate(name.trim(), b); nav("series", s.id); } catch (e) { fail(e, "series-create"); } }} />}
      </section>
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = { queued: "waiting in queue", running: "rendering", waiting_approval: "needs your review", succeeded: "done", failed: "failed", cancelled: "cancelled" };
function SeriesDetail({ id, nav }: { id: string; nav: Nav }) {
  const { fail, ok } = useNotify(); const styles = useStyles(); const [s, setS] = useState<(SeriesApi & { episodes: SeriesEpisodeApi[] }) | null>(null);
  const [text, setText] = useState(""); const [engine, setEngine] = useState("offline"); const [editing, setEditing] = useState(false); const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(() => api.series(id).then(setS).catch(e => fail(e, "series")), [id, fail]);
  useEffect(() => { load(); const t = setInterval(load, 3000); return () => clearInterval(t); }, [load]);
  if (!s) return <div className="dash"><p className="muted">Loading...</p></div>;
  const parsed = lines(text).map(l => { const i = l.indexOf("|"); return i > 0 ? { title: l.slice(0, i).trim(), idea: l.slice(i + 1).trim() } : { title: l.slice(0, 60), idea: l }; });
  const active = s.episodes.some(e => e.run && ["queued", "running"].includes(e.run.status));
  return (
    <div className="dash" data-testid="series-detail">
      <header className="row dash-head"><button className="ghost" onClick={() => nav("series")}>← All series</button><h1 className="grow">{s.name}</h1>
        <button onClick={() => setEditing(e => !e)} data-testid="edit-bible">{editing ? "Close bible" : "Edit bible"}</button></header>
      {editing ? <section className="card"><BibleEditor initial={s.bible} styles={styles} label="Save bible" submit={async b => { try { await api.seriesSave(id, s.name, b); ok("Saved. Applies to new episodes only."); setEditing(false); await load(); } catch (e) { fail(e, "series-save"); } }} /></section>
        : <p className="muted" style={{ maxWidth: 760 }}>{s.bible.premise} · {s.bible.language === "ms" ? "Bahasa Melayu" : "English"} · {s.bible.durationSeconds}s · {s.bible.characters.length} character(s){s.bible.voice ? " · voice-over" : ""}. Bible changes apply to new episodes only.</p>}
      <section className="card" style={{ marginTop: 12 }}>
        <h3 style={{ marginTop: 0 }}>Add episodes</h3>
        <label className="field"><span>One per line: Title | idea (up to 20)</span><textarea aria-label="New episodes" rows={4} value={text} onChange={e => setText(e.target.value)} placeholder={"The first glow | Mira finds the lantern glowing in the rain\nA small lie | Mira hides a broken parcel"} /></label>
        <div className="row"><label className="field"><span>Script</span><select aria-label="Script engine" value={engine} onChange={e => setEngine(e.target.value)}><option value="offline">Offline draft (instant)</option><option value="ollama">Local AI with Ollama (max 5, slow)</option></select></label><span className="grow" />
          <button className="primary" disabled={!parsed.length || parsed.length > 20} data-testid="add-episodes" onClick={async () => { try { const r = await api.seriesAddEpisodes(id, parsed, engine === "ollama" ? "ollama" : undefined); const bad = r.results.filter(x => !x.ok); setText(bad.map(x => (x as any).title).join("\n")); if (bad.length) fail(new Error(bad.map(x => `${(x as any).title}: ${(x as any).error}`).join("; ")), "series-add"); else ok(`${r.results.length} episode(s) added`); await load(); } catch (e) { fail(e, "series-add"); } }}>Add {parsed.length || ""} episode{parsed.length === 1 ? "" : "s"}</button></div>
      </section>
      <div className="row" style={{ margin: "14px 0 6px" }}><h3 style={{ margin: 0 }} className="grow">Episodes</h3>
        <button className="primary" data-testid="queue-start" disabled={!s.episodes.length} onClick={async () => { try { const r = await api.seriesStart(id); ok(`${r.started.length} started, ${r.skipped.length} skipped`); await load(); } catch (e) { fail(e, "series-start"); } }}>Start queue</button>
        <button disabled={!active} onClick={async () => { try { await api.seriesCancel(id); await load(); } catch (e) { fail(e, "series-cancel"); } }}>Cancel queue</button></div>
      <div className="muted" style={{ marginBottom: 8 }}>The queue renders one episode at a time and stops at each approval gate. Open an episode to review and approve it; the queue never approves, exports or posts for you.</div>
      <table className="tbl" data-testid="episodes">
        <thead><tr><th>#</th><th>Title</th><th>Status</th><th /></tr></thead>
        <tbody>{s.episodes.map(e => <Fragment key={e.id}>
          <tr data-testid="episode-row" data-status={e.run?.status ?? "none"}><td>{e.number}</td><td>{e.title}</td>
            <td>{e.run ? <Badge status={e.run.status}>{STATUS_LABEL[e.run.status] ?? e.run.status}</Badge> : <span className="muted">not started</span>}{e.run?.waitingFor && <span className="muted"> · {e.run.waitingFor.replace("approve_", "review ")}</span>}{e.run?.error && <div className="muted">{e.run.error}</div>}</td>
            <td><button className="ghost" onClick={() => nav("creator", e.projectId)}>Open</button><button className="ghost" onClick={() => setOpen(open === e.id ? null : e.id)}>Metadata</button></td></tr>
          {open === e.id && <tr><td /><td colSpan={3}><EpisodeMeta ep={e} onSave={async m => { try { await api.seriesEpisodeSave(id, e.id, { metadata: m }); ok("Saved"); await load(); } catch (err) { fail(err, "episode-meta"); } }} /></td></tr>}</Fragment>)}</tbody>
      </table>
    </div>
  );
}
function EpisodeMeta({ ep, onSave }: { ep: SeriesEpisodeApi; onSave: (m: SeriesEpisodeApi["metadata"]) => Promise<void> }) {
  const [d, setD] = useState(ep.metadata.description), [h, setH] = useState(ep.metadata.hashtags.join(" ")), [n, setN] = useState(ep.metadata.notes);
  return (<div>
    <label className="field"><span>Post caption</span><textarea aria-label="Post caption" rows={2} maxLength={2200} value={d} onChange={e => setD(e.target.value)} /></label>
    <label className="field"><span>Hashtags</span><input aria-label="Episode hashtags" value={h} onChange={e => setH(e.target.value)} /></label>
    <label className="field"><span>Notes (private)</span><input aria-label="Episode notes" maxLength={1000} value={n} onChange={e => setN(e.target.value)} /></label>
    <button onClick={() => onSave({ description: d, hashtags: h.split(/[\s,]+/).filter(Boolean), notes: n })}>Save metadata</button></div>);
}

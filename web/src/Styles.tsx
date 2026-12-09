import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ReferenceReportApi, type StyleInfo } from "./api";
import { useNotify } from "./notify";

const DEFAULT = { plate: "#1d1410", text: "#fff6e3", position: "bottom", size: 62, weight: 700, maxLines: 3, side: 0.08, bottom: 0.2, fade: 6 };
type F = typeof DEFAULT;
const overrides = (f: F) => ({ palette: { captionPlate: f.plate, captionText: f.text }, typography: { size: f.size, weight: f.weight }, caption: { position: f.position, maxLines: f.maxLines, safeMargins: { side: f.side, bottom: f.bottom } }, motion: { transitionFrames: f.fade } });

/** Caption look + fade, built from a built-in style. Scene artwork stays the built-in's (renderers draw it with fixed colours). */
export function Styles() {
  const { fail, ok } = useNotify(); const [styles, setStyles] = useState<StyleInfo[]>([]); const [base, setBase] = useState("SF01"); const [name, setName] = useState(""); const [f, setF] = useState<F>(DEFAULT);
  const [ref, setRef] = useState<ReferenceReportApi | null>(null);
  const [img, setImg] = useState<string | null>(null); const [err, setErr] = useState<string | null>(null); const seq = useRef(0);
  const load = useCallback(() => api.styles().then(setStyles).catch(e => fail(e, "styles")), [fail]); useEffect(() => { load(); }, [load]);
  const builtins = styles.filter(s => !(s as any).variantOf), mine = styles.filter(s => (s as any).variantOf);
  const pick = (id: string) => { setBase(id); const b = styles.find(s => s.id === id) as any; if (b?.palette) setF(x => ({ ...x, plate: b.palette.captionPlate ?? x.plate, text: b.palette.captionText ?? x.text })); };
  useEffect(() => { // live preview, debounced; stale answers are dropped
    const n = ++seq.current; const t = setTimeout(async () => { try { const u = await api.stylePreview(base, overrides(f)); if (n === seq.current) { setImg(old => { if (old) URL.revokeObjectURL(old); return u; }); setErr(null); } } catch (e: any) { if (n === seq.current) setErr(e?.message ?? String(e)); } }, 350);
    return () => clearTimeout(t);
  }, [base, f]);
  const set = (p: Partial<F>) => setF(x => ({ ...x, ...p })); const num = (k: keyof F, min: number, max: number, step: number, label: string) => <label className="field"><span>{label}</span><input type="number" aria-label={label} min={min} max={max} step={step} value={f[k] as number} onChange={e => set({ [k]: Number(e.target.value) } as any)} /></label>;
  return (
    <div className="dash" data-testid="styles">
      <header className="row dash-head"><h1>Styles</h1></header>
      <p className="muted" style={{ maxWidth: 760 }}>Make your own look from a built-in style: caption colours, position, size, margins and the fade between scenes. The scene artwork stays the built-in style's. Built-in styles are never changed.</p>
      <section className="card" style={{ maxWidth: 760, marginBottom: 14 }} data-testid="reference">
        <h3 style={{ marginTop: 0 }}>Match a reference (optional)</h3>
        <div className="muted">Upload a video or image you like. StoryForge reads its colours and pacing on this computer, suggests a built-in style and caption settings, and keeps nothing from the file.</div>
        <label className="field"><span>Reference (mp4, mov, webm, png, jpg; up to 64 MB)</span><input type="file" aria-label="Reference file" accept="video/*,image/*" onChange={async e => { const file = e.target.files?.[0]; if (!file) return; try { setRef(await api.analyzeReference(file)); } catch (err) { setRef(null); fail(err, "reference"); } }} /></label>
        {ref && <div data-testid="reference-result">
          <div className="row" style={{ gap: 6, margin: "6px 0" }}>{ref.colours.map(c => <span key={c.hex} title={`${c.hex} · ${Math.round(c.share * 100)}%`} style={{ width: 28 + c.share * 80, height: 28, background: c.hex, borderRadius: 4, border: "1px solid var(--line)" }} />)}</div>
          <div className="muted">{ref.kind}, {ref.width}x{ref.height}{ref.durationSec ? `, ${ref.durationSec}s` : ""} · {ref.brightness}, {ref.saturation}{ref.pacing ? `, ${ref.pacing.label} cuts (${ref.pacing.cutsPerSec}/s)` : ""}</div>
          <div style={{ marginTop: 4 }}>Suggested: <b>{styles.find(s => s.id === ref.suggestion.baseId)?.name ?? ref.suggestion.baseId}</b> <span className="muted">({ref.suggestion.reason}; a rule of thumb, not a match)</span></div>
          {ref.suggestion.notes.map(n => <div key={n} className="muted">{n}</div>)}
          <button style={{ marginTop: 6 }} data-testid="apply-suggestion" onClick={() => { const sg = ref.suggestion; setBase(sg.baseId); setF(x => ({ ...x, plate: sg.overrides.palette.captionPlate, text: sg.overrides.palette.captionText, fade: sg.overrides.motion.transitionFrames })); }}>Use these suggestions</button>
        </div>}
      </section>
      <div className="row" style={{ alignItems: "flex-start", gap: 24, flexWrap: "wrap" }}>
        <section className="card" style={{ minWidth: 320, flex: 1 }}>
          <label className="field"><span>Start from</span><select aria-label="Start from" value={base} onChange={e => pick(e.target.value)}>{builtins.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
          <div className="row" style={{ gap: 12 }}>
            <label className="field"><span>Caption box</span><input type="color" aria-label="Caption box colour" value={f.plate} onChange={e => set({ plate: e.target.value })} /></label>
            <label className="field"><span>Caption text</span><input type="color" aria-label="Caption text colour" value={f.text} onChange={e => set({ text: e.target.value })} /></label>
            <label className="field"><span>Position</span><select aria-label="Caption position" value={f.position} onChange={e => set({ position: e.target.value })}><option value="bottom">Bottom</option><option value="center">Middle</option></select></label>
            <label className="field"><span>Weight</span><select aria-label="Font weight" value={f.weight} onChange={e => set({ weight: Number(e.target.value) })}><option value={400}>Regular</option><option value={600}>Semibold</option><option value={700}>Bold</option></select></label>
          </div>
          <div className="row" style={{ gap: 12, flexWrap: "wrap" }}>{num("size", 36, 96, 2, "Font size")}{num("maxLines", 1, 4, 1, "Max lines")}{num("side", 0.02, 0.3, 0.01, "Side margin")}{num("bottom", 0.05, 0.35, 0.01, "Bottom margin")}{num("fade", 0, 20, 1, "Scene fade (frames)")}</div>
          {err && <div className="banner err" role="alert" style={{ borderRadius: 6 }} data-testid="style-error">{err}</div>}
          <label className="field"><span>Name your style</span><input aria-label="Style name" maxLength={60} value={name} onChange={e => setName(e.target.value)} /></label>
          <button className="primary" disabled={!name.trim() || !!err} data-testid="save-variant" onClick={async () => { try { const r = await api.styleVariantCreate(base, name.trim(), overrides(f)); ok(`Saved ${r.style.id}${r.warnings.length ? `. ${r.warnings.join(" ")}` : ""}`); setName(""); await load(); } catch (e) { fail(e, "style-save"); } }}>Save style</button>
        </section>
        <section style={{ width: 270 }} aria-label="Preview">{img ? <img src={img} alt="Sample frame with your caption look" style={{ width: 270, borderRadius: 8, border: "1px solid var(--line)" }} data-testid="style-preview" /> : <div className="muted">Preview loading...</div>}</section>
      </div>
      <h3 style={{ marginTop: 20 }}>Your styles</h3>
      {mine.length === 0 ? <div className="muted">None yet. Saved styles show up in the style pickers in Creator Studio and Series.</div> :
        <ul className="gatelist" data-testid="my-styles">{mine.map(s => <li key={s.id}><span className="grow"><b>{s.name}</b> <span className="muted">from {(s as any).variantOf} · {s.id}</span></span>
          <button className="ghost" onClick={async () => { try { await api.styleVariantDelete(s.id); ok("Deleted"); await load(); } catch (e) { fail(e, "style-delete"); } }}>Delete</button></li>)}</ul>}
    </div>
  );
}

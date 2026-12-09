import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background, Controls, Handle, MiniMap, Position, ReactFlow, ReactFlowProvider, useReactFlow,
  type Connection, type EdgeChangeset, type NodeChangeset, type NodeProps,
} from "@xyflow/react";
import { ApiError, api, errMsg, fmtMs, type Issue, type NodeDetail, type NodeType, type NodeRunView, type RunEvent, type Workflow, type WorkflowSummary, type WfEdge, type WfNode } from "./api";
import { AssetView, Badge } from "./shared";
import { ParamForm } from "./ParamForm";
import { edgeId, reaches, toRfEdge, toRfNode, toWfEdges, toWfNodes, typeColor, uniqueId, type SfNode } from "./graph";
import type { Nav } from "./App";
import { createContext, useContext } from "react";
import type { Edge as RFEdge } from "@xyflow/react";

interface NodeRt { status?: string; cacheHit?: boolean; error?: string; startedAt?: number; finishedAt?: number; progress?: { fraction: number; note?: string } }
interface Ctx { rt: Map<string, NodeRt>; issues: Issue[]; now: number }
const RunCtx = createContext<Ctx>({ rt: new Map(), issues: [], now: 0 });
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);

function StudioNode({ id, data, selected }: NodeProps<SfNode>) {
  const { rt, issues, now } = useContext(RunCtx);
  const def = data.def, inst = data.inst, st = rt.get(id);
  const own = issues.filter(i => i.nodeId === id);
  const hasErr = own.some(i => i.level === "error");
  const elapsed = st?.startedAt ? (st.finishedAt ?? now) - st.startedAt : undefined;
  return (
    <div className={`sfnode ${selected ? "sel" : ""} ${inst.disabled ? "disabled" : ""}`} data-testid={`node-${id}`} data-node-type={inst.type} data-status={st?.status ?? ""} data-cache={st?.cacheHit ? "hit" : ""} style={hasErr ? { borderColor: "var(--bad)" } : undefined}>
      <div className="hd"><b>{inst.label ?? def?.label ?? inst.type}</b><span className="cat">{def?.category ?? "unknown"}</span></div>
      {!def && <div className="err">Unknown node type {inst.type}@{inst.version}</div>}
      <div className="ports">
        <div>{def?.inputs.map(p => (
          <div key={p.key} className={`port in ${p.required ? "req" : ""}`}>
            <Handle type="target" position={Position.Left} id={p.key} style={{ background: typeColor(p.type) }} data-testid={`h-${id}-in-${p.key}`} />
            <b>{p.key}</b><small>{p.type}{p.multiple ? "[]" : ""}</small>
          </div>))}</div>
        <div>{def?.outputs.map(p => (
          <div key={p.key} className="port out">
            <small>{p.type}</small> <b>{p.key}</b>
            <Handle type="source" position={Position.Right} id={p.key} style={{ background: typeColor(p.type) }} data-testid={`h-${id}-out-${p.key}`} />
          </div>))}</div>
      </div>
      {(st?.status || elapsed !== undefined) && (
        <div className="ft">
          {st?.status && <Badge status={st.status} />}
          {st?.cacheHit && <span className="badge cached" title="Output reused from cache; node did not execute">cache hit</span>}
          {elapsed !== undefined && <span className="muted mono">{fmtMs(elapsed)}</span>}
          {st?.status === "running" && st.progress && <span className="mono">{Math.round(st.progress.fraction * 100)}%</span>}
        </div>
      )}
      {st?.error && st.status !== "blocked" && <div className="err">{st.error}</div>}
      {own.filter(i => i.level === "error").slice(0, 2).map((i, k) => <div className="err" key={k}>{i.port ? `${i.port}: ` : ""}{i.message}</div>)}
    </div>
  );
}
const nodeTypes = { sf: StudioNode };

type Snap = { nodes: WfNode[]; edges: WfEdge[] };

export function Studio(props: { workflowId?: string; nav: Nav }) { return <ReactFlowProvider><StudioInner {...props} /></ReactFlowProvider>; }

function StudioInner({ workflowId, nav }: { workflowId?: string; nav: Nav }) {
  const rf = useReactFlow();
  const [defs, setDefs] = useState<NodeType[]>([]);
  const defMap = useMemo(() => new Map(defs.map(d => [d.type, d])), [defs]);
  const [list, setList] = useState<WorkflowSummary[]>([]);
  const [wf, setWf] = useState<Workflow | null>(null);
  const [nodes, setNodes] = useState<SfNode[]>([]);
  const [edges, setEdges] = useState<RFEdge[]>([]);
  const [name, setName] = useState("");
  const [sel, setSel] = useState<string[]>([]);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [saveState, setSaveState] = useState<"idle" | "dirty" | "saving" | "saved" | "conflict" | "error">("idle");
  const [err, setErr] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState<"log" | "issues" | "preview" | "history">("log");
  const [log, setLog] = useState<{ k: number; cls: string; text: string }[]>([]);
  const [runId, setRunId] = useState<string | null>(null);
  const [runStatus, setRunStatus] = useState<string | null>(null);
  const [rt, setRt] = useState<Map<string, NodeRt>>(new Map());
  const [now, setNow] = useState(Date.now());
  const [revs, setRevs] = useState<{ revision: number; savedAt: number }[]>([]);
  const [detail, setDetail] = useState<NodeDetail | null>(null);
  const [canUndo, setCanUndo] = useState(false), [canRedo, setCanRedo] = useState(false);

  const revRef = useRef(0), nodesRef = useRef(nodes), edgesRef = useRef(edges), nameRef = useRef(name), wfRef = useRef<Workflow | null>(null);
  nodesRef.current = nodes; edgesRef.current = edges; nameRef.current = name; wfRef.current = wf;
  const past = useRef<Snap[]>([]), future = useRef<Snap[]>([]), lastKey = useRef<{ k: string; t: number }>({ k: "", t: 0 });
  const saveTimer = useRef<ReturnType<typeof setTimeout>>(undefined); const saveChain = useRef<Promise<void>>(Promise.resolve());
  const logK = useRef(0); const pollStop = useRef<(() => void) | null>(null);

  const addLog = useCallback((text: string, cls = "") => setLog(l => [...l.slice(-400), { k: ++logK.current, cls, text }]), []);
  const snap = (): Snap => ({ nodes: toWfNodes(nodesRef.current), edges: toWfEdges(edgesRef.current) });
  const syncHist = () => { setCanUndo(past.current.length > 0); setCanRedo(future.current.length > 0); };
  const pushHist = (key?: string) => {
    const t = Date.now(); if (key && lastKey.current.k === key && t - lastKey.current.t < 1200) { lastKey.current.t = t; return; }
    lastKey.current = { k: key ?? "", t }; past.current.push(snap()); if (past.current.length > 100) past.current.shift(); future.current = []; syncHist();
  };

  // ---- load ----
  useEffect(() => { api.nodeTypes().then(setDefs).catch(e => setErr(errMsg(e))); }, []);
  const refreshList = useCallback(() => api.workflows().then(setList).catch(e => setErr(errMsg(e))), []);
  useEffect(() => { refreshList(); }, [refreshList]);
  const load = useCallback(async (id: string, revision?: number) => {
    try {
      const w = await api.workflow(id, revision); const m = new Map(defs.map(d => [d.type, d]));
      setWf(w); setName(w.name); revRef.current = revision ? revRef.current : w.revision;
      setNodes(w.nodes.map(n => toRfNode(n, m))); setEdges(w.edges.map(toRfEdge)); past.current = []; future.current = []; syncHist(); setSaveState(revision ? "dirty" : "idle"); setErr(null); setSel([]);
      if (!revision) { const v = await api.validate(id); setIssues(v.issues); }
      api.revisions(id).then(setRevs).catch(() => {});
      setTimeout(() => rf.fitView({ padding: 0.1, duration: 0, minZoom: 0.5, maxZoom: 1 }), 50);
    } catch (e) { setErr(errMsg(e)); }
  }, [defs, rf]);
  useEffect(() => { if (workflowId && defs.length) { load(workflowId); setRunId(null); setRunStatus(null); setRt(new Map()); setLog([]); pollStop.current?.(); } }, [workflowId, defs.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 400); return () => clearInterval(t); }, []);

  // ---- save (debounced, serialized, revision-checked) ----
  const flush = useCallback((): Promise<void> => {
    clearTimeout(saveTimer.current);
    saveChain.current = saveChain.current.then(async () => {
      const w = wfRef.current; if (!w) return;
      setSaveState("saving");
      try {
        const vp = rf.getViewport();
        const r = await api.saveWorkflow(w.id, { expectedRevision: revRef.current, name: nameRef.current, nodes: toWfNodes(nodesRef.current), edges: toWfEdges(edgesRef.current), viewport: vp });
        revRef.current = r.workflow.revision; setWf(x => (x ? { ...x, revision: r.workflow.revision, customized: r.workflow.customized, name: r.workflow.name } : x)); setIssues(r.issues); setSaveState("saved");
        api.revisions(w.id).then(setRevs).catch(() => {}); refreshList();
      } catch (e) {
        if (e instanceof ApiError && e.code === "STALE_REVISION") { setSaveState("conflict"); setErr("This workflow changed elsewhere (revision conflict). Your edits are NOT saved. Reload to take the server version."); }
        else { setSaveState("error"); setErr(`save failed: ${errMsg(e)}`); }
      }
    });
    return saveChain.current;
  }, [rf, refreshList]);
  const markDirty = useCallback(() => { setSaveState(s => (s === "conflict" ? s : "dirty")); clearTimeout(saveTimer.current); saveTimer.current = setTimeout(() => { flush(); }, 700); }, [flush]);
  useEffect(() => () => clearTimeout(saveTimer.current), []);

  // ---- graph edits ----
  const onNodesChange = useCallback((cs: NodeChangeset<SfNode>) => {
    const changes = cs.toArray(); const removing = changes.some(c => c.type === "remove");
    if (removing) pushHist();
    setNodes(ns => cs.applyTo(ns));
    if (removing) { const ids = new Set(changes.filter(c => c.type === "remove").map(c => c.id)); setEdges(es => es.filter(e => !ids.has(e.source) && !ids.has(e.target))); markDirty(); }
    if (changes.some(c => c.type === "position" && c.dragging === false)) markDirty();
  }, [markDirty]); // eslint-disable-line react-hooks/exhaustive-deps
  const onEdgesChange = useCallback((cs: EdgeChangeset<RFEdge>) => {
    if (cs.toArray().some(c => c.type === "remove")) { pushHist(); markDirty(); }
    setEdges(es => cs.applyTo(es));
  }, [markDirty]); // eslint-disable-line react-hooks/exhaustive-deps
  const portOf = (nodeId: string, key: string | null | undefined, dir: "in" | "out") => { const n = nodesRef.current.find(x => x.id === nodeId); const d = n?.data.def; return (dir === "in" ? d?.inputs : d?.outputs)?.find(p => p.key === key); };
  const canConnect = useCallback((c: { source: string | null; target: string | null; sourceHandle?: string | null; targetHandle?: string | null }) => {
    if (!c.source || !c.target || c.source === c.target) return false;
    const o = portOf(c.source, c.sourceHandle, "out"), i = portOf(c.target, c.targetHandle, "in"); if (!o || !i || o.type !== i.type) return false;
    const es = edgesRef.current;
    if (es.some(e => e.source === c.source && e.sourceHandle === c.sourceHandle && e.target === c.target && e.targetHandle === c.targetHandle)) return false;
    if (!i.multiple && es.some(e => e.target === c.target && e.targetHandle === c.targetHandle)) return false;
    return !reaches(es, c.target, c.source);
  }, []);
  const onSel = useCallback(({ nodes: ns }: { nodes: SfNode[] }) => { const ids = ns.map(n => n.id); setSel(prev => (prev.length === ids.length && prev.every((x, i) => x === ids[i]) ? prev : ids)); }, []);
  const addEdge = (c: { source: string; target: string; sourceHandle: string; targetHandle: string }) => {
    pushHist(); const e: RFEdge = { id: "", source: c.source, sourceHandle: c.sourceHandle, target: c.target, targetHandle: c.targetHandle };
    e.id = edgeId({ from: { nodeId: c.source, port: c.sourceHandle }, to: { nodeId: c.target, port: c.targetHandle } }); setEdges(es => [...es, e]); markDirty();
  };
  const onConnect = useCallback((c: Connection) => { if (canConnect(c)) addEdge({ source: c.source, target: c.target, sourceHandle: c.sourceHandle!, targetHandle: c.targetHandle! }); }, [canConnect]); // eslint-disable-line react-hooks/exhaustive-deps
  const setInput = (nodeId: string, port: string, value: string) => { // accessible alternative to dragging a wire
    pushHist(); setEdges(es => es.filter(e => !(e.target === nodeId && e.targetHandle === port)));
    if (value) { const [s, sp] = value.split("::"); addEdge({ source: s, sourceHandle: sp, target: nodeId, targetHandle: port }); } else markDirty();
  };
  const addNode = (def: NodeType, at?: { x: number; y: number }) => {
    pushHist(); const taken = new Set(nodesRef.current.map(n => n.id)); const id = uniqueId(def.type.split(".").pop()!, taken);
    const pos = at ?? (() => { // first free slot on a grid from the top-left of the visible canvas, so new nodes never land on top of existing ones
      const b = rf.screenToFlowPosition((() => { const r = document.querySelector(".studio .canvas")?.getBoundingClientRect(); return r ? { x: r.left + 24, y: r.top + 30 } : { x: window.innerWidth / 2 - 330, y: window.innerHeight / 4 }; })()); const cur = nodesRef.current;
      for (let r = 0; r < 12; r++) for (let c = 0; c < 4; c++) { const x = b.x + c * 270, y = b.y + r * 180; if (!cur.some(n => Math.abs(n.position.x - x) < 260 && Math.abs(n.position.y - y) < 170)) return { x, y }; }
      return b;
    })();
    const params: Record<string, unknown> = {}; const n = toRfNode({ id, type: def.type, version: def.version, params, position: pos }, defMap);
    setNodes(ns => [...ns.map(x => ({ ...x, selected: false })), { ...n, selected: true }]); markDirty();
  };
  const editNode = (id: string, fn: (inst: SfNode["data"]["inst"]) => SfNode["data"]["inst"], key?: string) => { pushHist(key); setNodes(ns => ns.map(n => (n.id === id ? { ...n, data: { ...n.data, inst: fn(n.data.inst) } } : n))); markDirty(); };
  const deleteSel = () => { const s = new Set(sel); if (!s.size) return; pushHist(); setNodes(ns => ns.filter(n => !s.has(n.id))); setEdges(es => es.filter(e => !s.has(e.source) && !s.has(e.target))); markDirty(); };
  const duplicateSel = () => {
    const s = nodesRef.current.filter(n => sel.includes(n.id)); if (!s.length) return; pushHist();
    const taken = new Set(nodesRef.current.map(n => n.id)); const map = new Map<string, string>();
    const copies = s.map(n => { const id = uniqueId(n.data.inst.type.split(".").pop()!, taken); taken.add(id); map.set(n.id, id); return { ...n, id, selected: true, position: { x: n.position.x + 40, y: n.position.y + 60 }, data: { ...n.data, inst: { ...n.data.inst, id, params: structuredClone(n.data.inst.params) } } } as SfNode; });
    const ce = edgesRef.current.filter(e => map.has(e.source) && map.has(e.target)).map(e => { const o = { ...e, source: map.get(e.source)!, target: map.get(e.target)! }; o.id = edgeId({ from: { nodeId: o.source, port: o.sourceHandle! }, to: { nodeId: o.target, port: o.targetHandle! } }); return o; });
    setNodes(ns => [...ns.map(x => ({ ...x, selected: false })), ...copies]); setEdges(es => [...es, ...ce]); markDirty();
  };
  const restore = (s: Snap) => { setNodes(s.nodes.map(n => toRfNode(n, defMap))); setEdges(s.edges.map(toRfEdge)); markDirty(); };
  const undo = () => { const s = past.current.pop(); if (!s) return; future.current.push(snap()); lastKey.current = { k: "", t: 0 }; restore(s); syncHist(); };
  const redo = () => { const s = future.current.pop(); if (!s) return; past.current.push(snap()); restore(s); syncHist(); };

  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement; if (/INPUT|TEXTAREA|SELECT/.test(t.tagName)) return;
      const mod = e.ctrlKey || e.metaKey; const k = e.key.toLowerCase();
      if (mod && k === "z") { e.preventDefault(); e.shiftKey ? redo() : undo(); }
      else if (mod && k === "y") { e.preventDefault(); redo(); }
      else if (mod && k === "d") { e.preventDefault(); duplicateSel(); }
      else if (mod && k === "s") { e.preventDefault(); flush(); }
    };
    window.addEventListener("keydown", f); return () => window.removeEventListener("keydown", f);
  });

  // ---- validate / run ----
  const validate = async () => {
    if (!wf) return; await flush(); setTab("issues");
    try { const v = await api.validate(wf.id, revRef.current); setIssues(v.issues); addLog(v.ok ? `validate: ok (revision ${v.revision})` : `validate: ${v.issues.filter(i => i.level === "error").length} error(s)`, v.ok ? "ok" : "fail"); } catch (e) { setErr(errMsg(e)); }
  };
  const fmtEvent = (e: RunEvent) => {
    const t = new Date(e.at).toLocaleTimeString([], { hour12: false });
    const d = e.data ?? {}; const extra = e.kind === "log" ? String(d) : e.kind === "progress" ? `${Math.round((d.fraction ?? 0) * 100)}% ${d.note ?? ""}` : e.kind === "run" ? JSON.stringify({ state: d.state, note: d.note }) : [d.error, d.cacheHit ? "cache hit" : "", d.ms !== undefined ? `${d.ms} ms` : ""].filter(Boolean).join(" ");
    return { cls: e.status === "failed" ? "fail" : e.status === "succeeded" || e.status === "cached" ? "ok" : e.status === "waiting_approval" ? "warn" : "", text: `#${e.seq} ${t} ${e.nodeId ?? "run"} ${e.kind}${e.status ? ` ${e.status}` : ""} ${extra}` };
  };
  const startPolling = (first: string) => {
    pollStop.current?.(); let stop = false; pollStop.current = () => { stop = true; };
    (async () => {
      let id = first, after = 0;
      while (!stop) {
        try {
          const [v, ev] = await Promise.all([api.runView(id), api.events(id, after)]);
          after = ev.last; const evs = ev.events;
          if (evs.length) { setLog(l => [...l.slice(-400), ...evs.map(e => ({ k: ++logK.current, ...fmtEvent(e) }))]); }
          setRt(prev => {
            const m = new Map<string, NodeRt>(); for (const n of v.nodes ?? []) m.set(n.nodeId, { status: n.status, cacheHit: n.cacheHit, error: n.error, startedAt: n.startedAt, finishedAt: n.finishedAt, progress: prev.get(n.nodeId)?.progress });
            for (const e of evs) if (e.kind === "progress" && e.nodeId && typeof e.data?.fraction === "number") { const c = m.get(e.nodeId); if (c) c.progress = { fraction: e.data.fraction, note: e.data.note }; }
            return m;
          });
          setRunStatus(v.status);
          if (v.continuedBy) { id = v.continuedBy; after = 0; setRunId(id); addLog(`continued in run ${id}`); continue; }
          if (TERMINAL.has(v.status)) { addLog(`run ${id} ${v.status}`, v.status === "succeeded" ? "ok" : v.status === "failed" ? "fail" : "warn"); break; }
        } catch (e) { addLog(`poll error: ${errMsg(e)}`, "fail"); break; }
        await new Promise(r => setTimeout(r, 450));
      }
    })();
  };
  const run = async (targets: string[]) => {
    if (!wf) return;
    await flush(); if (saveState === "conflict") return;
    try {
      setLog([]); setRt(new Map()); setTab("log");
      const r = await api.run(wf.id, revRef.current, targets); setRunId(r.runId); setRunStatus("queued"); addLog(`run ${r.runId} queued (revision ${revRef.current}${targets.length ? `, targets ${targets.join(",")}` : ""})`);
      startPolling(r.runId); setErr(null);
    } catch (e) { setErr(errMsg(e)); if (e instanceof ApiError && e.details?.issues) { setIssues(e.details.issues); setTab("issues"); } }
  };
  const stop = async () => { if (!runId) return; try { await api.cancel(runId); addLog(`cancel requested for ${runId}`, "warn"); } catch (e) { setErr(errMsg(e)); } };
  useEffect(() => () => pollStop.current?.(), []);

  const approve = async (n: NodeRunView, decision: "approve" | "reject") => {
    if (!runId || !n.artifactHash) return;
    try { const r = await api.approve(runId, { nodeId: n.nodeId, artifactHash: n.artifactHash, decision, actor: "owner" }); addLog(`${decision} ${n.nodeId} bound to artifact ${n.artifactHash.slice(0, 10)}`, "ok"); if (r.continuedRunId) { setRunId(r.continuedRunId); startPolling(r.continuedRunId); } } catch (e) { setErr(errMsg(e)); }
  };

  // ---- selection details ----
  const selNode = sel.length === 1 ? nodes.find(n => n.id === sel[0]) : undefined;
  const selRt = selNode ? rt.get(selNode.id) : undefined;
  useEffect(() => {
    setDetail(null); if (!runId || !selNode || !selRt?.status || !["succeeded", "cached", "waiting_approval", "failed"].includes(selRt.status)) return;
    let live = true; api.nodeDetail(runId, selNode.id).then(d => live && setDetail(d)).catch(() => {}); return () => { live = false; };
  }, [runId, selNode?.id, selRt?.status]);

  const groups = useMemo(() => { const q = search.trim().toLowerCase(); const m = new Map<string, NodeType[]>(); for (const d of defs) { if (q && !`${d.label} ${d.type} ${d.category} ${d.description}`.toLowerCase().includes(q)) continue; (m.get(d.category) ?? m.set(d.category, []).get(d.category)!).push(d); } return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0])); }, [defs, search]);
  const rtCtx = useMemo(() => ({ rt, issues, now }), [rt, issues, now]);
  const running = !!runStatus && !TERMINAL.has(runStatus) && runStatus !== "waiting_approval";
  const waiting = [...rt.entries()].filter(([, v]) => v.status === "waiting_approval").map(([k]) => k);
  const errCount = issues.filter(i => i.level === "error").length;

  const createNew = async () => {
    const nm = prompt("Workflow name", "Untitled workflow"); if (!nm) return;
    try { const w = await api.createWorkflow({ schemaVersion: 1, id: `wf_${Math.random().toString(16).slice(2, 12)}`, revision: 1, name: nm, nodes: [], edges: [], outputs: [] }); await refreshList(); nav("studio", w.id); } catch (e) { setErr(errMsg(e)); }
  };
  const importFile = async (f: File | undefined) => {
    if (!f) return; try { const r = await api.importWorkflow(JSON.parse(await f.text())); await refreshList(); addLog(`imported ${r.workflow.name}${r.stripped.length ? ` (${r.stripped.length} secret-looking value(s) stripped)` : ""}`, "ok"); nav("studio", r.workflow.id); } catch (e) { setErr(`import failed: ${errMsg(e)}`); }
  };
  const exportJson = async () => { if (!wf) return; await flush(); const w = await api.exportWorkflow(wf.id); const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([JSON.stringify(w, null, 2)], { type: "application/json" })); a.download = `${wf.name.replace(/[^A-Za-z0-9_-]+/g, "_")}.workflow.json`; a.click(); };

  return (
    <RunCtx.Provider value={rtCtx}>
      {err && <div className="banner err" role="alert" data-testid="studio-error">{err} <button className="ghost" onClick={() => setErr(null)}>dismiss</button>{saveState === "conflict" && wf && <button style={{ marginLeft: 8 }} onClick={() => load(wf.id)}>Reload server version</button>}</div>}
      <div className="studio" style={err ? { height: "calc(100% - 30px)" } : undefined}>
        <div className="bar" role="toolbar" aria-label="Studio toolbar">
          <select aria-label="Workflow" value={workflowId ?? ""} onChange={e => e.target.value && nav("studio", e.target.value)}>
            <option value="">{list.length ? "Open workflow..." : "No workflows yet"}</option>
            {list.map(w => <option key={w.id} value={w.id}>{w.name}{w.customized ? " (customized)" : ""}</option>)}
          </select>
          <input className="name" aria-label="Workflow name" value={name} disabled={!wf} onChange={e => { setName(e.target.value); markDirty(); }} />
          <span className="muted mono" data-testid="save-state">{wf ? (saveState === "saving" ? "saving..." : saveState === "dirty" ? "unsaved" : saveState === "conflict" ? "CONFLICT" : saveState === "error" ? "save failed" : `saved r${revRef.current}`) : ""}</span>
          <button onClick={() => flush()} disabled={!wf || saveState === "idle" || saveState === "saved"}>Save</button>
          <div className="sep" />
          <button onClick={undo} disabled={!canUndo} title="Undo (Ctrl+Z)" aria-label="Undo">Undo</button>
          <button onClick={redo} disabled={!canRedo} title="Redo (Ctrl+Shift+Z)" aria-label="Redo">Redo</button>
          <button onClick={() => rf.fitView({ padding: 0.15, duration: 200 })} disabled={!wf}>Fit</button>
          <div className="sep" />
          <button onClick={validate} disabled={!wf}>Validate{errCount ? ` (${errCount})` : ""}</button>
          <button className="primary" onClick={() => run([])} disabled={!wf || running} data-testid="run-all">Run</button>
          <button onClick={() => run(sel)} disabled={!wf || running || !sel.length} title="Run the selected node and everything it depends on">Run to selection</button>
          <button className="danger" onClick={stop} disabled={!running} data-testid="stop">Stop</button>
          {runStatus && <span data-testid="run-status" data-status={runStatus}><Badge status={runStatus} /></span>}
          <div className="sep" />
          <button onClick={() => setTab("history")} disabled={!wf}>History</button>
          <button onClick={exportJson} disabled={!wf}>Export</button>
          <label className="btn">Import <input type="file" accept=".json,application/json" style={{ display: "none" }} onChange={e => { importFile(e.target.files?.[0]); e.target.value = ""; }} /></label>
          <button onClick={createNew}>New</button>
        </div>

        <aside className="pal" aria-label="Node drawer">
          <input placeholder="Search nodes..." aria-label="Search nodes" value={search} onChange={e => setSearch(e.target.value)} />
          {groups.map(([cat, ds]) => <div key={cat}><h4>{cat}</h4>{ds.map(d => (
            <button key={d.type} className="item" data-testid={`add-${d.type}`} disabled={!wf || !d.available} title={d.available ? d.description : `Unavailable: ${d.unavailable}`}
              draggable={!!wf && d.available} onDragStart={e => { e.dataTransfer.setData("application/sf-node", d.type); e.dataTransfer.effectAllowed = "move"; }} onClick={() => addNode(d)}>{d.label}</button>))}</div>)}
          {!defs.length && <div className="muted">Loading node types...</div>}
        </aside>

        <div className="canvas" data-testid="canvas" onDragOver={e => { e.preventDefault(); e.dataTransfer.dropEffect = "move"; }}
          onDrop={e => { const t = e.dataTransfer.getData("application/sf-node"); const d = defMap.get(t); if (d) { e.preventDefault(); addNode(d, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY })); } }}>
          {!wf && <div className="muted" style={{ padding: 24 }}>Open a workflow from the toolbar, or create one. Creator Mode projects appear here too (Open in Node Studio).</div>}
          <ReactFlow<SfNode, RFEdge> nodes={nodes} edges={edges} nodeTypes={nodeTypes} onNodesChange={onNodesChange} onEdgesChange={onEdgesChange} onConnect={onConnect}
            onNodeDragStart={() => pushHist()} isValidConnection={c => canConnect(c as any)} onSelectionChange={onSel}
            snapToGrid snapGrid={[15, 15]} minZoom={0.1} maxZoom={1.6} deleteKeyCode={["Backspace", "Delete"]} multiSelectionKeyCode={["Shift", "Control"]}
            defaultEdgeOptions={{ style: { stroke: "#7c8aa5", strokeWidth: 1.6 } }} proOptions={{ hideAttribution: true }}>
            <Background gap={15} color="#2a3345" /><Controls /><MiniMap pannable zoomable nodeColor="#f2a93b" maskColor="#12161dcc" />
          </ReactFlow>
        </div>

        <aside className="ins" aria-label="Inspector" data-testid="inspector">
          {sel.length > 1 && <><h3>{sel.length} nodes selected</h3><div className="row"><button onClick={duplicateSel}>Duplicate</button><button className="danger" onClick={deleteSel}>Delete</button></div></>}
          {!selNode && sel.length <= 1 && <div className="muted">{wf ? <>Select a node to edit it.<br /><br />{wf.nodes.length} nodes · {wf.edges.length} edges · revision {wf.revision}{wf.customized && <><br /><span className="badge warn">customized</span> Creator wizard will not overwrite this graph.</>}</> : "No workflow open."}</div>}
          {selNode && <Inspector node={selNode} rtv={selRt} nodes={nodes} edges={edges} detail={detail} approve={approve} canApprove={!!runId && selRt?.status === "waiting_approval"}
            edit={editNode} setInput={setInput} del={deleteSel} dup={duplicateSel} issues={issues.filter(i => i.nodeId === selNode.id)} runNode={() => run([selNode.id])} running={running} />}
        </aside>

        <section className="log" aria-label="Job log and preview">
          <div className="tabs">
            {(["log", "issues", "preview", "history"] as const).map(t => <button key={t} className={`tab ${tab === t ? "active" : ""}`} onClick={() => setTab(t)} data-testid={`tab-${t}`}>{t === "issues" ? `Issues${issues.length ? ` (${issues.length})` : ""}` : t[0].toUpperCase() + t.slice(1)}</button>)}
            <span className="grow" />{runId && <span className="muted mono">run {runId}</span>}{waiting.length > 0 && <span className="badge waiting_approval" style={{ marginLeft: 8 }}>awaiting approval: {waiting.join(", ")}</span>}
          </div>
          <div className="body mono" data-testid={`panel-${tab}`}>
            {tab === "log" && (log.length ? log.map(l => <div key={l.k} className={`line ${l.cls}`}>{l.text}</div>) : <span className="muted">No run yet. Events appear here live.</span>)}
            {tab === "issues" && (issues.length ? issues.map((i, k) => <div key={k} className={`line ${i.level === "error" ? "fail" : "warn"}`}>{i.level} [{i.code}] {i.nodeId ? `${i.nodeId}${i.port ? `.${i.port}` : ""}: ` : ""}{i.message}</div>) : <span className="muted">No validation issues.</span>)}
            {tab === "preview" && (detail?.assets.length ? <div className="row" style={{ alignItems: "flex-start", flexWrap: "wrap" }}>{detail.assets.map(a => <AssetView key={a.sha256} asset={a} label={selNode?.id} />)}</div> : <span className="muted">Select a node with finished output to preview its assets.</span>)}
            {tab === "history" && (revs.length ? revs.map(r => <div key={r.revision} className="row" style={{ marginBottom: 3 }}><span>revision {r.revision}{r.revision === wf?.revision ? " (current)" : ""}</span><span className="muted">{new Date(r.savedAt).toLocaleString()}</span>{r.revision !== wf?.revision && <button onClick={() => wf && load(wf.id, r.revision)}>Load as edit</button>}</div>) : <span className="muted">No revisions.</span>)}
          </div>
        </section>
      </div>
    </RunCtx.Provider>
  );
}

function Inspector({ node, rtv, nodes, edges, detail, approve, canApprove, edit, setInput, del, dup, issues, runNode, running }: {
  node: SfNode; rtv?: NodeRt; nodes: SfNode[]; edges: RFEdge[]; detail: NodeDetail | null; approve: (n: NodeRunView, d: "approve" | "reject") => void; canApprove: boolean;
  edit: (id: string, fn: (i: SfNode["data"]["inst"]) => SfNode["data"]["inst"], key?: string) => void; setInput: (id: string, port: string, v: string) => void; del: () => void; dup: () => void; issues: Issue[]; runNode: () => void; running: boolean;
}) {
  const def = node.data.def, inst = node.data.inst;
  const upstream = (type: string, self: string) => nodes.filter(n => n.id !== self).flatMap(n => (n.data.def?.outputs ?? []).filter(o => o.type === type).map(o => ({ key: `${n.id}::${o.key}`, label: `${n.id}.${o.key}` })));
  return (
    <div>
      <h3>{inst.label ?? def?.label ?? inst.type}</h3>
      <div className="muted mono">{inst.id} · {inst.type}@{inst.version}</div>
      {def && <p className="muted" style={{ margin: "6px 0 10px" }}>{def.description}</p>}
      {def && <div className="row" style={{ flexWrap: "wrap", marginBottom: 8 }}>{Object.entries(def.capabilities).filter(([, v]) => v).map(([k]) => <span key={k} className="badge">{k}</span>)}{def.heavy && <span className="badge">heavy</span>}{def.approval && <span className="badge waiting_approval">approval gate</span>}</div>}
      <label className="field"><span>Label</span><input aria-label="Node label" value={inst.label ?? ""} placeholder={def?.label} onChange={e => edit(inst.id, i => ({ ...i, label: e.target.value || undefined }), `label:${inst.id}`)} /></label>
      <label className="row" style={{ marginBottom: 10 }}><input type="checkbox" style={{ width: "auto" }} checked={!!inst.disabled} onChange={e => edit(inst.id, i => ({ ...i, disabled: e.target.checked || undefined }))} /> Disabled</label>

      {rtv?.status && <div className="card" data-testid="node-run-info">
        <div className="lbl">Last run</div>
        <div className="row"><Badge status={rtv.status} />{rtv.cacheHit && <span className="badge cached">cache hit</span>}{rtv.startedAt && rtv.finishedAt && <span className="muted mono">{fmtMs(rtv.finishedAt - rtv.startedAt)}</span>}</div>
        {rtv.error && <div style={{ color: "var(--bad)", marginTop: 4 }}>{rtv.error}</div>}
        {detail?.cacheKey && <div className="muted mono hash" style={{ marginTop: 4 }}>cache key {detail.cacheKey.slice(0, 16)}</div>}
        {canApprove && detail?.artifactHash && <div style={{ marginTop: 8 }}>
          <div className="lbl">Artifact under review</div><div className="mono hash">{detail.artifactHash}</div>
          <div className="row" style={{ marginTop: 6 }}><button className="primary" data-testid="studio-approve" onClick={() => approve(detail as any, "approve")}>Approve this artifact</button><button className="danger" onClick={() => approve(detail as any, "reject")}>Reject</button></div>
          <div className="muted" style={{ marginTop: 4 }}>Approval is bound to this exact hash; if upstream changes, it is rejected as stale.</div></div>}
      </div>}
      {issues.map((i, k) => <div key={k} className="banner err" style={{ borderRadius: 6, marginBottom: 6 }}>{i.port ? `${i.port}: ` : ""}{i.message}</div>)}

      {def && def.inputs.length > 0 && <><div className="lbl" style={{ margin: "10px 0 4px" }}>Inputs</div>{def.inputs.map(p => {
        const cur = edges.find(e => e.target === inst.id && e.targetHandle === p.key); const opts = upstream(p.type, inst.id);
        return <label className="field" key={p.key}><span>{p.key} <code>{p.type}{p.multiple ? "[]" : ""}</code>{p.required ? " *" : ""}</span>
          {p.multiple ? <span className="muted">multiple: connect by dragging ({edges.filter(e => e.target === inst.id && e.targetHandle === p.key).length} connected)</span>
            : <select aria-label={`input ${p.key}`} value={cur ? `${cur.source}::${cur.sourceHandle}` : ""} onChange={e => setInput(inst.id, p.key, e.target.value)}><option value="">(not connected)</option>{opts.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}</select>}</label>;
      })}</>}

      <div className="lbl" style={{ margin: "10px 0 4px" }}>Parameters</div>
      {def ? <ParamForm schema={def.paramsSchema} params={inst.params} onChange={(k, v) => edit(inst.id, i => { const p = { ...i.params }; if (v === undefined) delete p[k]; else p[k] = v; return { ...i, params: p }; }, `p:${inst.id}:${k}`)} /> : <div className="muted">Unknown type: parameters unavailable.</div>}
      <div className="row" style={{ marginTop: 10, flexWrap: "wrap" }}><button onClick={runNode} disabled={running}>Run this + ancestors</button><button onClick={dup}>Duplicate</button><button className="danger" onClick={del}>Delete</button></div>
    </div>
  );
}

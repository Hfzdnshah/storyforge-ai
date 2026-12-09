import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { ApiError } from "./api";

/** Plain-language message for the user + the raw detail kept for the diagnostics log. */
export interface Friendly { title: string; hint?: string; detail: string }

const HINTS: Record<string, [string, string]> = {
  STALE_APPROVAL: ["This approval is out of date", "The artifact changed after you opened it. Review the current version and approve again."],
  STALE_REVISION: ["The project changed elsewhere", "Reload to get the latest version before saving."],
  REVISION_CONFLICT: ["The project changed elsewhere", "Reload to get the latest version before saving."],
  NOT_FOUND: ["Not found", "It may have been deleted. Go back to the dashboard and pick another project."],
  VALIDATION_FAILED: ["Something in the project needs fixing", "Open Node Studio and check the Issues tab."],
};

/** Translate any thrown value into a message a beginner can act on. Technical detail is never dropped, only moved to the log. */
export function explain(e: unknown): Friendly {
  if (e instanceof ApiError) {
    const detail = `${e.status} ${e.code}: ${e.message}`;
    const h = HINTS[e.code];
    if (h) return { title: h[0], hint: h[1], detail };
    if (e.status === 403) return { title: "Request blocked", hint: "StoryForge only accepts requests from this computer.", detail };
    if (e.status >= 500) return { title: "StoryForge hit a problem", hint: "Open the Log panel for details, then try again.", detail };
    return { title: e.message.length < 140 ? e.message : "The request was rejected", hint: "Open the Log panel for details.", detail };
  }
  const msg = String((e as any)?.message ?? e);
  if (/failed to fetch|networkerror|load failed/i.test(msg)) return { title: "Can't reach the StoryForge server", hint: "Check that `npm run api` is still running, then retry.", detail: msg };
  return { title: "Something went wrong", hint: "Open the Log panel for details.", detail: msg };
}

export type Level = "info" | "ok" | "warn" | "error";
export interface LogEntry { id: number; at: number; level: Level; source: string; message: string; detail?: string }
export interface Toast { id: number; level: Level; title: string; hint?: string; action?: { label: string; run: () => void } }

// Diagnostics store lives outside React so any module can log without a provider.
let entries: LogEntry[] = []; let seq = 0; const subs = new Set<() => void>();
const emit = () => subs.forEach(f => f());
export function logDiag(level: Level, source: string, message: string, detail?: string) {
  entries = [...entries.slice(-499), { id: ++seq, at: Date.now(), level, source, message, detail }]; emit();
}
export const clearLog = () => { entries = []; emit(); };
const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };
export const useLog = () => useSyncExternalStore(subscribe, () => entries);

interface Ctx { toasts: Toast[]; push: (t: Omit<Toast, "id">) => void; dismiss: (id: number) => void; fail: (e: unknown, source: string, action?: Toast["action"]) => Friendly; ok: (title: string) => void }
const NotifyCtx = createContext<Ctx | null>(null);
export const useNotify = () => { const c = useContext(NotifyCtx); if (!c) throw new Error("NotifyProvider missing"); return c; };

export function NotifyProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  const dismiss = useCallback((id: number) => setToasts(t => t.filter(x => x.id !== id)), []);
  const push = useCallback((t: Omit<Toast, "id">) => {
    const id = ++seq; setToasts(l => [...l.slice(-3), { ...t, id }]);
    if (t.level !== "error" && !t.action) setTimeout(() => dismiss(id), 5000);
  }, [dismiss]);
  const fail = useCallback((e: unknown, source: string, action?: Toast["action"]) => {
    const f = explain(e); logDiag("error", source, f.title, f.detail); push({ level: "error", title: f.title, hint: f.hint, action }); return f;
  }, [push]);
  const ok = useCallback((title: string) => { logDiag("ok", "ui", title); push({ level: "ok", title }); }, [push]);
  const value = useMemo(() => ({ toasts, push, dismiss, fail, ok }), [toasts, push, dismiss, fail, ok]);
  return <NotifyCtx.Provider value={value}>{children}<Toasts /></NotifyCtx.Provider>;
}

function Toasts() {
  const { toasts, dismiss } = useNotify();
  return (
    <div className="toasts" role="region" aria-label="Notifications">
      {toasts.map(t => (
        <div key={t.id} className={`toast ${t.level}`} role={t.level === "error" ? "alert" : "status"} data-testid="toast">
          <div className="grow"><b>{t.title}</b>{t.hint && <div className="muted">{t.hint}</div>}</div>
          {t.action && <button onClick={() => { t.action!.run(); dismiss(t.id); }}>{t.action.label}</button>}
          <button className="ghost" aria-label="Dismiss" onClick={() => dismiss(t.id)}>×</button>
        </div>
      ))}
    </div>
  );
}

/** Dedicated diagnostics panel: full technical detail, newest last. */
export function LogPanel({ onClose }: { onClose: () => void }) {
  const log = useLog(); const [filter, setFilter] = useState<Level | "all">("all");
  const shown = filter === "all" ? log : log.filter(l => l.level === filter);
  useEffect(() => { const el = document.getElementById("diag-end"); el?.scrollIntoView({ block: "nearest" }); }, [shown.length]);
  return (
    <section className="diag" aria-label="Diagnostics log" data-testid="diag-panel">
      <div className="row diag-bar">
        <b>Diagnostics</b>
        {(["all", "error", "warn", "info"] as const).map(l => <button key={l} className={`tab sm ${filter === l ? "active" : ""}`} onClick={() => setFilter(l)}>{l}</button>)}
        <span className="grow" />
        <button className="ghost" onClick={() => navigator.clipboard?.writeText(log.map(l => `${new Date(l.at).toISOString()} ${l.level} [${l.source}] ${l.message}${l.detail ? ` :: ${l.detail}` : ""}`).join("\n"))}>Copy</button>
        <button className="ghost" onClick={clearLog}>Clear</button>
        <button className="ghost" aria-label="Close log" onClick={onClose}>×</button>
      </div>
      <div className="diag-body mono">
        {shown.length === 0 && <div className="muted">Nothing logged yet.</div>}
        {shown.map(l => <div key={l.id} className={`line ${l.level}`}><span className="muted">{new Date(l.at).toLocaleTimeString()}</span> [{l.source}] {l.message}{l.detail && <div className="muted">{l.detail}</div>}</div>)}
        <div id="diag-end" />
      </div>
    </section>
  );
}

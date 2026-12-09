const SECRET_KEY = /(api[_-]?key|secret|token|passw(or)?d|authorization|bearer|credential|private[_-]?key|cookie)/i;
const SECRET_VALUE = /^(sk-[A-Za-z0-9_-]{16,}|Bearer\s+\S{8,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[abp]-[A-Za-z0-9-]{10,})/;
const ABS_PATH = /^(\/[^\s\/]+(\/[^\s]*)*|[A-Za-z]:[\\/][^\s]*|\\\\[^\s]+)$/;
export interface Stripped { nodeId: string; path: string; reason: "secret" | "absolute-path" }

function walk(v: unknown, p: string, nodeId: string, out: Stripped[], stripPaths: boolean): unknown {
  if (Array.isArray(v)) return v.map((x, i) => walk(x, `${p}[${i}]`, nodeId, out, stripPaths));
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_KEY.test(k)) { out.push({ nodeId, path: `${p}.${k}`, reason: "secret" }); continue; }
      o[k] = walk(x, `${p}.${k}`, nodeId, out, stripPaths);
    }
    return o;
  }
  if (typeof v === "string") {
    if (SECRET_VALUE.test(v)) { out.push({ nodeId, path: p, reason: "secret" }); return undefined; }
    if (stripPaths && ABS_PATH.test(v)) { out.push({ nodeId, path: p, reason: "absolute-path" }); return undefined; }
  }
  return v;
}
/** Removes secret-looking keys/values (and optionally absolute paths) from node params of a raw workflow object. Never mutates input. */
export function sanitizeWorkflow<T>(raw: T, stripPaths: boolean): { workflow: T; stripped: Stripped[] } {
  const stripped: Stripped[] = [];
  const w: any = JSON.parse(JSON.stringify(raw));
  if (w && Array.isArray(w.nodes)) for (const n of w.nodes) if (n && typeof n === "object" && n.params && typeof n.params === "object") n.params = walk(n.params, "params", String(n.id), stripped, stripPaths);
  return { workflow: w, stripped };
}
export const WORKFLOW_TOP_KEYS = ["schemaVersion", "id", "revision", "name", "nodes", "edges", "outputs", "viewport", "groups", "annotations", "customized", "meta"];

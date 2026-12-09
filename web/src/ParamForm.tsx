import { useState } from "react";
import type { JsonSchema } from "./api";

/** Inspector form generated from the node's JSON schema (src/api/jsonschema.ts). Unknown shapes fall back to JSON. */
export function ParamForm({ schema, params, onChange }: { schema: JsonSchema; params: Record<string, unknown>; onChange: (key: string, value: unknown) => void }) {
  const props = schema.properties ?? {};
  const keys = Object.keys(props);
  if (!keys.length) return <div className="muted">No parameters.</div>;
  return <>{keys.map(k => <ParamField key={k} name={k} schema={props[k]} required={!!schema.required?.includes(k)} value={params[k]} onChange={v => onChange(k, v)} />)}</>;
}

function ParamField({ name, schema, required, value, onChange }: { name: string; schema: JsonSchema; required: boolean; value: unknown; onChange: (v: unknown) => void }) {
  const [jsonErr, setJsonErr] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const lbl = `${name}${required ? " *" : ""}`;
  const ph = schema.default !== undefined ? `default ${JSON.stringify(schema.default)}` : undefined;
  let ctl: React.ReactNode;
  if (schema.enum) ctl = <select aria-label={name} value={value === undefined ? "" : String(value)} onChange={e => onChange(e.target.value === "" ? undefined : e.target.value)}>{!required && <option value="">{ph ?? "(unset)"}</option>}{schema.enum.map(o => <option key={String(o)} value={String(o)}>{String(o)}</option>)}</select>;
  else if (schema.type === "boolean") ctl = <input aria-label={name} type="checkbox" style={{ width: "auto" }} checked={value === undefined ? !!schema.default : !!value} onChange={e => onChange(e.target.checked)} />;
  else if (schema.type === "number" || schema.type === "integer") ctl = <input aria-label={name} type="number" step={schema.type === "integer" ? 1 : "any"} min={schema.minimum} max={schema.maximum} placeholder={ph} value={value === undefined ? "" : String(value)} onChange={e => onChange(e.target.value === "" ? undefined : Number(e.target.value))} />;
  else if (schema.type === "string") ctl = <input aria-label={name} type="text" placeholder={ph} value={(value as string) ?? ""} onChange={e => onChange(e.target.value === "" ? undefined : e.target.value)} />;
  else ctl = <>
    <textarea aria-label={name} className="mono" rows={5} placeholder={ph} value={draft ?? (value === undefined ? "" : JSON.stringify(value, null, 1))}
      onChange={e => { setDraft(e.target.value); if (e.target.value.trim() === "") { setJsonErr(null); onChange(undefined); return; } try { onChange(JSON.parse(e.target.value)); setJsonErr(null); } catch (x: any) { setJsonErr(x.message); } }}
      onBlur={() => { if (!jsonErr) setDraft(null); }} />
    {jsonErr && <div style={{ color: "var(--bad)" }}>invalid JSON: {jsonErr}</div>}
  </>;
  return <label className="field"><span>{lbl}{schema.minimum !== undefined || schema.maximum !== undefined ? ` (${schema.minimum ?? ""}..${schema.maximum ?? ""})` : ""}</span>{ctl}</label>;
}

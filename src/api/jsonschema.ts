import { z } from "zod";

/** Small zod(v3) -> JSON Schema (draft-07-ish) converter, enough for node paramsSchema. Unknown shapes degrade to `{}`. */
export function zodToJsonSchema(s: z.ZodTypeAny): Record<string, unknown> {
  const d: any = (s as any)._def; const desc = s.description ? { description: s.description } : {};
  switch (d.typeName) {
    case "ZodString": { const o: any = { type: "string", ...desc }; for (const c of d.checks ?? []) { if (c.kind === "min") o.minLength = c.value; else if (c.kind === "max") o.maxLength = c.value; else if (c.kind === "regex") o.pattern = c.regex.source; else if (c.kind === "email") o.format = "email"; else if (c.kind === "url") o.format = "uri"; } return o; }
    case "ZodNumber": { const o: any = { type: "number", ...desc }; for (const c of d.checks ?? []) { if (c.kind === "int") o.type = "integer"; else if (c.kind === "min") o[c.inclusive ? "minimum" : "exclusiveMinimum"] = c.value; else if (c.kind === "max") o[c.inclusive ? "maximum" : "exclusiveMaximum"] = c.value; } return o; }
    case "ZodBoolean": return { type: "boolean", ...desc };
    case "ZodNull": return { type: "null" };
    case "ZodLiteral": return { const: d.value };
    case "ZodEnum": return { type: "string", enum: [...d.values], ...desc };
    case "ZodNativeEnum": return { enum: Object.values(d.values) };
    case "ZodArray": { const o: any = { type: "array", items: zodToJsonSchema(d.type), ...desc }; if (d.minLength) o.minItems = d.minLength.value; if (d.maxLength) o.maxItems = d.maxLength.value; return o; }
    case "ZodObject": {
      const shape = d.shape(); const properties: Record<string, unknown> = {}; const required: string[] = [];
      for (const [k, v] of Object.entries<z.ZodTypeAny>(shape)) { properties[k] = zodToJsonSchema(v); if (!isOptional(v)) required.push(k); }
      return { type: "object", properties, ...(required.length ? { required } : {}), additionalProperties: d.unknownKeys === "passthrough", ...desc };
    }
    case "ZodRecord": return { type: "object", additionalProperties: zodToJsonSchema(d.valueType), ...desc };
    case "ZodUnion": return { anyOf: d.options.map(zodToJsonSchema) };
    case "ZodDiscriminatedUnion": return { anyOf: [...d.options.values()].map(zodToJsonSchema) };
    case "ZodOptional": return zodToJsonSchema(d.innerType);
    case "ZodNullable": return { anyOf: [zodToJsonSchema(d.innerType), { type: "null" }] };
    case "ZodDefault": return { ...zodToJsonSchema(d.innerType), default: d.defaultValue() };
    case "ZodEffects": return zodToJsonSchema(d.schema); // refinements cannot be expressed; validation still enforced server-side
    case "ZodReadonly": return zodToJsonSchema(d.innerType);
    case "ZodUnknown": case "ZodAny": return {};
    default: return {};
  }
}
function isOptional(s: z.ZodTypeAny): boolean { try { return s.isOptional(); } catch { return false; } }

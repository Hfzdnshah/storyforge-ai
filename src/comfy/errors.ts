export type ComfyErrorCode =
  | "CONNECTION_REFUSED" | "UNREACHABLE" | "TIMEOUT" | "SSRF_BLOCKED" | "REDIRECT_BLOCKED" | "FORBIDDEN_ROUTE"
  | "MALFORMED_RESPONSE" | "HTTP_ERROR" | "NODE_ERRORS" | "MISSING_MODEL" | "MISSING_NODE" | "OUT_OF_MEMORY"
  | "EXECUTION_ERROR" | "STALE_OUTPUT" | "NO_OUTPUT" | "BAD_OUTPUT" | "JOB_LOST" | "CANCELLED" | "INVALID_GRAPH" | "UNTRUSTED_GRAPH";

export class ComfyError extends Error {
  constructor(public code: ComfyErrorCode, message: string, public detail?: unknown, public hint?: string) {
    super(message); this.name = "ComfyError";
  }
}

const HINTS: Partial<Record<ComfyErrorCode, string>> = {
  CONNECTION_REFUSED: "Start ComfyUI (default http://127.0.0.1:8188) or set COMFY_URL to its address.",
  MISSING_MODEL: "Install the model file in ComfyUI's models folder yourself (StoryForge never downloads models) or pick an installed option.",
  MISSING_NODE: "Install the required custom node yourself after reviewing its license and code (StoryForge never auto-installs).",
  OUT_OF_MEMORY: "Lower width/height/batch size or use a lighter model; ComfyUI ran out of GPU memory.",
};
export const hintFor = (c: ComfyErrorCode) => HINTS[c];

/** Classify free text from ComfyUI errors. */
export function classifyMessage(text: string): ComfyErrorCode | undefined {
  if (/out of memory|OutOfMemory|CUDA error: out of memory|allocate .*memory|MPS backend out of memory/i.test(text)) return "OUT_OF_MEMORY";
  if (/value_not_in_list|not in list/i.test(text) && /(ckpt|checkpoint|lora|vae|unet|clip|control_?net|model|_name)/i.test(text)) return "MISSING_MODEL";
  if (/missing_node_type|node type|does not exist|Node .* not found/i.test(text)) return "MISSING_NODE";
  return undefined;
}

export interface NodeErrorEntry { nodeId: string; classType?: string; errors: Array<{ type?: string; message?: string; details?: string; extra_info?: any }> }

/** Map the body of a failed POST /prompt (HTTP 400) to a ComfyError. */
export function mapPromptRejection(body: any): ComfyError {
  const nodeErrors: NodeErrorEntry[] = [];
  const ne = body && typeof body === "object" ? body.node_errors : undefined;
  if (ne && typeof ne === "object") for (const [nodeId, v] of Object.entries<any>(ne)) nodeErrors.push({ nodeId, classType: v?.class_type, errors: Array.isArray(v?.errors) ? v.errors : [] });
  const topType = body?.error?.type as string | undefined, topMsg = body?.error?.message as string | undefined;
  const flat = nodeErrors.flatMap(n => n.errors.map(e => `${n.nodeId}(${n.classType ?? "?"}): ${e.type ?? ""} ${e.message ?? ""} ${e.details ?? ""}`));
  const text = [topType, topMsg, body?.error?.details, ...flat].filter(Boolean).join(" | ");
  let code: ComfyErrorCode = nodeErrors.length ? "NODE_ERRORS" : "HTTP_ERROR";
  if (topType === "missing_node_type" || nodeErrors.some(n => n.errors.some(e => e.type === "missing_node_type"))) code = "MISSING_NODE";
  else if (nodeErrors.some(n => n.errors.some(e => e.type === "value_not_in_list" && /name|model|ckpt|lora|vae/i.test(String(e.extra_info?.input_name ?? e.details ?? e.message))))) code = "MISSING_MODEL";
  else { const c = classifyMessage(text); if (c && c !== "MISSING_NODE") code = c; }
  return new ComfyError(code, `ComfyUI rejected the prompt: ${text || "unknown reason"}`.slice(0, 1500), { nodeErrors, error: body?.error }, hintFor(code));
}

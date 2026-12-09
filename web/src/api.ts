// Typed client for the StoryForge loopback API (src/api/server.ts). No secrets ever pass through the browser.
export interface PortDef { key: string; type: string; required?: boolean; multiple?: boolean; default?: unknown }
export interface NodeType {
  type: string; version: number; label: string; category: string; description: string;
  inputs: PortDef[]; outputs: PortDef[]; capabilities: Record<string, boolean>;
  heavy: boolean; approval: boolean; available: boolean; unavailable?: string; paramsSchema: JsonSchema;
}
export interface JsonSchema { type?: string; properties?: Record<string, JsonSchema>; required?: string[]; enum?: unknown[]; default?: unknown; minimum?: number; maximum?: number; items?: JsonSchema; description?: string }
export interface WfNode { id: string; type: string; version: number; params: Record<string, unknown>; position: { x: number; y: number }; label?: string; disabled?: boolean }
export interface WfEdge { id: string; from: { nodeId: string; port: string }; to: { nodeId: string; port: string } }
export interface Workflow { schemaVersion: 1; id: string; revision: number; name: string; nodes: WfNode[]; edges: WfEdge[]; outputs: { nodeId: string; port: string }[]; viewport?: { x: number; y: number; zoom: number }; customized?: boolean; meta?: Record<string, unknown> }
export interface WorkflowSummary { id: string; name: string; revision: number; updatedAt: number; customized: boolean; creatorProjectId?: string; nodeCount: number }
export interface Issue { level: "error" | "warning"; nodeId?: string; port?: string; code: string; message: string }
export interface AssetRef { kind: "asset"; id: string; path: string; sha256: string; size: number; mime: string; width?: number; height?: number; durationMs?: number; meta?: Record<string, unknown> }
export interface NodeRunView { nodeId: string; status: string; error?: string; cacheHit: boolean; startedAt?: number; finishedAt?: number; inputHash?: string; cacheKey?: string; artifactHash?: string }
export interface RunView { id: string; workflowId: string; revision: number; status: string; interrupted?: boolean; graphHash?: string; targets: string[]; createdAt: number; updatedAt: number; error?: string; continuedFrom?: string; continuedBy?: string; nodes?: NodeRunView[] }
export interface RunEvent { seq: number; runId: string; nodeId?: string; kind: string; status?: string; data?: any; at: number }
export interface NodeDetail extends NodeRunView { runId: string; outputs?: Record<string, unknown>; assets: AssetRef[]; events: RunEvent[] }
export interface CreatorProject {
  projectId: string; workflowId: string; createdAt: number; customized: boolean; workflow: Workflow;
  latestRun: RunView | null; artifacts: { nodeId: string; asset: AssetRef }[]; pendingApprovals: { nodeId: string; artifactHash: string; reason?: string }[];
}
export interface StyleInfo { id: string; name: string; category?: string; description?: string; palette?: string[] }

export type SceneOp =
  | { op: "update"; id: string; narration?: string; captionText?: string }
  | { op: "trim"; id: string; targetFrames: number }
  | { op: "reorder"; ids: string[] }
  | { op: "regenerate"; id: string; variant?: number }
  | { op: "delete"; id: string }
  | { op: "audio"; volume: number };

export interface ProviderStatus { id: "ffmpeg" | "comfyui" | "ollama" | "tts"; name: string; role: string; state: "ready" | "needs_setup" | "unavailable"; detail: string; hint?: string; free: true; url?: string; models?: string[]; capabilities: Record<string, boolean | string> }
export interface EngineSettings { comfy: { url: string; model: string }; ollama: { url: string; model: string } }

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: any) { super(message); }
}
async function call<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, { method, headers: body !== undefined ? { "content-type": "application/json" } : undefined, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text(); let data: any; try { data = text ? JSON.parse(text) : undefined; } catch { data = { message: text.slice(0, 200) }; }
  if (!res.ok) throw new ApiError(res.status, data?.code ?? data?.error ?? "ERROR", data?.message ?? `HTTP ${res.status}`, data);
  return data as T;
}
const get = <T,>(u: string) => call<T>("GET", u), post = <T,>(u: string, b?: unknown) => call<T>("POST", u, b ?? {}), patch = <T,>(u: string, b: unknown) => call<T>("PATCH", u, b);

export const api = {
  health: () => get<any>("/api/health"),
  nodeTypes: () => get<NodeType[]>("/api/node-types"),
  styles: () => get<StyleInfo[]>("/api/styles"),
  workflows: () => get<WorkflowSummary[]>("/api/workflows"),
  workflow: (id: string, revision?: number) => get<Workflow>(`/api/workflows/${id}${revision ? `?revision=${revision}` : ""}`),
  revisions: (id: string) => get<{ revision: number; savedAt: number }[]>(`/api/workflows/${id}/revisions`),
  createWorkflow: (wf: unknown) => post<Workflow>("/api/workflows", wf),
  importWorkflow: (wf: unknown) => post<{ workflow: Workflow; stripped: unknown[]; issues: Issue[] }>("/api/workflows/import", wf),
  exportWorkflow: (id: string) => get<Workflow>(`/api/workflows/${id}/export`),
  saveWorkflow: (id: string, body: { expectedRevision: number; name?: string; nodes?: WfNode[]; edges?: WfEdge[]; outputs?: unknown[]; viewport?: unknown }) => patch<{ workflow: Workflow; issues: Issue[] }>(`/api/workflows/${id}`, body),
  validate: (id: string, revision?: number) => post<{ ok: boolean; issues: Issue[]; revision: number; graphHash?: string }>(`/api/workflows/${id}/validate`, { revision }),
  run: (id: string, revision: number, targets: string[]) => post<{ runId: string }>(`/api/workflows/${id}/runs`, { revision, ...(targets.length ? { targets } : {}) }),
  runs: (id: string) => get<RunView[]>(`/api/workflows/${id}/runs`),
  runView: (id: string) => get<RunView>(`/api/runs/${id}`),
  events: (id: string, after: number) => get<{ events: RunEvent[]; last: number; status: string }>(`/api/runs/${id}/events?after=${after}`),
  cancel: (id: string) => post<{ status: string }>(`/api/runs/${id}/cancel`),
  approve: (runId: string, b: { nodeId: string; artifactHash: string; decision: "approve" | "reject"; actor: string }) => post<{ continuedRunId?: string }>(`/api/runs/${runId}/approve`, b),
  nodeDetail: (runId: string, nodeId: string) => get<NodeDetail>(`/api/runs/${runId}/nodes/${nodeId}`),
  uploadVoice: async (file: File): Promise<{ file: string; durationSec: number }> => {
    const res = await fetch(`/api/voice/upload?name=${encodeURIComponent(file.name)}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file });
    const data: any = await res.json().catch(() => ({})); if (!res.ok) throw new ApiError(res.status, data?.code ?? "ERROR", data?.message ?? `HTTP ${res.status}`, data); return data;
  },
  seriesList: () => get<{ series: { id: string; name: string; episodes: number }[] }>("/api/series"),
  seriesCreate: (name: string, bible: SeriesBibleApi) => post<SeriesApi>("/api/series", { name, bible }),
  series: (id: string) => get<SeriesApi & { episodes: SeriesEpisodeApi[] }>(`/api/series/${id}`),
  seriesSave: (id: string, name: string, bible: SeriesBibleApi) => call<SeriesApi>("PUT", `/api/series/${id}`, { name, bible }),
  seriesAddEpisodes: (id: string, episodes: { title: string; idea: string }[], scriptEngine?: string) => post<{ results: ({ ok: true; episode: SeriesEpisodeApi } | { ok: false; title: string; error: string })[] }>(`/api/series/${id}/episodes`, { episodes, ...(scriptEngine ? { scriptEngine } : {}) }),
  seriesEpisodeSave: (id: string, eid: string, body: { title?: string; metadata?: { description: string; hashtags: string[]; notes: string } }) => patch<SeriesEpisodeApi>(`/api/series/${id}/episodes/${eid}`, body),
  seriesStart: (id: string) => post<{ started: unknown[]; skipped: { episode: number; reason: string }[] }>(`/api/series/${id}/queue/start`),
  seriesCancel: (id: string) => post<{ cancelled: unknown[] }>(`/api/series/${id}/queue/cancel`),
  publishDefaults: (id: string) => get<{ source: "series" | "project"; series?: string; episode?: number; title: string; summary: string; hashtags: string[]; language: "en" | "ms" }>(`/api/creator/projects/${id}/publish-defaults`),
  platformFit: (id: string) => get<{ rendered: boolean; platforms: PlatformFitApi[] }>(`/api/creator/projects/${id}/platform-fit`),
  analyzeReference: async (file: File): Promise<ReferenceReportApi> => {
    const res = await fetch(`/api/styles/analyze-reference?name=${encodeURIComponent(file.name)}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file });
    const d: any = await res.json().catch(() => ({})); if (!res.ok) throw new ApiError(res.status, d?.code ?? "ERROR", d?.message ?? `HTTP ${res.status}`, d); return d;
  },
  styleVariantCreate: (baseId: string, name: string, overrides: unknown) => post<{ style: { id: string; name: string }; warnings: string[] }>("/api/styles/variants", { baseId, name, overrides }),
  styleVariantDelete: (id: string) => call<void>("DELETE", `/api/styles/variants/${id}`),
  stylePreview: async (baseId: string, overrides: unknown, caption?: string): Promise<string> => {
    const res = await fetch("/api/styles/preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ baseId, overrides, ...(caption ? { caption } : {}) }) });
    if (!res.ok) { const d: any = await res.json().catch(() => ({})); throw new ApiError(res.status, d?.code ?? "ERROR", d?.message ?? `HTTP ${res.status}`, d); } return URL.createObjectURL(await res.blob());
  },
  createCreator: (body: unknown) => post<{ projectId: string; workflowId: string; revision: number; heuristic: boolean; nodeCount: number }>("/api/creator/projects", body),
  editScenes: (projectId: string, expectedRevision: number, ops: SceneOp[]) => post<{ revision: number; workflow: Workflow }>(`/api/creator/projects/${projectId}/scenes`, { expectedRevision, ops }),
  providers: () => get<{ providers: ProviderStatus[]; settings: EngineSettings }>("/api/providers"),
  saveProviders: (b: Partial<{ comfy: Partial<EngineSettings["comfy"]>; ollama: Partial<EngineSettings["ollama"]> }>) => call<EngineSettings>("PUT", "/api/providers/settings", b),
  creator: (id: string) => get<CreatorProject>(`/api/creator/projects/${id}`),
  publishAccounts: () => get<{ provider: string; dryRun: boolean; accounts: { id: string; platform: string; username?: string; idSuffix: string; canPost: boolean }[] }>("/api/publishing/accounts"),
  publishDraft: (b: unknown) => post<{ groupId: string; destinations: any[] }>("/api/publishing/drafts", b),
  publishApprove: (id: string) => post<any>(`/api/publishing/jobs/${id}/approve`, {}),
  publishDryRun: (id: string) => post<{ job: any; run?: any }>(`/api/publishing/jobs/${id}/schedule`, {}),
  publishJob: (id: string) => get<any>(`/api/publishing/jobs/${id}`),
};
export const assetUrl = (a: Pick<AssetRef, "sha256">) => `/api/assets/${a.sha256}/content`;
export const fmtMs = (ms?: number) => (ms === undefined ? "" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
export const errMsg = (e: unknown) => (e instanceof ApiError ? `${e.code}: ${e.message}` : String((e as any)?.message ?? e));

export interface SeriesBibleApi { premise: string; tone?: string; language: "en" | "ms"; styleId: string; durationSeconds: 15 | 30 | 60; characters: { name: string; look: string; notes?: string }[]; rules: string[]; hashtags: string[]; callToAction?: string; voice?: { engine: "espeak-ng" | "piper" } }
export interface SeriesApi { id: string; name: string; bible: SeriesBibleApi }
export interface SeriesEpisodeApi { id: string; number: number; title: string; idea: string; projectId: string; workflowId: string; metadata: { description: string; hashtags: string[]; notes: string }; run: null | { id: string; status: string; waitingFor?: string; error?: string } }
export interface PlatformFitApi { platform: "tiktok" | "instagram" | "youtube"; status: "ok" | "warn" | "blocked"; problems: string[]; warnings: string[]; limits: { maxDurationSec: number; maxMB: number; maxHashtags: number; maxCaption: number } }
export interface ReferenceReportApi { kind: "video" | "image"; width: number; height: number; durationSec?: number; vertical: boolean; colours: { hex: string; share: number }[]; brightness: string; saturation: string; pacing?: { cutsPerSec: number; label: string }; suggestion: { baseId: string; reason: string; overrides: { palette: { captionPlate: string; captionText: string }; motion: { transitionFrames: number } }; notes: string[] } }

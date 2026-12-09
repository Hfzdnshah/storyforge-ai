import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { StudioService } from "../api/service.js";
import type { RunQueue } from "../api/queue.js";
import { ApiError, invalid, notFound } from "../api/errors.js";
import { OllamaError, generateScript } from "../providers/ollama.js";
import { loadSettings } from "../providers/settings.js";
import { MAX_BATCH, EpisodeInput, EpisodeMeta, SeriesBible, SeriesName, SeriesStore, bibleContext, composeEpisodeBrief, type EpisodeRow } from "./series.js";

const parse = <T extends z.ZodTypeAny>(schema: T, v: unknown): z.infer<T> => { const r = schema.safeParse(v); if (!r.success) throw invalid("invalid request", { issues: r.error.issues.map(i => ({ path: i.path.join("."), message: i.message })) }); return r.data; };
const ACTIVE = new Set(["queued", "running"]);
const MAX_OLLAMA_BATCH = 5; // local LLM calls are slow and sequential: keep one request bounded

export function registerSeriesRoutes(app: FastifyInstance, d: { service: StudioService; queue: RunQueue; dataRoot: string }) {
  const store = new SeriesStore(d.service.store.db);
  const need = (id: string) => store.get(id) ?? (() => { throw notFound("series", id); })();
  /** Episode + live status of its latest run (the batch queue view). */
  const view = (e: EpisodeRow) => {
    const rid = d.service.latestRun(e.workflowId); const r: any = rid ? d.service.runView(rid) : null;
    const gate = r?.nodes?.find((n: any) => n.status === "waiting_approval")?.nodeId as string | undefined;
    return { ...e, run: r ? { id: r.id as string, status: r.status as string, ...(gate ? { waitingFor: gate } : {}), ...(r.error ? { error: String(r.error).slice(0, 300) } : {}) } : null };
  };

  app.get("/api/series", async () => ({ series: store.list() }));
  app.post("/api/series", async (req, reply) => { const b: any = req.body ?? {}; const s = store.create(parse(SeriesName, b.name), parse(SeriesBible, b.bible)); return reply.status(201).send(s); });
  app.get("/api/series/:id", async (req) => { const s = need((req.params as any).id); return { ...s, episodes: store.episodes(s.id).map(view) }; });
  app.put("/api/series/:id", async (req) => { const s = need((req.params as any).id); const b: any = req.body ?? {}; return store.update(s.id, { ...(b.name !== undefined ? { name: parse(SeriesName, b.name) } : {}), ...(b.bible !== undefined ? { bible: parse(SeriesBible, b.bible) } : {}) }); });

  /** Batch add: each item becomes a normal creator project (so every approval gate still applies). Per-item results; one bad item never blocks the others. */
  app.post("/api/series/:id/episodes", async (req, reply) => {
    const s = need((req.params as any).id); const b: any = req.body ?? {};
    const items = parse(z.array(EpisodeInput).min(1).max(MAX_BATCH), b.episodes); const ollama = b.scriptEngine === "ollama";
    if (ollama && items.length > MAX_OLLAMA_BATCH) throw invalid(`local AI scripts are generated one by one: add at most ${MAX_OLLAMA_BATCH} episodes at a time (or use the offline draft)`);
    const st = loadSettings(d.dataRoot); const results: any[] = [];
    for (const it of items) {
      try {
        let brief: any = composeEpisodeBrief(s.bible, it); let scriptSource: string | undefined;
        if (ollama && !brief.script) { const model = String(st.ollama.model || ""); try { brief = { ...brief, script: await generateScript({ url: st.ollama.url, model, title: it.title, idea: it.idea, language: s.bible.language, durationSeconds: brief.durationSeconds, context: bibleContext(s.bible) }) }; scriptSource = `ollama:${model}`; } catch (e) { if (e instanceof OllamaError) throw new ApiError(502, "BAD_REQUEST", `script engine: ${e.message}`); throw e; } }
        const p = d.service.createCreatorProject(brief, scriptSource ? { scriptSource } : {});
        const ep = store.addEpisode({ seriesId: s.id, number: store.nextNumber(s.id), title: it.title, idea: it.idea, projectId: p.projectId, workflowId: p.workflowId, metadata: EpisodeMeta.parse({ hashtags: s.bible.hashtags, description: s.bible.callToAction ?? "" }) });
        results.push({ ok: true, episode: view(ep) });
      } catch (e: any) { results.push({ ok: false, title: it.title, error: String(e?.message ?? e).slice(0, 300) }); }
    }
    return reply.status(results.some(r => r.ok) ? 201 : 422).send({ results });
  });
  app.patch("/api/series/:id/episodes/:eid", async (req) => {
    const s = need((req.params as any).id); const b: any = req.body ?? {}; const cur = store.episode(s.id, (req.params as any).eid); if (!cur) throw notFound("episode", (req.params as any).eid);
    const e = store.updateEpisode(s.id, cur.id, { ...(b.title !== undefined ? { title: parse(EpisodeInput.shape.title, b.title) } : {}), ...(b.metadata !== undefined ? { metadata: parse(EpisodeMeta, b.metadata) } : {}) }); return view(e!);
  });

  /**
   * Starts a run for each episode that has no active or waiting run. Runs go through the same single-worker queue, one at a time, and
   * stop at the first approval gate: the owner reviews every episode. Nothing is approved, exported or posted automatically.
   */
  app.post("/api/series/:id/queue/start", async (req) => {
    const s = need((req.params as any).id); const b: any = req.body ?? {}; const only = Array.isArray(b.episodeIds) ? new Set<string>(b.episodeIds.map(String)) : undefined;
    const started: any[] = [], skipped: any[] = [];
    for (const e of store.episodes(s.id)) {
      if (only && !only.has(e.id)) continue; const v = view(e);
      if (v.run && (ACTIVE.has(v.run.status) || v.run.status === "waiting_approval" || v.run.status === "succeeded")) { skipped.push({ episode: e.number, reason: v.run.status }); continue; }
      try { const runId = d.queue.enqueue(e.workflowId, undefined, []); started.push({ episode: e.number, runId }); } catch (err: any) { skipped.push({ episode: e.number, reason: String(err?.message ?? err).slice(0, 200) }); }
    }
    return { started, skipped };
  });
  /** Cancels this series' queued and running runs (a run waiting for approval is not running and is left alone). */
  app.post("/api/series/:id/queue/cancel", async (req) => {
    const s = need((req.params as any).id); const cancelled: any[] = [];
    for (const e of store.episodes(s.id)) { const v = view(e); if (v.run && ACTIVE.has(v.run.status) && d.queue.owns(v.run.id)) cancelled.push({ episode: e.number, result: d.queue.cancel(v.run.id) }); }
    return { cancelled };
  });
}

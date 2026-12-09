import type { FastifyInstance } from "fastify"; import { z } from "zod";
import { PublishingService, PublishingError } from "./service.js";
import { calendar } from "./calendar.js"; import { generateMetadata } from "./metadata.js";
import { PLATFORMS, redact, maskId } from "./provider.js";

export interface PublishingRouteDeps { service: PublishingService; /** called for authenticated actor; default 'owner'. The API agent should map the session user here. */ actorOf?: (req: any) => string }
const Media = z.object({ sha256: z.string().length(64), sizeBytes: z.number().int().nonnegative(), mime: z.string(), width: z.number().int().optional(), height: z.number().int().optional(), durationMs: z.number().optional(), origin: z.string().optional(), license: z.string().optional() });
const MetaGen = z.object({ title: z.string().min(1), summary: z.string().min(1), language: z.string().optional(), hashtags: z.array(z.string()).optional(), visibility: z.enum(["public", "unlisted", "private", "draft", "friends", "followers"]).optional(), aiGenerated: z.boolean().optional(), paidPromotion: z.boolean().optional(), madeForKids: z.boolean().optional() });
const Dest = z.object({ platform: z.enum(PLATFORMS), accountId: z.string().min(1), metadata: z.any().optional(), generate: MetaGen.optional(), scheduledAt: z.string().optional(), timezone: z.string().optional() });
const Draft = z.object({ projectId: z.string(), exportId: z.string(), assetPath: z.string(), media: Media, destinations: z.array(Dest).min(1).max(10), actor: z.string().optional() });
const RuleBody = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,60}$/), accounts: z.array(z.object({ accountId: z.string(), platform: z.enum(PLATFORMS) })).min(1), workflowRevision: z.number().int().optional(), calendar: z.object({ timezone: z.string(), quietHours: z.object({ start: z.string(), end: z.string() }).optional(), slots: z.array(z.string()).optional() }).optional(), maxPerDay: z.number().int().min(1).max(50).optional(), policy: z.object({ visibility: z.string(), mode: z.enum(["guided", "auto"]), missedSlot: z.enum(["manual_review", "skip"]) }).optional(), budget: z.object({ maxPaidUsd: z.number().min(0) }).optional(), consentScope: z.string().nullable().optional() });

export function registerPublishingRoutes(app: FastifyInstance, deps: PublishingRouteDeps) {
  const s = deps.service; const actorOf = (req: any, body?: any) => body?.actor ?? deps.actorOf?.(req) ?? "owner";
  const wrap = <T>(fn: (req: any, rep: any) => Promise<T> | T) => async (req: any, rep: any) => {
    try { return await fn(req, rep); }
    catch (e: any) {
      if (e instanceof z.ZodError) return rep.code(400).send({ error: "bad_request", issues: e.issues });
      if (e instanceof PublishingError) { const st = e.code === "not_found" ? 404 : ["duplicate_publish", "revision_conflict", "bad_state", "remote_cancel_failed"].includes(e.code) ? 409 : 400; return rep.code(st).send({ error: e.code, message: redact(e.message) }); }
      return rep.code(500).send({ error: "internal", message: redact(String(e?.message ?? e)) });
    }
  };
  const jobView = (id: string) => { const j = s.store.getJob(id); if (!j) throw new PublishingError("not_found", "job not found"); return { ...s.view(j), audit: s.store.auditLog(id).map(a => ({ at: a.at, actor: a.actor, action: a.action })) }; };

  app.get("/api/publishing/accounts", wrap(async () => ({ provider: s.provider.name, dryRun: !s.live, capabilities: s.provider.capabilities(), accounts: (await s.listAccounts()).map(a => ({ ...a, idSuffix: maskId(a.id) })) })));
  app.get("/api/publishing/jobs", wrap(async (req: any) => ({ jobs: s.store.listJobs({ status: req.query?.status, platform: req.query?.platform, accountRef: req.query?.account, groupId: req.query?.group }).map(j => s.view(j)) })));
  app.get("/api/publishing/jobs/:id", wrap(async (req: any) => jobView(req.params.id)));
  app.get("/api/publishing/calendar", wrap(async (req: any) => { const q = z.object({ view: z.enum(["day", "week", "month"]).default("week"), date: z.string(), tz: z.string().optional(), account: z.string().optional(), platform: z.string().optional() }).parse(req.query); return calendar(s, { view: q.view, date: q.date, timezone: q.tz, accountId: q.account, platform: q.platform }); }));
  app.get("/api/publishing/rules", wrap(async () => ({ killSwitch: s.killSwitch(), rules: s.store.listRules() })));

  app.post("/api/publishing/probe", wrap(async () => { const caps = s.provider.capabilities(); let accounts: any[] = []; let error: string | undefined; try { accounts = (await s.listAccounts()).map(a => ({ platform: a.platform, username: a.username, idSuffix: maskId(a.id), canPost: a.canPost, needsReconnect: a.needsReconnect, issues: a.issues })); } catch (e: any) { error = redact(e.message); }
    return { provider: s.provider.name, dryRun: !s.live, tokenConfigured: Boolean((s.provider as any).tokenConfigured ?? true), readOnly: true, capabilities: caps, accounts, error }; }));
  app.post("/api/publishing/drafts", wrap(async (req: any, rep: any) => { const b = Draft.parse(req.body); const destinations = b.destinations.map(d => ({ platform: d.platform, accountId: d.accountId, scheduledAt: d.scheduledAt, timezone: d.timezone, metadata: d.metadata ?? generateMetadata({ platform: d.platform, ...(d.generate ?? (() => { throw new PublishingError("bad_request", "metadata or generate required"); })()) }) }));
    const r = await s.createFanout({ projectId: b.projectId, exportId: b.exportId, assetPath: b.assetPath, media: b.media, destinations, actor: actorOf(req, b) }); return rep.code(201).send({ groupId: r.groupId, destinations: r.destinations.map(d => ({ platform: d.platform, error: d.error, job: d.job && s.view(d.job) })) }); }));
  app.post("/api/publishing/jobs/:id/approve", wrap(async (req: any) => { const b = z.object({ actor: z.string().optional(), ttlMs: z.number().int().positive().optional() }).parse(req.body ?? {}); const r = await s.approve(req.params.id, { actor: actorOf(req, b), ttlMs: b.ttlMs }); return { job: s.view(r.job), consent: { id: r.consent.id, expiresAt: r.consent.expiresAt, schedule: r.consent.schedule } }; }));
  app.post("/api/publishing/jobs/:id/schedule", wrap(async (req: any) => { const b = z.object({ actor: z.string().optional(), at: z.string().optional(), timezone: z.string().optional(), submit: z.boolean().default(true) }).parse(req.body ?? {}); const a = actorOf(req, b); let j = s.store.getJob(req.params.id); if (!j) throw new PublishingError("not_found", "job not found");
    if (b.at) j = ["scheduled", "needs_attention", "failed"].includes(j.status) ? await s.reschedule(j.id, b.at, { actor: a, timezone: b.timezone }) : s.setSchedule(j.id, b.at, a, b.timezone);
    const r = b.submit && j.status === "eligible" ? await s.run(j.id, { actor: a }) : undefined; return { job: jobView(j.id), run: r }; }));
  app.post("/api/publishing/jobs/:id/cancel", wrap(async (req: any) => { const r = await s.cancel(req.params.id, { actor: actorOf(req, req.body) }); return { job: s.view(r.job), remoteCancelFailed: r.remoteCancelFailed ?? false, error: r.error }; }));
  app.post("/api/publishing/jobs/:id/reconcile", wrap(async (req: any) => ({ job: s.view(await s.reconcile(req.params.id)) })));
  app.post("/api/publishing/jobs/:id/retry", wrap(async (req: any) => { const b = z.object({ actor: z.string().optional(), confirmNotPostedRemotely: z.boolean().optional() }).parse(req.body ?? {}); return { job: s.view(await s.retry(req.params.id, { actor: actorOf(req, b), confirmNotPostedRemotely: b.confirmNotPostedRemotely })) }; }));
  app.post("/api/publishing/rules", wrap(async (req: any, rep: any) => { const b = RuleBody.parse(req.body); return rep.code(201).send({ rule: s.saveRule(b as any, { actor: actorOf(req, req.body), expectedRevision: undefined }) }); }));
  app.patch("/api/publishing/rules/:id", wrap(async (req: any) => { const b = RuleBody.partial().extend({ revision: z.number().int(), enabled: z.boolean().optional(), actor: z.string().optional() }).parse(req.body); const a = actorOf(req, b); let rule = s.store.getRule(req.params.id); if (!rule) throw new PublishingError("not_found", "rule not found"); let stopped;
    const { revision, enabled, actor: _a, ...patch } = b; if (Object.keys(patch).length) rule = s.saveRule({ id: rule.id, accounts: rule.accounts, ...(patch as any) }, { actor: a, expectedRevision: revision });
    if (enabled !== undefined) { const r = await s.setRuleEnabled(rule.id, enabled, { actor: a, expectedRevision: Object.keys(patch).length ? rule.revision : revision }); rule = r.rule; stopped = r.stopped; }
    return { rule, stopped }; }));
}

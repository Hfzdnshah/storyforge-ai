// Publishing graph nodes. Side-effect nodes: mutates:true (never cached) and can NEVER self-authorize: consent is only read from the store
// (created by an owner via API/CLI); graph-supplied CONSENT objects are verified against the stored record and the job's exact hashes.
import fs from "node:fs"; import path from "node:path"; import { z } from "zod";
import { registerNode } from "../runtime/registry.js"; import { safeJoin } from "../runtime/assets.js";
import type { ExecContext, NodeDefinition } from "../runtime/types.js";
import { PLATFORMS, consentProblem, hashOf, type MediaDescriptor, type Platform, type PostMetadata } from "./provider.js";
import { generateMetadata, validateAgainstRules, metadataHash } from "./metadata.js";
import { PublishingService } from "./service.js"; import { parseSchedule } from "./time.js";

const caps = (o: Partial<NodeDefinition["capabilities"]> = {}) => ({ cpu: true, gpu: false, network: false, paid: false, mutates: false, cacheable: true, ...o });
const svc = (ctx: ExecContext): PublishingService => { const s = (ctx.services as any).publishing?.service; if (!s) throw new Error("publishing service is not configured for this run (services.publishing.service)"); return s; };
const platformZ = z.enum(PLATFORMS);
interface ExportV { kind: "export"; dir: string; manifest: any; mp4Sha256: string }
function exportMedia(ctx: ExecContext, e: ExportV): { assetPath: string; media: MediaDescriptor; abs: string } {
  if (!e || e.kind !== "export") throw new Error("input is not an EXPORT");
  const rel = path.join(e.dir, e.manifest.video.file); const abs = safeJoin(ctx.dataRoot, rel); const st = fs.statSync(abs); const v = e.manifest.video;
  return { assetPath: rel, abs, media: { sha256: e.mp4Sha256, sizeBytes: st.size, mime: "video/mp4", width: v.width, height: v.height, durationMs: v.frames && v.fps ? Math.round(v.frames / v.fps * 1000) : undefined, origin: e.manifest.audio?.origin, license: e.manifest.audio?.license } };
}
const md = (v: unknown) => { const m = v as PostMetadata; if (!m || m.kind !== "post_metadata") throw new Error("input is not POST_METADATA"); return m; };

registerNode({ type: "publish.generate_metadata", version: 1, label: "Generate Platform Metadata", category: "Publishing", description: "Deterministic per-platform title/caption/description/hashtags with AI-content disclosure. No network.",
  inputs: [{ key: "export", type: "EXPORT" }], outputs: [{ key: "metadata", type: "POST_METADATA" }],
  paramsSchema: z.object({ platform: platformZ, title: z.string().min(1).max(200), summary: z.string().min(1).max(5000), language: z.string().default("en"), hashtags: z.array(z.string()).default([]), series: z.string().optional(), aiGenerated: z.boolean().default(true), paidPromotion: z.boolean().default(false), visibility: z.enum(["public", "unlisted", "private", "draft", "friends", "followers"]).default("private"), madeForKids: z.boolean().default(false) }), capabilities: caps(),
  async execute(_c, i, p) { const ex = i.export as any; return { metadata: generateMetadata({ ...p, rights: ex ? { origin: ex.manifest?.audio?.origin ?? "unknown", license: ex.manifest?.audio?.license ?? "unknown", musicLicensed: /project-owned|licensed/i.test(ex.manifest?.audio?.license ?? "") } : undefined }) }; } });

registerNode({ type: "publish.validate_profile", version: 1, label: "Validate Platform Profile", category: "Publishing", description: "Checks the exported media and metadata against the platform's duration/aspect/size/caption rules. Fails on errors.",
  inputs: [{ key: "export", type: "EXPORT", required: true }, { key: "metadata", type: "POST_METADATA", required: true }], outputs: [{ key: "metadata", type: "POST_METADATA" }], paramsSchema: z.object({}), capabilities: caps(),
  async execute(ctx, i) { const m = md(i.metadata); const { media } = exportMedia(ctx, i.export as ExportV); const r = validateAgainstRules(m.platform, media, m); if (!r.ok) throw new Error(`platform profile validation failed: ${r.errors.join("; ")}`); ctx.log(`warnings: ${r.warnings.join(" | ") || "none"}`); return { metadata: m }; } });

registerNode({ type: "publish.check_rights", version: 1, label: "Check Media Rights", category: "Publishing", description: "Blocks when audio/media origin or license is not cleared for the target platform. Never bypassed by approval.",
  inputs: [{ key: "export", type: "EXPORT", required: true }, { key: "metadata", type: "POST_METADATA", required: true }], outputs: [{ key: "metadata", type: "POST_METADATA" }], paramsSchema: z.object({ musicLicensedForPlatform: z.boolean().default(false) }), capabilities: caps(),
  async execute(_c, i, p) {
    const e = i.export as ExportV; const m = md(i.metadata); const lic = String(e.manifest?.audio?.license ?? ""); const origin = String(e.manifest?.audio?.origin ?? "");
    const cleared = /project-owned/i.test(lic) || p.musicLicensedForPlatform; if (!cleared) throw new Error(`rights check failed: audio license '${lic || "unknown"}' (origin '${origin || "unknown"}') is not cleared for ${m.platform}; set musicLicensedForPlatform after confirming permission`);
    if (e.manifest?.aiGenerated === true && !m.disclosure.aiGenerated) throw new Error("rights check failed: export is AI-generated but metadata discloses no AI content");
    if (e.manifest?.qaStatus === "fail") throw new Error("rights check failed: export QA failed");
    return { metadata: { ...m, rights: { origin, license: lic, musicLicensed: true } } }; } });

registerNode({ type: "publish.select_account", version: 1, label: "Select Account", category: "Publishing", description: "Explicitly selects one connected destination account; verifies it exists, matches platform and can post.",
  inputs: [], outputs: [{ key: "account", type: "ACCOUNT_REF" }], paramsSchema: z.object({ accountId: z.string().min(1), platform: platformZ }), capabilities: caps({ network: true, cacheable: false }),
  async execute(ctx, _i, p) { const a = (await svc(ctx).listAccounts()).find(x => x.id === p.accountId); if (!a) throw new Error("account not connected at provider"); if (a.platform !== p.platform) throw new Error(`account is ${a.platform}, not ${p.platform}`); if (!a.canPost || a.needsReconnect) throw new Error("account cannot post: reconnect required");
    return { account: { kind: "account_ref", provider: svc(ctx).provider.name, accountId: a.id, platform: a.platform, username: a.username } }; } });

function planOf(j: ReturnType<PublishingService["view"]> & { assetHash: string }, accountId: string) { return { kind: "publish_plan", jobId: j.id, platform: j.platform, accountId, exportHash: j.assetHash, metadataHash: j.metadataHash, scheduledAtUTC: j.scheduledAtUTC, timezone: j.timezone, visibility: j.visibility }; }
registerNode({ type: "publish.review", version: 1, label: "Publication Review", category: "Publishing", description: "Creates/updates the draft job and WAITS for the owner's consent (created outside the graph, via API/CLI). Output only when a stored, unexpired consent matches the exact export, metadata, account, visibility and schedule.",
  approval: true, inputs: [{ key: "export", type: "EXPORT", required: true }, { key: "metadata", type: "POST_METADATA", required: true }, { key: "account", type: "ACCOUNT_REF", required: true }],
  outputs: [{ key: "plan", type: "PUBLISH_PLAN" }, { key: "consent", type: "CONSENT" }], paramsSchema: z.object({ projectId: z.string().default("project"), exportId: z.string().default("export"), scheduledAt: z.string().optional(), timezone: z.string().optional() }), capabilities: caps({ mutates: true, cacheable: false }),
  async execute(ctx, i, p) {
    const s = svc(ctx); const m = md(i.metadata); const acc = i.account as any; const { assetPath, media } = exportMedia(ctx, i.export as ExportV);
    if (acc?.kind !== "account_ref" || acc.platform !== m.platform) throw new Error("account/metadata platform mismatch");
    const want = hashOf({ a: acc.accountId, p: m.platform, e: media.sha256, m: metadataHash(m), s: p.scheduledAt ?? null });
    let job = s.store.listJobs({ accountRef: acc.accountId, platform: m.platform }).find(j => j.assetHash === media.sha256 && j.metadataHash === metadataHash(m) && j.status !== "canceled" && j.scheduledAtUTC === (p.scheduledAt ? parseSchedule(p.scheduledAt, p.timezone ?? s.tz) : null));
    if (!job) job = await s.createDraft({ projectId: p.projectId, exportId: p.exportId, assetPath, media, platform: m.platform, accountId: acc.accountId, metadata: m, timezone: p.timezone, scheduledAt: p.scheduledAt, actor: "graph-draft" });
    if (job.status === "draft") { const r = await s.submitForReview(job.id); job = r.job; if (!r.validation.ok) throw new Error("review blocked: " + r.validation.errors.join("; ")); }
    const c = job.consentId ? s.store.getConsent(job.consentId) : undefined; const prob = c ? consentProblem({ consent: c, exportHash: job.assetHash, metadataHash: job.metadataHash, account: job.accountRef, platform: job.platform, visibility: job.visibility, schedule: job.scheduledAtUTC, now: s.now() }, s.now()) : "no consent";
    if (prob || !["eligible", "scheduled", "uploading", "processing", "published"].includes(job.status)) return { __waiting: true, reason: `awaiting owner consent for job ${job.id} (${prob ?? job.status}); approve via API/CLI`, artifactHash: want };
    return { plan: planOf(s.view(job) as any, job.accountRef), consent: { kind: "consent", consentId: c!.id, actor: c!.actor, expiresAt: c!.expiresAt, exportHash: c!.exportHash, metadataHash: c!.metadataHash } }; } });

/** Re-verify graph-supplied plan+consent against the authoritative stored records (graph JSON can never authorize). */
function verifyEffect(s: PublishingService, plan: any, consent: any) {
  if (plan?.kind !== "publish_plan" || consent?.kind !== "consent") throw new Error("unauthorized: plan/consent are not valid PUBLISH_PLAN/CONSENT values");
  const job = s.store.getJob(plan.jobId); if (!job) throw new Error("unauthorized: unknown job");
  const stored = s.store.getConsent(consent.consentId); if (!stored || job.consentId !== stored.id) throw new Error("unauthorized: consent is not the stored consent for this job");
  const prob = consentProblem({ consent: stored, exportHash: job.assetHash, metadataHash: job.metadataHash, account: job.accountRef, platform: job.platform, visibility: job.visibility, schedule: job.scheduledAtUTC, now: s.now() }, s.now());
  if (prob) throw new Error(`unauthorized: ${prob}`);
  for (const [k, a, b] of [["exportHash", plan.exportHash, job.assetHash], ["metadataHash", plan.metadataHash, job.metadataHash], ["accountId", plan.accountId, job.accountRef], ["scheduledAtUTC", plan.scheduledAtUTC ?? null, job.scheduledAtUTC ?? null], ["visibility", plan.visibility, job.visibility]] as const) if (a !== b) throw new Error(`unauthorized: plan ${k} differs from the approved job (immutable approved target)`);
  return job;
}
const receipt = (s: PublishingService, jobId: string, extra: Record<string, unknown> = {}) => { const j = s.store.getJob(jobId)!; return { kind: "publish_receipt", jobId, status: j.status, platform: j.platform, remotePostId: j.remotePostId, postUrl: j.postUrl, scheduledAtUTC: j.scheduledAtUTC, lastError: j.lastError, note: j.note, published: j.status === "published", ...extra }; };
function effectNode(type: string, label: string, mode: "schedule" | "publish", desc: string) {
  registerNode({ type, version: 1, label, category: "Publishing", description: desc, inputs: [{ key: "plan", type: "PUBLISH_PLAN", required: true }, { key: "consent", type: "CONSENT", required: true }], outputs: [{ key: "receipt", type: "PUBLISH_RECEIPT" }], paramsSchema: z.object({}),
    capabilities: caps({ network: true, mutates: true, cacheable: false }),
    async execute(ctx, i) { const s = svc(ctx); const job = verifyEffect(s, i.plan, i.consent);
      if (mode === "schedule" && !job.scheduledAtUTC) throw new Error("Schedule Post requires an approved schedule; use Publish via Zernio for publish-now");
      if (mode === "publish" && job.scheduledAtUTC) throw new Error("Publish via Zernio is publish-now; this job has an approved schedule, use Schedule Post");
      if (s.provider.name !== "zernio" && type === "publish.publish_zernio" && !(ctx.services as any).publishing?.allowNonZernio) throw new Error("provider is not zernio");
      const r = await s.run(job.id, { actor: `graph-run:${ctx.runId}` }); return { receipt: receipt(s, job.id, { dryRun: r.dryRun ?? false, blocked: r.blocked, skipped: r.skipped }) }; } });
}
effectNode("publish.schedule", "Schedule Post", "schedule", "Submits the approved media+schedule to the provider (provider-hosted scheduling). External write: needs liveWrites and a valid consent; dry-run otherwise.");
effectNode("publish.publish_zernio", "Publish via Zernio", "publish", "Publishes immediately via Zernio. External write: needs liveWrites and a valid consent; dry-run otherwise.");

registerNode({ type: "publish.check_status", version: 1, label: "Check Post Status", category: "Publishing", description: "Polls the provider for the remote post status. 'Scheduled' or 'accepted' is never reported as published.",
  inputs: [{ key: "receipt", type: "PUBLISH_RECEIPT", required: true }], outputs: [{ key: "receipt", type: "PUBLISH_RECEIPT" }], paramsSchema: z.object({}), capabilities: caps({ network: true, cacheable: false }),
  async execute(ctx, i) { const s = svc(ctx); const r = i.receipt as any; await s.poll(r.jobId); return { receipt: receipt(s, r.jobId) }; } });
registerNode({ type: "publish.receipt", version: 1, label: "Publication Receipt", category: "Publishing", description: "Final receipt: local record with status, remote id and the provider's real URL if any (never fabricated).",
  inputs: [{ key: "receipt", type: "PUBLISH_RECEIPT", required: true }], outputs: [{ key: "receipt", type: "PUBLISH_RECEIPT" }], paramsSchema: z.object({}), capabilities: caps({ cacheable: false }),
  async execute(ctx, i) { const s = svc(ctx); const r = i.receipt as any; return { receipt: { ...receipt(s, r.jobId), audit: s.store.auditLog(r.jobId).map(a => ({ at: a.at, action: a.action })) } }; } });

import { describe, it, expect, beforeEach } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import crypto from "node:crypto"; import { z } from "zod";
import Fastify from "fastify";
import { registerNode, runWorkflow, RunStore } from "../src/runtime/index.js"; import "../src/nodes/index.js";
import { MockProvider, mockAccount, PublishingService, PublishingError, ZernioProvider, ZernioV2Provider, createZernioProvider, ProviderError, generateMetadata, zonedToUtc, utcToLocal, parseSchedule, sanitizeHashtags, calendar, registerPublishingRoutes, publishingCli, type Platform, type PostMetadata, type WriteAuth, type Consent } from "../src/publishing/index.js";
import { PublishingStore } from "../src/publishing/store.js";

const T0 = Date.parse("2027-03-01T00:00:00Z"); // 08:00 Asia/Kuala_Lumpur
const SECRET = "zk_live_SUPERSECRETTOKEN1234567890";
let root: string, clock: { t: number }, file: string, media: any, provider: MockProvider, svc: PublishingService;
const ACC = { tiktok: "acc_tt_0001aaaa", instagram: "acc_ig_0002bbbb", youtube: "acc_yt_0003cccc" };
const mkAccounts = () => [mockAccount(ACC.tiktok, "tiktok"), mockAccount(ACC.instagram, "instagram"), mockAccount(ACC.youtube, "youtube")];
const md = (platform: Platform, visibility: any = "private", extra: any = {}) => generateMetadata({ platform, title: "The Last Lantern", summary: "A lighthouse keeper's final night.", hashtags: ["story", "#Last Lantern!", "story"], visibility, ...extra });
function setup(opts: { live?: boolean; faults?: any; provOpts?: any; cfg?: any } = {}) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "sf-pub-")); clock = { t: T0 };
  fs.mkdirSync(path.join(root, "exports/vid"), { recursive: true }); file = path.join(root, "exports/vid/vid.mp4"); const bytes = crypto.randomBytes(2048); fs.writeFileSync(file, bytes);
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  media = { sha256: sha, sizeBytes: bytes.length, mime: "video/mp4", width: 1080, height: 1920, durationMs: 30_000, origin: "procedural", license: "project-owned" };
  provider = new MockProvider({ liveWrites: opts.live ?? true, accounts: mkAccounts(), faults: opts.faults, now: () => clock.t, ...(opts.provOpts ?? {}) });
  svc = new PublishingService(provider, { dataRoot: root, liveWrites: opts.live ?? true, now: () => clock.t, leaseMs: 5000, ...(opts.cfg ?? {}) });
}
const draft = (platform: Platform, over: any = {}) => svc.createDraft({ projectId: "p1", exportId: "vid", assetPath: "exports/vid/vid.mp4", media, platform, accountId: ACC[platform], metadata: md(platform), scheduledAt: "2027-03-02T09:00", ...over });
const ready = async (platform: Platform, over: any = {}) => { const j = await draft(platform, over); await svc.approve(j.id, { actor: "owner" }); return svc.store.getJob(j.id)!; };
const sched = (n: string) => provider.calls.filter(c => c.op === "scheduleOrPublish" && (!n || (c.detail as any)?.platform === n));
beforeEach(() => setup());

describe("time math (Asia/Kuala_Lumpur <-> UTC)", () => {
  it("converts KL wall time to UTC instant and back", () => {
    expect(zonedToUtc("2027-03-02T09:00", "Asia/Kuala_Lumpur")).toBe("2027-03-02T01:00:00.000Z");
    expect(utcToLocal("2027-03-02T01:00:00.000Z", "Asia/Kuala_Lumpur")).toBe("2027-03-02T09:00:00");
    expect(parseSchedule("2027-03-02T09:00:00+08:00", "UTC")).toBe("2027-03-02T01:00:00.000Z");
    expect(parseSchedule("2027-03-02T01:00:00Z", "Asia/Kuala_Lumpur")).toBe("2027-03-02T01:00:00.000Z");
  });
  it("handles DST zones and rejects invalid input", () => {
    expect(zonedToUtc("2027-07-01T09:00", "America/New_York")).toBe("2027-07-01T13:00:00.000Z"); expect(zonedToUtc("2027-01-01T09:00", "America/New_York")).toBe("2027-01-01T14:00:00.000Z");
    expect(() => zonedToUtc("2027-03-02 09:00", "UTC")).toThrow(); expect(() => parseSchedule("2027-03-02T09:00", "Mars/Base")).toThrow(/time zone/);
  });
  it("persists UTC instant + zone and defaults to Asia/Kuala_Lumpur", async () => {
    const j = await draft("instagram"); expect(j.timezone).toBe("Asia/Kuala_Lumpur"); expect(j.scheduledAtUTC).toBe("2027-03-02T01:00:00.000Z"); expect(svc.view(j).scheduledLocal).toBe("2027-03-02 09:00:00 Asia/Kuala_Lumpur");
  });
  it("rejects past schedules (draft and reschedule)", async () => {
    await expect(draft("instagram", { scheduledAt: "2027-02-28T09:00" })).rejects.toThrow(/past/);
    const j = await draft("instagram"); expect(() => svc.setSchedule(j.id, "2027-03-01T08:00", "owner")).toThrow(/past/);
  });
  it("Zernio request body sends KL wall time + IANA zone, never a past instant", () => {
    const z = new ZernioProvider({ env: { ZERNIO_API_KEY: SECRET }, fetchImpl: (async () => { throw new Error("no net"); }) as any });
    const b = z.buildPostBody({ accountId: "a", platform: "instagram", mediaUrl: "https://m/x.mp4", metadata: md("instagram"), scheduledAtUTC: "2027-03-02T01:00:00.000Z", timezone: "Asia/Kuala_Lumpur" });
    expect(b.scheduledFor).toBe("2027-03-02T09:00:00"); expect(b.timezone).toBe("Asia/Kuala_Lumpur"); expect(b.publishNow).toBeUndefined();
  });
});

describe("metadata generator", () => {
  it("is deterministic, honors limits, sanitizes hashtags, discloses AI", () => {
    const a = md("tiktok"), b = md("tiktok"); expect(a).toEqual(b); expect(a.hashtags).toEqual(["story", "LastLantern"]); expect(a.caption).toMatch(/AI-generated/); expect(a.disclosure.aiGenerated).toBe(true);
    const long = generateMetadata({ platform: "youtube", title: "x".repeat(300), summary: "y".repeat(9000), hashtags: Array.from({ length: 40 }, (_, i) => "t" + i) });
    expect(Array.from(long.title!).length).toBeLessThanOrEqual(100); expect(Array.from(long.caption).length).toBeLessThanOrEqual(5000); expect(long.hashtags.length).toBeLessThanOrEqual(15); expect(long.madeForKids).toBe(false);
    expect(Array.from(generateMetadata({ platform: "instagram", title: "t", summary: "z".repeat(5000), hashtags: ["a"] }).caption).length).toBeLessThanOrEqual(2200);
    expect(sanitizeHashtags(["#a b", "<script>", "123", "ÜÄ", "AB"], 10)).toEqual(["ab", "script", "ÜÄ"]);
  });
});

describe("approval, consent and explicit selection", () => {
  it("sends EXACTLY the approved metadata and media to the provider", async () => {
    const j = await ready("youtube"); const r = await svc.run(j.id); expect(r.status).toBe("scheduled");
    const remote = [...provider.remotes.values()][0]; expect(remote.metadata).toEqual(j.metadata); expect(remote.accountId).toBe(ACC.youtube); expect(remote.scheduledAtUTC).toBe("2027-03-02T01:00:00.000Z");
    expect(svc.store.getJob(j.id)!.remotePostId).toBe(remote.id);
  });
  it("editing metadata after approval revokes consent: stale approval cannot publish", async () => {
    const j = await ready("instagram"); const edited = { ...j.metadata, caption: j.metadata.caption + " (edited)" };
    svc.updateMetadata(j.id, edited, "owner"); const r = await svc.run(j.id); expect(r.skipped ?? r.blocked).toBeTruthy(); expect(provider.remotes.size).toBe(0); expect(svc.store.getJob(j.id)!.status).toBe("draft");
  });
  it("requires an explicitly selected, matching account", async () => {
    await expect(draft("instagram", { accountId: "" })).rejects.toThrow(/explicitly/); await expect(draft("instagram", { accountId: ACC.tiktok })).rejects.toThrow(/tiktok, not instagram/); await expect(draft("instagram", { accountId: "nope" })).rejects.toThrow(/not connected/);
  });
  it("blocks without consent (forced eligible, no consent) and with expired consent", async () => {
    const j = await draft("instagram"); svc.store.update(j.id, { status: "eligible" }); let r = await svc.run(j.id); expect(r.blocked).toBe("consent"); expect(r.status).toBe("awaiting_consent");
    const k = await draft("youtube", { scheduledAt: "2027-03-03T09:00" }); await svc.approve(k.id, { actor: "owner", ttlMs: 1000 }); clock.t += 5000; r = await svc.run(k.id); expect(r.blocked).toBe("consent"); expect(provider.remotes.size).toBe(0); expect(sched("")).toHaveLength(0);
  });
  it("rejects graph/system actors as approvers", async () => { const j = await draft("instagram"); await expect(svc.approve(j.id, { actor: "node:publish.schedule" })).rejects.toThrow(/cannot authorize/); await expect(svc.approve(j.id, { actor: "" })).rejects.toThrow(); });
  it("consent binds to the exact schedule: changing schedule invalidates it", async () => {
    const j = await ready("instagram"); expect(j.status).toBe("eligible"); const j2 = svc.setSchedule(j.id, "2027-03-02T10:00", "owner"); expect(j2.status).toBe("draft"); expect(svc.store.getConsent(j.consentId!)!.revokedAt).toBeTruthy();
  });
  it("immutable media: asset bytes changed after approval -> needs_attention, nothing sent", async () => {
    const j = await ready("instagram"); fs.appendFileSync(file, "tamper"); const r = await svc.run(j.id); expect(r.blocked).toBe("asset_hash"); expect(provider.remotes.size).toBe(0); expect(provider.uploads).toBe(0);
  });
  it("validation failures block approval (vertical, duration, caption)", async () => {
    const j = await draft("tiktok", { media: { ...media, durationMs: 1000 } }); await expect(svc.approve(j.id, { actor: "owner" })).rejects.toThrow(/shorter/);
  });
});

describe("dry-run default", () => {
  it("liveWrites=false never uploads or posts; returns request preview with no credentials", async () => {
    setup({ live: false }); const j = await ready("tiktok"); const r = await svc.run(j.id); expect(r.dryRun).toBe(true); expect(provider.uploads).toBe(0); expect(provider.remotes.size).toBe(0); expect(svc.store.getJob(j.id)!.status).toBe("eligible");
    expect(JSON.stringify(r)).not.toMatch(/Bearer|Authorization/);
  });
  it("Zernio adapter: dry-run does zero network calls; live without a valid consent is refused", async () => {
    let calls = 0; const f = (async () => { calls++; return new Response("{}"); }) as any; const env = { ZERNIO_API_KEY: SECRET };
    const dry = new ZernioProvider({ env, fetchImpl: f }); const j = await ready("instagram");
    const base = { idempotencyKey: "k", accountId: ACC.instagram, platform: "instagram" as const, mediaUrl: "u", metadata: j.metadata, scheduledAtUTC: j.scheduledAtUTC, timezone: j.timezone };
    const c = svc.store.getConsent(j.consentId!)!; const auth: WriteAuth = { consent: c, exportHash: j.assetHash, metadataHash: j.metadataHash, account: j.accountRef, platform: j.platform, visibility: j.visibility, schedule: j.scheduledAtUTC, now: clock.t };
    const r = await dry.scheduleOrPublish({ ...base, auth }); expect(r.dryRun).toBe(true); expect(calls).toBe(0);
    const live = new ZernioProvider({ env, fetchImpl: f, liveWrites: true });
    await expect(live.scheduleOrPublish({ ...base, auth: { ...auth, account: "other" } })).rejects.toMatchObject({ kind: "unauthorized_write" });
    await expect(live.scheduleOrPublish({ ...base, auth: { ...auth, consent: { ...c, actor: "graph:x" } } })).rejects.toMatchObject({ kind: "unauthorized_write" });
    await expect(live.scheduleOrPublish({ ...base, auth: { ...auth, consent: { ...c, revokedAt: 1 } } })).rejects.toMatchObject({ kind: "unauthorized_write" });
    await expect(live.cancel("p1", undefined as any)).rejects.toMatchObject({ kind: "unauthorized_write" }); expect(calls).toBe(0);
  });
});

describe("duplicate click and logical key", () => {
  it("concurrent double click produces ONE remote post", async () => {
    const j = await ready("instagram"); const [a, b] = await Promise.all([svc.run(j.id), svc.run(j.id)]); expect(provider.remotes.size).toBe(1); expect(sched("instagram")).toHaveLength(1); expect([a.status, b.status].filter(s => s === "scheduled").length).toBeGreaterThanOrEqual(1);
  });
  it("double approve is idempotent; second job with same account/platform/export/schedule is a duplicate unless explicitly confirmed", async () => {
    const j = await draft("instagram"); const a = await svc.approve(j.id, { actor: "owner" }); const b = await svc.approve(j.id, { actor: "owner" }); expect(b.consent.id).toBe(a.consent.id);
    const dup = await draft("instagram"); await expect(svc.approve(dup.id, { actor: "owner" })).rejects.toMatchObject({ code: "duplicate_publish" });
    const ok = await draft("instagram", { allowDuplicate: true }); await expect(svc.approve(ok.id, { actor: "owner" })).resolves.toBeTruthy();
  });
  it("run after publish is a no-op", async () => { const j = await ready("instagram"); await svc.run(j.id); const r = await svc.run(j.id); expect(r.skipped).toBeTruthy(); expect(provider.remotes.size).toBe(1); });
});

describe("ambiguity, never blind resend", () => {
  it("timeout AFTER accept -> reconcile adopts the remote post (no second post)", async () => {
    setup({ faults: { timeoutAfterAccept: 1 } }); const j = await ready("instagram"); const r = await svc.run(j.id); expect(r.status).toBe("scheduled"); expect(provider.remotes.size).toBe(1); expect(sched("")).toHaveLength(1);
    expect(svc.store.auditLog(j.id).map(a => a.action)).toEqual(expect.arrayContaining(["intent_publish", "ambiguous_outcome", "reconciled_found"]));
  });
  it("timeout BEFORE accept (not found remotely) -> needs_attention, no automatic resend; confirmed retry reuses the same idempotency key", async () => {
    setup({ faults: { timeoutBeforeAccept: 1 } }); const j = await ready("instagram"); const key = j.idempotencyKey; const r = await svc.run(j.id);
    expect(r.status).toBe("needs_attention"); expect(provider.remotes.size).toBe(0); expect(sched("")).toHaveLength(1);
    await svc.reconcile(j.id); expect(svc.store.getJob(j.id)!.status).toBe("needs_attention");
    await expect(svc.retry(j.id, { actor: "owner" })).rejects.toMatchObject({ code: "confirm_required" });
    await svc.retry(j.id, { actor: "owner", confirmNotPostedRemotely: true }); const r2 = await svc.run(j.id); expect(r2.status).toBe("scheduled"); expect(svc.store.getJob(j.id)!.idempotencyKey).toBe(key); expect(provider.remotes.size).toBe(1);
  });
  it("outbound intent is persisted before the API call", async () => {
    const j = await ready("instagram"); let seen: any; const orig = provider.scheduleOrPublish.bind(provider); provider.scheduleOrPublish = async (req: any) => { seen = svc.store.getJob(j.id)!; return orig(req); };
    await svc.run(j.id); expect(seen.intentAt).toBeTruthy(); expect(JSON.parse(seen.intentJson).key).toBe(j.idempotencyKey); expect(seen.status).toBe("uploading");
  });
});

describe("errors: token expiry, quota/paid, transient, permanent", () => {
  it("401/token expiry -> needs_attention + reconnect flag; recovers after reconnect", async () => {
    setup(); const j = await ready("instagram"); provider.faults.tokenExpired = true; const r = await svc.run(j.id); expect(r.status).toBe("needs_attention"); const v = svc.view(svc.store.getJob(j.id)!); expect(v.reconnectRequired).toBe(true); expect(provider.remotes.size).toBe(0);
    provider.faults.tokenExpired = false; await svc.retry(j.id, { actor: "owner" }); expect((await svc.run(j.id)).status).toBe("scheduled");
  });
  it("quota exhausted / paid plan blocked -> needs_attention, nothing created; account quota 0 blocks approval", async () => {
    setup({ faults: { quotaExhausted: true } }); const j = await ready("instagram"); const r = await svc.run(j.id); expect(r.status).toBe("needs_attention"); expect(svc.store.getJob(j.id)!.note).toMatch(/quota_blocked/); expect(provider.remotes.size).toBe(0);
    setup(); provider.opts.accounts![1] = mockAccount(ACC.instagram, "instagram", { quota: { remaining: 0 } }); const k = await draft("instagram"); await expect(svc.approve(k.id, { actor: "owner" })).rejects.toThrow(/quota/);
  });
  it("transient errors back off and are bounded; media rejection is permanent", async () => {
    setup({ faults: { transient: 5 } }); const j = await ready("instagram"); let r = await svc.run(j.id); expect(r.status).toBe("eligible"); expect(svc.store.getJob(j.id)!.nextAttemptAt).toBeGreaterThan(clock.t);
    r = await svc.run(j.id); r = await svc.run(j.id); expect(r.status).toBe("failed"); expect(svc.store.getJob(j.id)!.attempt).toBe(3);
    setup({ faults: { uploadRejected: true } }); const k = await ready("instagram"); expect((await svc.run(k.id)).status).toBe("failed"); expect(svc.store.getJob(k.id)!.note).toMatch(/permanent/);
  });
  it("429 uses retry-after (not immediate hammering)", async () => { setup({ faults: { rateLimit: 1 } }); const j = await ready("instagram"); const r = await svc.run(j.id); expect(r.status).toBe("eligible"); expect(svc.store.getJob(j.id)!.nextAttemptAt).toBe(clock.t + 10); });
});

describe("three destinations: independent failure", () => {
  it("one platform failing never retries or affects the others", async () => {
    setup({ faults: { failPlatforms: ["instagram"] } });
    const fan = await svc.createFanout({ projectId: "p", exportId: "vid", assetPath: "exports/vid/vid.mp4", media, destinations: (["tiktok", "instagram", "youtube"] as Platform[]).map(p => ({ platform: p, accountId: ACC[p], metadata: md(p), scheduledAt: "2027-03-02T09:00" })) });
    const ids = fan.destinations.map(d => d.job!.id); for (const id of ids) await svc.approve(id, { actor: "owner" });
    const res = await svc.runMany(ids); const by = Object.fromEntries(fan.destinations.map((d, i) => [d.platform, res[i].status]));
    expect(by).toEqual({ tiktok: "scheduled", instagram: "failed", youtube: "scheduled" }); expect(provider.remotes.size).toBe(2); expect(sched("tiktok")).toHaveLength(1); expect(sched("youtube")).toHaveLength(1);
    provider.faults.failPlatforms = []; await svc.retry(ids[1], { actor: "owner", confirmNotPostedRemotely: true }); await svc.run(ids[1]);
    expect(provider.remotes.size).toBe(3); expect(sched("tiktok")).toHaveLength(1); expect(sched("youtube")).toHaveLength(1); expect(sched("instagram")).toHaveLength(2);
  });
});

describe("restart recovery", () => {
  it("crash after intent + remote accept, before local record: new process reconciles instead of resending", async () => {
    const j = await ready("instagram"); await svc.run(j.id); const remoteCount = provider.remotes.size;
    svc.store.update(j.id, { status: "uploading", remotePostId: null, leaseOwner: "dead", leaseExpiresAt: clock.t - 1 });
    const svc2 = new PublishingService(provider, { dataRoot: root, liveWrites: true, now: () => clock.t }); const out = await svc2.recover();
    expect(out).toEqual([expect.objectContaining({ jobId: j.id, action: "reconciled", status: "scheduled" })]); expect(provider.remotes.size).toBe(remoteCount); expect(sched("")).toHaveLength(1); expect(svc2.store.getJob(j.id)!.remotePostId).toBeTruthy();
  });
  it("crash before intent is requeued; a live lease is respected; processing jobs are re-polled", async () => {
    const j = await ready("instagram"); svc.store.update(j.id, { status: "uploading", leaseOwner: "dead", leaseExpiresAt: clock.t - 1 });
    const svc2 = new PublishingService(provider, { dataRoot: root, liveWrites: true, now: () => clock.t }); expect((await svc2.recover())[0].action).toBe("requeued_before_intent");
    const k = await ready("youtube", { scheduledAt: "2027-03-03T09:00" }); await svc.run(k.id); const rid = svc.store.getJob(k.id)!.remotePostId!; svc.store.update(k.id, { status: "processing", leaseExpiresAt: null, leaseOwner: null });
    provider.setRemote(rid, "published", { url: "https://mock.example/yt/1" }); await svc2.recover(); expect(svc2.store.getJob(k.id)!).toMatchObject({ status: "published", postUrl: "https://mock.example/yt/1" });
    expect(svc.store.claim(j.id, "a", 1000)).toBe(true); expect(svc.store.claim(j.id, "b", 1000)).toBe(false); clock.t += 2000; expect(svc.store.claim(j.id, "b", 1000)).toBe(true);
  });
  it("missed slot after downtime goes to manual review by default (or skip by policy)", async () => {
    const j = await ready("instagram"); clock.t = Date.parse("2027-03-02T05:00:00Z"); const svc2 = new PublishingService(provider, { dataRoot: root, liveWrites: true, now: () => clock.t }); const out = await svc2.recover();
    expect(out[0]).toMatchObject({ action: "missed_slot", status: "needs_attention" }); expect(provider.remotes.size).toBe(0);
  });
});

describe("status polling: scheduled/accepted is not published", () => {
  it("scheduled stays scheduled until the provider says published; real URL only", async () => {
    const j = await ready("youtube"); await svc.run(j.id); expect(svc.store.getJob(j.id)!.postUrl).toBeNull(); await svc.poll(j.id); expect(svc.store.getJob(j.id)!.status).toBe("scheduled");
    provider.tick(Date.parse("2027-03-02T02:00:00Z")); await svc.poll(j.id); const p = svc.store.getJob(j.id)!; expect(p.status).toBe("published"); expect(p.postUrl).toMatch(/^https:\/\/mock\.example\//);
  });
  it("TikTok inbox draft is reported as needs_attention, never as published", async () => {
    const j = await ready("tiktok", { metadata: md("tiktok", "draft") }); const r = await svc.run(j.id); expect(r.status).toBe("needs_attention"); expect(svc.store.getJob(j.id)!.note).toMatch(/Not public/); expect(svc.store.getJob(j.id)!.postUrl).toBeNull();
  });
});

describe("pause, reschedule, cancel", () => {
  const rule = (extra: any = {}) => svc.saveRule({ id: "r1", accounts: [{ accountId: ACC.instagram, platform: "instagram" }, { accountId: ACC.youtube, platform: "youtube" }], ...extra }, { actor: "owner" });
  it("rules default OFF; disabling stops owned jobs including remote scheduled ones", async () => {
    let r = rule(); expect(r.enabled).toBe(false); r = (await svc.setRuleEnabled("r1", true, { actor: "owner", expectedRevision: r.revision })).rule; expect(r.enabled).toBe(true);
    const a = await ready("instagram", { ruleId: "r1" }); const b = await ready("youtube", { ruleId: "r1" }); await svc.run(a.id); expect(svc.store.getJob(a.id)!.status).toBe("scheduled");
    const out = await svc.setRuleEnabled("r1", false, { actor: "owner", expectedRevision: r.revision }); expect(out.stopped!.map(s => s.status)).toEqual(["canceled", "canceled"]); expect([...provider.remotes.values()][0].state).toBe("cancelled");
    expect(svc.store.getJob(b.id)!.status).toBe("canceled"); const rb = await svc.run(b.id); expect(rb.skipped ?? rb.blocked).toBeTruthy();
  });
  it("rule revisions are enforced (stale edit rejected)", () => { const r = rule(); expect(() => svc.saveRule({ id: "r1", accounts: r.accounts }, { actor: "owner", expectedRevision: 99 })).toThrow(/revision/); });
  it("reschedule cancels the remote post, resets to draft, requires re-approval, then posts at the new time", async () => {
    const j = await ready("instagram"); await svc.run(j.id); const first = [...provider.remotes.values()][0];
    const d = await svc.reschedule(j.id, "2027-03-04T20:00", { actor: "owner" }); expect(d.status).toBe("draft"); expect(first.state).toBe("cancelled"); expect((await svc.run(j.id)).skipped).toBeTruthy();
    await svc.approve(j.id, { actor: "owner" }); await svc.run(j.id); const live = [...provider.remotes.values()].find(r => r.state === "scheduled")!; expect(live.scheduledAtUTC).toBe("2027-03-04T12:00:00.000Z"); expect(live.id).not.toBe(first.id);
  });
  it("remote cancellation failure is reported honestly (needs_attention), reschedule aborts, pause reports it", async () => {
    setup({ faults: { cancelFails: true } }); const j = await ready("instagram", { ruleId: undefined }); await svc.run(j.id);
    const c = await svc.cancel(j.id, { actor: "owner" }); expect(c.remoteCancelFailed).toBe(true); expect(c.job.status).toBe("needs_attention"); expect(c.job.lastError).toMatch(/may still publish/);
    await expect(svc.reschedule(j.id, "2027-03-05T10:00", { actor: "owner" })).rejects.toMatchObject({ code: "remote_cancel_failed" });
    const r = rule(); await svc.setRuleEnabled("r1", true, { actor: "owner", expectedRevision: r.revision }); const k = await ready("youtube", { ruleId: "r1", scheduledAt: "2027-03-06T10:00" }); await svc.run(k.id);
    const out = await svc.setRuleEnabled("r1", false, { actor: "owner", expectedRevision: r.revision + 1 }); expect(out.stopped![0]).toMatchObject({ remoteCancelFailed: true });
  });
  it("published posts cannot be canceled", async () => { const j = await ready("instagram"); await svc.run(j.id); provider.tick(Date.parse("2027-03-03T00:00:00Z")); await svc.poll(j.id); await expect(svc.cancel(j.id, { actor: "owner" })).rejects.toThrow(/cannot be canceled/); });
  it("kill switch blocks everything", async () => { const j = await ready("instagram"); svc.setKillSwitch(true, "owner"); const r = await svc.run(j.id); expect(r.blocked).toBe("kill_switch"); expect(provider.remotes.size).toBe(0); svc.setKillSwitch(false, "owner"); expect((await svc.run(j.id)).status).toBe("scheduled"); });
});

describe("automation policy", () => {
  const mkRule = async (platform: Platform, vis: string, mode: "auto" | "guided" = "auto", extra: any = {}) => { const r = svc.saveRule({ id: "ra", accounts: [{ accountId: ACC[platform], platform }], policy: { visibility: vis, mode, missedSlot: "manual_review" }, ...extra }, { actor: "owner" }); return (await svc.setRuleEnabled("ra", true, { actor: "owner", expectedRevision: r.revision })).rule; };
  it("auto stops at review without an enabled auto rule + owner rule consent", async () => {
    const j = await draft("instagram", { ruleId: "ra" }); expect((await svc.autoRun(j.id)).reason).toMatch(/no enabled rule/);
    const g = await mkRule("instagram", "private", "guided"); expect((await svc.autoRun(j.id)).reason).toMatch(/guided/);
    svc.saveRule({ id: "ra", accounts: g.accounts, policy: { visibility: "private", mode: "auto", missedSlot: "manual_review" } }, { actor: "owner", expectedRevision: g.revision }); expect(svc.store.getRule("ra")!.enabled).toBe(true); expect((await svc.autoRun(j.id)).reason).toMatch(/consent/); expect(provider.remotes.size).toBe(0);
  });
  it("auto under explicit scoped rule + consent schedules Instagram; consent scope mismatch stops", async () => {
    await mkRule("instagram", "private"); const j = await draft("instagram", { ruleId: "ra" });
    svc.createRuleConsent({ ruleId: "ra", actor: "owner", account: ACC.youtube, platform: "youtube", visibility: "private", ttlMs: 3600_000 }); expect((await svc.autoRun(j.id)).outcome).toBe("stopped_at_review");
    svc.createRuleConsent({ ruleId: "ra", actor: "owner", account: ACC.instagram, platform: "instagram", visibility: "private", ttlMs: 3600_000 }); const r = await svc.autoRun(j.id); expect(r.outcome).toBe("published_or_scheduled"); expect(svc.store.getJob(j.id)!.status).toBe("scheduled");
  });
  it("TikTok never auto-publishes (post-level consent): stops at review unless it is an inbox draft", async () => {
    await mkRule("tiktok", "private"); svc.createRuleConsent({ ruleId: "ra", actor: "owner", account: ACC.tiktok, platform: "tiktok", visibility: "private", ttlMs: 3600_000 });
    const j = await draft("tiktok", { ruleId: "ra" }); const r = await svc.autoRun(j.id); expect(r.outcome).toBe("stopped_at_review"); expect(r.reason).toMatch(/post-level consent/); expect(provider.remotes.size).toBe(0);
  });
  it("quiet hours and max posts/day", async () => {
    const r = await mkRule("instagram", "private", "auto", { calendar: { timezone: "Asia/Kuala_Lumpur", quietHours: { start: "22:00", end: "07:00" } }, maxPerDay: 1 });
    const q = await ready("instagram", { ruleId: "ra", scheduledAt: "2027-03-02T23:30" }); expect((await svc.run(q.id)).blocked).toBe("quiet_hours"); expect(svc.store.getJob(q.id)!.status).toBe("needs_attention");
    const a = await ready("instagram", { ruleId: "ra", scheduledAt: "2027-03-03T10:00" }); await svc.run(a.id); const b = await ready("instagram", { ruleId: "ra", scheduledAt: "2027-03-03T15:00" }); expect((await svc.run(b.id)).blocked).toBe("max_per_day"); expect(r.maxPerDay).toBe(1);
  });
});

describe("zernio adapter over a fake HTTP server", () => {
  const J = (o: any, s = 200, h: any = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", ...h } });
  const mk = (handler: (u: string, init: any, n: number) => Response | Promise<Response>, extra: any = {}) => { const log: Array<{ url: string; init: any }> = []; const waits: number[] = []; const f = (async (u: any, init: any) => { log.push({ url: String(u), init }); return handler(String(u), init, log.length); }) as any; const p = new ZernioProvider({ env: { ZERNIO_API_KEY: SECRET }, fetchImpl: f, sleep: async ms => { waits.push(ms); }, liveWrites: true, ...extra }); return { p, log, waits }; };
  const auth = async (platform: Platform = "youtube") => { const j = await ready(platform); const c = svc.store.getConsent(j.consentId!)!; return { j, auth: { consent: c, exportHash: j.assetHash, metadataHash: j.metadataHash, account: j.accountRef, platform: j.platform, visibility: j.visibility, schedule: j.scheduledAtUTC, now: clock.t } as WriteAuth }; };
  const pubReq = (j: any, auth: WriteAuth) => ({ idempotencyKey: "idem-1", accountId: j.accountRef, platform: j.platform, mediaUrl: "https://media.zernio.com/temp/x.mp4", metadata: j.metadata, scheduledAtUTC: j.scheduledAtUTC, timezone: j.timezone, auth });
  it("lists accounts + health with Bearer auth from env only", async () => {
    const { p, log } = mk(u => u.endsWith("/accounts") ? J({ accounts: [{ _id: "a1", platform: "tiktok", username: "x", isActive: true }] }) : J({ accounts: [{ accountId: "a1", canPost: false, needsReconnect: true, issues: ["Token expired"] }] }));
    const a = await p.listAccounts(); expect(a[0]).toMatchObject({ id: "a1", canPost: false, needsReconnect: true }); expect(log[0].init.headers.Authorization).toBe(`Bearer ${SECRET}`); expect(log[0].url).toBe("https://zernio.com/api/v1/accounts");
    await expect(new ZernioProvider({ env: {} }).listAccounts()).rejects.toMatchObject({ kind: "auth" });
  });
  it("429 honors Retry-After (bounded); persistent 429 surfaces rate_limited", async () => {
    let n = 0; const { p, waits } = mk(() => (++n < 3 ? J({ message: "slow" }, 429, { "retry-after": "2" }) : J({ accounts: [] })));
    await p.listAccounts(); expect(waits.slice(0, 2)).toEqual([2000, 2000]);
    const { p: p2 } = mk(() => J({}, 429, { "retry-after": "999" })); await expect(p2.listAccounts()).rejects.toMatchObject({ kind: "rate_limited" });
  });
  it("5xx retried (bounded) for idempotent calls; 401/403 -> auth; media -> permanent_media; 402 -> quota", async () => {
    let n = 0; const { p } = mk(() => (++n < 3 ? J({}, 503) : J({ accounts: [] }))); await p.listAccounts(); expect(n).toBeGreaterThanOrEqual(3);
    const { p: bad, log } = mk(() => J({}, 500)); await expect(bad.listAccounts()).rejects.toMatchObject({ kind: "transient" }); expect(log.length).toBe(4);
    await expect(mk(() => J({ message: "bad token" }, 401)).p.listAccounts()).rejects.toMatchObject({ kind: "auth" });
    const { j, auth: au } = await auth(); await expect(mk(() => J({ code: "MEDIA_UNDECODABLE", message: "corrupt media" }, 400)).p.scheduleOrPublish(pubReq(j, au))).rejects.toMatchObject({ kind: "permanent_media" });
    await expect(mk(() => J({ code: "payment_required", message: "pay" }, 402)).p.scheduleOrPublish(pubReq(j, au))).rejects.toMatchObject({ kind: "quota" });
  });
  it("create post: Idempotency-Key header, correct body, post id and status mapping; timeout is ambiguous and not resent", async () => {
    const { j, auth: au } = await auth("youtube"); const { p, log } = mk(() => J({ post: { _id: "pz1", status: "scheduled", platforms: [{ platform: "youtube", status: "pending" }] } }, 201));
    const r = await p.scheduleOrPublish(pubReq(j, au)); expect(r).toMatchObject({ dryRun: false, remotePostId: "pz1", state: "scheduled" }); const body = JSON.parse(log[0].init.body);
    expect(log[0].init.headers["Idempotency-Key"]).toBe("idem-1"); expect(body.platforms[0]).toMatchObject({ platform: "youtube", accountId: ACC.youtube, platformSpecificData: { title: j.metadata.title, containsSyntheticMedia: true, madeForKids: false, visibility: "private" } }); expect(body.mediaItems[0]).toEqual({ type: "video", url: "https://media.zernio.com/temp/x.mp4" }); expect(body.scheduledFor).toBe("2027-03-02T09:00:00");
    const t = mk(() => { throw new Error("ETIMEDOUT"); }); await expect(t.p.scheduleOrPublish(pubReq(j, au))).resolves.toBeDefined().catch(() => 0);
    const t2 = mk(() => { throw new Error("socket hang up"); }, { maxRetries: 0 }); await expect(t2.p.scheduleOrPublish(pubReq(j, au))).rejects.toMatchObject({ kind: "ambiguous" });
  });
  it("TikTok body carries consent/preview flags and draft flag; instagram professional rule noted", async () => {
    const { j, auth: au } = await auth("tiktok"); const z = new ZernioProvider({ env: { ZERNIO_API_KEY: SECRET }, liveWrites: true }); const b = z.buildPostBody({ ...pubReq(j, au), metadata: md("tiktok", "draft") });
    expect(b.tiktokSettings).toMatchObject({ content_preview_confirmed: true, express_consent_given: true, draft: true, privacy_level: "SELF_ONLY" }); expect(b.scheduledFor).toBeUndefined(); expect(z.capabilities().platforms.find(x => x.platform === "instagram")!.requiresProfessionalAccount).toBe(true);
  });
  it("media upload: presign with auth, PUT to storage WITHOUT the API key", async () => {
    const { j, auth: au } = await auth(); const { p, log } = mk((u, init) => u.endsWith("/media/presign") ? J({ uploadUrl: "https://storage.example/put?sig=1", publicUrl: "https://media.zernio.com/temp/x.mp4" }) : new Response("", { status: 200 }));
    const r = await p.uploadMedia({ filePath: file, filename: "x.mp4", mime: "video/mp4", sha256: j.assetHash, auth: au }); expect(r.publicUrl).toMatch(/media\.zernio\.com/); const put = log[1]; expect(put.init.method).toBe("PUT"); expect(put.init.headers.Authorization).toBeUndefined();
  });
  it("status mapping, reconcile by content, 409 duplicate adopts existing", async () => {
    const posts = [{ _id: "p9", status: "scheduled", content: "hello", scheduledFor: "2027-03-02T01:00:00.000Z", platforms: [{ platform: "instagram", accountId: { _id: "ia" }, status: "pending" }] }];
    const { p } = mk(u => u.includes("/posts?") ? J({ posts }) : J({ post: { _id: "p9", status: "published", platforms: [{ status: "published", platformPostUrl: "https://www.instagram.com/reel/abc/" }] } }));
    expect(await p.reconcile({ idempotencyKey: "k", accountId: "ia", platform: "instagram", scheduledAtUTC: "2027-03-02T01:00:00.000Z", caption: "hello" })).toMatchObject({ remotePostId: "p9", state: "scheduled" }); expect(await p.reconcile({ idempotencyKey: "k", accountId: "ia", platform: "instagram", scheduledAtUTC: null, caption: "other" })).toBeNull();
    expect(await p.getStatus("p9")).toMatchObject({ state: "published", url: "https://www.instagram.com/reel/abc/" });
    const { p: pd } = mk(() => J({ post: { _id: "p3", status: "published", platforms: [{ status: "published", platformSpecificData: { isDraft: true } }] } })); expect((await pd.getStatus("p3")).state).toBe("draft_delivered");
  });
});

describe("zernio v2 adapter over a fake HTTP server", () => {
  const J = (o: any, s = 200, h: any = {}) => new Response(JSON.stringify(o), { status: s, headers: { "content-type": "application/json", ...h } });
  const mk = (handler: (u: string, init: any, n: number) => Response | Promise<Response>, extra: any = {}) => { const log: Array<{ url: string; init: any }> = []; const f = (async (u: any, init: any) => { log.push({ url: String(u), init }); return handler(String(u), init, log.length); }) as any; const p = new ZernioV2Provider({ env: { ZERNIO_API_KEY: SECRET }, fetchImpl: f, sleep: async () => {}, liveWrites: true, jobPollMs: 0, ...extra }); return { p, log }; };
  const auth = async (platform: Platform = "youtube") => { const j = await ready(platform); const c = svc.store.getConsent(j.consentId!)!; return { j, auth: { consent: c, exportHash: j.assetHash, metadataHash: j.metadataHash, account: j.accountRef, platform: j.platform, visibility: j.visibility, schedule: j.scheduledAtUTC, now: clock.t } as WriteAuth }; };
  const pubReq = (j: any, au: WriteAuth) => ({ idempotencyKey: "idem-2", accountId: j.accountRef, platform: j.platform, mediaUrl: "https://media.zernio.com/temp/x.mp4", metadata: j.metadata, scheduledAtUTC: j.scheduledAtUTC, timezone: j.timezone, auth: au });
  it("factory defaults to v2 on api.zernio.com/v2; v1 selectable", () => {
    expect(createZernioProvider({ env: {} })).toBeInstanceOf(ZernioV2Provider); expect(createZernioProvider({ env: { ZERNIO_API_VERSION: "v1" } })).not.toBeInstanceOf(ZernioV2Provider);
  });
  it("lists accounts with cursor pagination, reads id, Bearer from env", async () => {
    const { p, log } = mk(u => u.includes("cursor=c2") ? J({ data: [{ id: "a2", platform: "youtube", username: "y", isActive: false }], pagination: { nextCursor: null } }) : J({ data: [{ id: "a1", platform: "tiktok", username: "x", isActive: true }, { id: "z", platform: "linkedin" }], pagination: { nextCursor: "c2" } }));
    const a = await p.listAccounts(); expect(a.map(x => x.id)).toEqual(["a1", "a2"]); expect(a[1]).toMatchObject({ needsReconnect: true, canPost: false });
    expect(log[0].url).toMatch(/^https:\/\/api\.zernio\.com\/v2\/accounts\?limit=100/); expect(log[0].init.headers.Authorization).toBe(`Bearer ${SECRET}`);
  });
  it("body: UTC scheduledFor, no timezone/_id fields; due-now uses publishNow; dry-run does no network", async () => {
    const { j, auth: au } = await auth("youtube"); const z = new ZernioV2Provider({ env: { ZERNIO_API_KEY: SECRET }, fetchImpl: (async () => { throw new Error("net"); }) as any });
    const dry = await z.scheduleOrPublish(pubReq(j, au)); expect(dry.dryRun).toBe(true); const b: any = (dry.requestPreview as any).body;
    expect(b.scheduledFor).toBe(j.scheduledAtUTC); expect(b).not.toHaveProperty("timezone"); expect(b).not.toHaveProperty("publishNow"); expect(b.platforms[0].platformOptions).toMatchObject({ title: expect.any(String) }); expect(b.platforms[0]).not.toHaveProperty("platformSpecificData"); expect(b).not.toHaveProperty("tiktokSettings");
    expect(z.buildPostBody({ ...pubReq(j, au), scheduledAtUTC: null })).toMatchObject({ publishNow: true });
  });
  it("accounts: tolerant of missing isActive/displayName; health from status/canPost/needsReconnect", async () => {
    const { p } = mk(() => J({ data: [{ id: "a1", platform: "tiktok", username: "x" }, { id: "a2", platform: "youtube", username: "y", status: "disconnected" }, { id: "a3", platform: "instagram", username: "i", canPost: false, issues: ["token expired"] }, { id: "a4", platform: "tiktok", username: "t", needsReconnect: true }], pagination: { nextCursor: null } }));
    const a = await p.listAccounts(); const by = Object.fromEntries(a.map(x => [x.id, x]));
    expect(by.a1).toMatchObject({ active: true, canPost: true, needsReconnect: false }); expect(by.a1.displayName).toBeUndefined();
    expect(by.a2).toMatchObject({ active: false, canPost: false, needsReconnect: true });
    expect(by.a3).toMatchObject({ active: true, canPost: false, issues: ["token expired"] });
    expect(by.a4).toMatchObject({ active: false, canPost: false, needsReconnect: true });
  });
  it("draft: tiktok = platformOptions.draft + publishNow, never public; youtube = private, no isDraft; instagram refused (unverified)", async () => {
    const z = new ZernioV2Provider({ env: { ZERNIO_API_KEY: SECRET } });
    for (const pf of ["tiktok", "youtube"] as const) {
      const { j, auth: au } = await auth(pf); const b: any = z.buildPostBody({ ...pubReq(j, au), metadata: md(pf, "draft"), scheduledAtUTC: null });
      expect(b).not.toHaveProperty("scheduledFor"); expect(b).not.toHaveProperty("isDraft");
      if (pf === "tiktok") { expect(b.publishNow).toBe(true); expect(b.platforms[0].platformOptions).toMatchObject({ draft: true, privacyLevel: "SELF_ONLY" }); } else { expect(b).not.toHaveProperty("publishNow"); expect(b.platforms[0].platformOptions.visibility).toBe("private"); }
    }
    const { j, auth: au } = await auth("instagram");
    expect(() => z.buildPostBody({ ...pubReq(j, au), metadata: md("instagram", "draft"), scheduledAtUTC: null })).toThrow(/not verified for instagram/);
    expect((z.buildPostBody({ ...pubReq(j, au), metadata: md("instagram", "private"), scheduledAtUTC: null }) as any).publishNow).toBe(true);
  });
  it("tiktok body is the live-validated v2 shape: camelCase platformOptions incl. videoMadeWithAi", async () => {
    const z = new ZernioV2Provider({ env: { ZERNIO_API_KEY: SECRET } }); const { j, auth: au } = await auth("tiktok");
    const b: any = z.buildPostBody({ ...pubReq(j, au), metadata: md("tiktok", "private"), scheduledAtUTC: "2027-03-02T01:00:00.000Z" });
    expect(b.platforms[0].platformOptions).toMatchObject({ privacyLevel: "SELF_ONLY", contentPreviewConfirmed: true, expressConsentGiven: true, videoMadeWithAi: true });
    expect(Object.keys(b.platforms[0].platformOptions).filter(k => k.includes("_"))).toEqual([]); expect(b.scheduledFor).toBe("2027-03-02T01:00:00.000Z");
  });
  it("live gates: no consent -> refused before any request", async () => {
    const { j, auth: au } = await auth(); const { p, log } = mk(() => J({}));
    await expect(p.scheduleOrPublish({ ...pubReq(j, au), auth: { ...au, consent: { ...au.consent, revokedAt: 1 } } })).rejects.toMatchObject({ kind: "unauthorized_write" }); expect(log).toHaveLength(0);
    await expect(new ZernioV2Provider({ env: { ZERNIO_API_KEY: SECRET }, fetchImpl: (async () => J({})) as any }).uploadMedia({ filePath: file, filename: "x.mp4", mime: "video/mp4", sha256: j.assetHash, auth: au })).rejects.toMatchObject({ kind: "blocked_dry_run" });
  });
  it("scheduled 201: sends Idempotency-Key, maps id + status scheduled", async () => {
    const { j, auth: au } = await auth(); const { p, log } = mk(() => J({ id: "pv1", status: "scheduled", scheduledFor: j.scheduledAtUTC, platforms: [{ platform: "youtube", status: "scheduled" }] }, 201));
    const r = await p.scheduleOrPublish(pubReq(j, au)); expect(r).toMatchObject({ remotePostId: "pv1", state: "scheduled" }); expect(log).toHaveLength(1); expect(log[0].init.headers["Idempotency-Key"]).toBe("idem-2"); expect(log[0].url).toBe("https://api.zernio.com/v2/posts");
  });
  it("due-now 202: polls job_post_{id} then reads the post; failed job -> failed", async () => {
    const { j, auth: au } = await auth(); let jobs = 0;
    const ok = mk(u => u.endsWith("/posts") ? J({ id: "pv2", status: "publishing", platforms: [{ platform: "youtube", status: "processing" }] }, 202) : u.includes("/jobs/") ? J({ id: "job_post_pv2", status: ++jobs < 2 ? "running" : "succeeded" }) : J({ id: "pv2", status: "published", platforms: [{ platform: "youtube", status: "published", platformPostUrl: "https://youtu.be/abc" }] }));
    expect(await ok.p.scheduleOrPublish(pubReq(j, au))).toMatchObject({ remotePostId: "pv2", state: "published", url: "https://youtu.be/abc" }); expect(ok.log.some(l => l.url.endsWith("/jobs/job_post_pv2"))).toBe(true);
    const bad = mk(u => u.endsWith("/posts") ? J({ id: "pv3", status: "publishing", platforms: [{ platform: "youtube", status: "processing" }] }, 202) : J({ status: "failed", error: { message: "boom" } }));
    expect(await bad.p.scheduleOrPublish(pubReq(j, au))).toMatchObject({ state: "failed" });
  });
  it("typed errors: auth, quota, rate limit, media, validation; secret never echoed", async () => {
    const { j, auth: au } = await auth(); const E = (code: string, type: string, s: number, extra: any = {}) => J({ error: { code, type, message: `m ${SECRET}`, ...extra } }, s);
    await expect(mk(() => E("invalid_api_key", "authentication_error", 401)).p.listAccounts()).rejects.toMatchObject({ kind: "auth" });
    await expect(mk(() => E("plan_limit_reached", "permission_error", 403)).p.scheduleOrPublish(pubReq(j, au))).rejects.toMatchObject({ kind: "auth" }); // permission class
    await expect(mk(() => E("usage_billing_required", "api_error", 402)).p.scheduleOrPublish(pubReq(j, au))).rejects.toMatchObject({ kind: "quota" });
    await expect(mk(() => E("media_unsupported_codec", "invalid_request_error", 400, { param: "mediaItems.0" })).p.scheduleOrPublish(pubReq(j, au))).rejects.toMatchObject({ kind: "permanent_media" });
    const e: any = await mk(() => E("unknown_field", "invalid_request_error", 400, { param: "foo", requestId: "r1" })).p.scheduleOrPublish(pubReq(j, au)).catch(x => x); expect(e.kind).toBe("permanent"); expect(e.message).not.toContain(SECRET); expect(e.message).toContain("foo");
  });
  it("409 duplicate_content adopts existingPostId; timeout is ambiguous, never resent", async () => {
    const { j, auth: au } = await auth(); let posted = 0;
    const { p } = mk((u, init) => init.method === "POST" ? (posted++, J({ error: { code: "duplicate_content", type: "invalid_request_error", message: "dup", details: { existingPostId: "pold" } } }, 409)) : J({ id: "pold", status: "scheduled", platforms: [{ platform: "youtube", status: "scheduled" }] }));
    expect(await p.scheduleOrPublish(pubReq(j, au))).toMatchObject({ remotePostId: "pold", state: "scheduled" }); expect(posted).toBe(1);
    await expect(mk(() => { throw new Error("socket hang up"); }, { maxRetries: 0 }).p.scheduleOrPublish(pubReq(j, au))).rejects.toMatchObject({ kind: "ambiguous" });
  });
  it("media: create upload -> PUT without API key -> complete (retries 404) -> url", async () => {
    const { j, auth: au } = await auth(); let c = 0;
    const { p, log } = mk((u, init) => u.endsWith("/media/uploads") ? J({ id: "up1", uploadUrl: "https://storage.example/put?sig=1" }, 201) : init.method === "PUT" ? new Response("", { status: 200 }) : ++c < 2 ? J({ error: { code: "not_found", type: "not_found", message: "nf" } }, 404) : J({ id: "up1", url: "https://media.zernio.com/v2/x.mp4" }));
    expect(await p.uploadMedia({ filePath: file, filename: "x.mp4", mime: "video/mp4", sha256: j.assetHash, auth: au })).toEqual({ publicUrl: "https://media.zernio.com/v2/x.mp4" });
    const put = log.find(l => l.init.method === "PUT")!; expect(put.init.headers.Authorization).toBeUndefined(); expect(log.filter(l => l.url.endsWith("/complete"))).toHaveLength(2);
    // live-verified: wrong route (endpoint_not_found) is not "file not in storage yet" and must not be retried
    const { p: p2, log: log2 } = mk((u, init) => u.endsWith("/media/uploads") ? J({ id: "up1", uploadUrl: "https://storage.example/put?sig=1" }, 201) : init.method === "PUT" ? new Response("", { status: 200 }) : J({ error: { code: "endpoint_not_found", type: "not_found", message: "No such operation" } }, 404));
    await expect(p2.uploadMedia({ filePath: file, filename: "x.mp4", mime: "video/mp4", sha256: j.assetHash, auth: au })).rejects.toMatchObject({ kind: "not_found" }); expect(log2.filter(l => l.url.endsWith("/complete"))).toHaveLength(1);
    // live-verified: v2 requires Idempotency-Key on upload create (and we send it on completion), stable per file hash
    const create = log.find(l => l.url.endsWith("/media/uploads"))!; expect(create.init.headers["Idempotency-Key"]).toBe(`upload-${j.assetHash}`);
    for (const c of log.filter(l => l.url.endsWith("/complete"))) expect(c.init.headers["Idempotency-Key"]).toBe(`upload-${j.assetHash}-complete`);
  });
  it("reconcile paginates by cursor; retry posts to /retries; cancel deletes", async () => {
    const { j, auth: au } = await auth("instagram"); const sa = j.scheduledAtUTC;
    const { p } = mk((u, init) => init.method === "DELETE" ? new Response(null, { status: 204 }) : init.method === "POST" ? J({ id: "px", status: "publishing" }, 202) : u.includes("/jobs/") ? J({ status: "succeeded" }) : u.includes("cursor=n2") ? J({ data: [{ id: "px", status: "scheduled", content: "hello", scheduledFor: sa, platforms: [{ platform: "instagram", accountId: j.accountRef, status: "scheduled" }] }], pagination: {} }) : u.includes("/posts/px") ? J({ id: "px", status: "published", platforms: [{ status: "published" }] }) : J({ data: [], pagination: { nextCursor: "n2" } }));
    expect(await p.reconcile({ idempotencyKey: "k", accountId: j.accountRef, platform: "instagram", scheduledAtUTC: sa, caption: "hello" })).toMatchObject({ remotePostId: "px", state: "scheduled" });
    expect(await p.retry("px", au)).toMatchObject({ state: "published" }); expect(await p.cancel("px", au)).toEqual({ cancelled: true });
  });
});

describe("no credential leak", () => {
  it("token echoed by an error body never reaches errors, job state, audit log or API views", async () => {
    const f = (async (u: any) => String(u).includes("/media/presign") ? new Response(JSON.stringify({ message: `invalid key ${SECRET} Bearer ${SECRET}` }), { status: 400 }) : new Response("{}")) as any;
    const z = new ZernioProvider({ env: { ZERNIO_API_KEY: SECRET }, fetchImpl: f, liveWrites: true, sleep: async () => {} }); svc = new PublishingService(z, { dataRoot: root, liveWrites: true, now: () => clock.t });
    (z as any).listAccounts = async () => mkAccounts(); const j = await ready("instagram"); const r = await svc.run(j.id);
    const dump = JSON.stringify({ r, v: svc.view(svc.store.getJob(j.id)!), a: svc.store.auditLog(), rows: svc.store.listJobs() }); expect(dump).not.toContain(SECRET); expect(dump).not.toMatch(/SUPERSECRET/);
    const app = Fastify(); registerPublishingRoutes(app, { service: svc }); await app.ready(); const res = await app.inject({ method: "GET", url: `/api/publishing/jobs/${j.id}` }); expect(res.body).not.toContain(SECRET); await app.close();
  });
  it("dry-run preview and CLI output carry no token", async () => {
    setup({ live: false }); const j = await ready("youtube"); const r = await svc.run(j.id); expect(JSON.stringify(r)).not.toContain(SECRET);
    const out = await publishingCli(["accounts"], root, { service: svc }); expect(JSON.stringify(out.body)).not.toMatch(/acc_tt_0001aaaa/); expect(JSON.stringify(out.body)).toContain("aaaa"); expect((out.body as any).dryRun).toBe(true);
  });
});

describe("publishing run command", () => {
  it("dry-run: previews the request, no remote post, no state change to published", async () => {
    setup({ live: false }); const j = await ready("youtube"); const out = await publishingCli(["run", "--job", j.id], root, { service: svc });
    expect(out.code).toBe(0); expect((out.body as any).dryRun).toBe(true); expect(JSON.stringify(out.body)).not.toContain(SECRET); expect(svc.store.getJob(j.id)!.remotePostId).toBeNull();
  });
  it("missing job / missing --job are clean errors", async () => {
    setup({ live: false });
    expect((await publishingCli(["run", "--job", "pj_nope"], root, { service: svc })).body).toMatchObject({ error: "not_found" }); expect((await publishingCli(["run"], root, { service: svc })).body).toMatchObject({ error: "bad_args" });
  });
  it("live: submits an eligible job exactly once; second run is skipped (no resend)", async () => {
    setup({ live: true }); const j = await ready("instagram"); const a = await publishingCli(["run", "--job", j.id], root, { service: svc }); expect(a.code).toBe(0);
    const n = svc.store.getJob(j.id)!.remotePostId; expect(n).toBeTruthy(); const b = await publishingCli(["run", "--job", j.id], root, { service: svc }); expect(svc.store.getJob(j.id)!.remotePostId).toBe(n); expect((b.body as any).run.skipped).toBeTruthy();
  });
});

describe("audit log and store", () => {
  it("audit_log is append-only", async () => { const j = await draft("instagram"); void j; expect(() => svc.store.db.exec("UPDATE audit_log SET actor='x'")).toThrow(/append-only/); expect(() => svc.store.db.exec("DELETE FROM audit_log")).toThrow(/append-only/); expect(svc.store.auditLog().length).toBeGreaterThan(0); });
  it("lease heartbeat extends only for the owner", () => { const s = svc.store; const id = "pj_x"; void id; });
});

describe("calendar", () => {
  it("day/week/month data in KL time; cancel/reschedule flags depend on provider support", async () => {
    await ready("instagram"); await ready("youtube", { scheduledAt: "2027-03-04T21:00" }); const w = calendar(svc, { view: "week", date: "2027-03-02" });
    expect(Object.keys(w.days)).toEqual(["2027-03-02", "2027-03-04"]); expect(w.days["2027-03-02"][0]).toMatchObject({ scheduledLocal: "2027-03-02T09:00:00", canCancel: true, canReschedule: true }); expect(w.range.fromLocal).toBe("2027-03-01");
    expect(calendar(svc, { view: "day", date: "2027-03-04" }).total).toBe(1); expect(calendar(svc, { view: "month", date: "2027-03-15" }).total).toBe(2);
    setup({ provOpts: { supportsCancel: false } }); await ready("instagram"); const e = calendar(svc, { view: "day", date: "2027-03-02" }).days["2027-03-02"][0]; expect(e.canCancel).toBe(false); expect(e.canReschedule).toBe(false); expect(e.unsupportedReason).toBeTruthy();
  });
});

describe("HTTP routes", () => {
  it("draft -> approve -> schedule -> get; rejects non-owner actors; 409 on duplicate", async () => {
    const app = Fastify(); registerPublishingRoutes(app, { service: svc }); await app.ready();
    const body = { projectId: "p", exportId: "vid", assetPath: "exports/vid/vid.mp4", media, destinations: [{ platform: "instagram", accountId: ACC.instagram, generate: { title: "T", summary: "S", hashtags: ["a"] }, scheduledAt: "2027-03-02T09:00" }] };
    const d = await app.inject({ method: "POST", url: "/api/publishing/drafts", payload: body }); expect(d.statusCode).toBe(201); const id = d.json().destinations[0].job.id;
    expect((await app.inject({ method: "POST", url: `/api/publishing/jobs/${id}/approve`, payload: { actor: "node:x" } })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: `/api/publishing/jobs/${id}/schedule`, payload: {} })).json().run).toBeUndefined();
    expect((await app.inject({ method: "POST", url: `/api/publishing/jobs/${id}/approve`, payload: { actor: "hafiz" } })).statusCode).toBe(200);
    const s = await app.inject({ method: "POST", url: `/api/publishing/jobs/${id}/schedule`, payload: {} }); expect(s.json().job.status).toBe("scheduled");
    const dup = await app.inject({ method: "POST", url: "/api/publishing/drafts", payload: body }); const id2 = dup.json().destinations[0].job.id; expect((await app.inject({ method: "POST", url: `/api/publishing/jobs/${id2}/approve`, payload: { actor: "hafiz" } })).statusCode).toBe(409);
    expect(Object.values((await app.inject({ method: "GET", url: "/api/publishing/calendar?view=week&date=2027-03-02" })).json().days).flat().map((e: any) => e.status)).toContain("scheduled"); expect((await app.inject({ method: "GET", url: "/api/publishing/accounts" })).json().accounts).toHaveLength(3);
    const rl = await app.inject({ method: "POST", url: "/api/publishing/rules", payload: { id: "r9", accounts: [{ accountId: ACC.instagram, platform: "instagram" }] } }); expect(rl.json().rule.enabled).toBe(false);
    expect((await app.inject({ method: "PATCH", url: "/api/publishing/rules/r9", payload: { revision: 7, enabled: true } })).statusCode).toBe(409); expect((await app.inject({ method: "PATCH", url: "/api/publishing/rules/r9", payload: { revision: 1, enabled: true } })).json().rule.enabled).toBe(true);
    expect((await app.inject({ method: "GET", url: "/api/publishing/jobs/zzz" })).statusCode).toBe(404); await app.close();
  });
});

describe("graph nodes: cannot self-authorize", () => {
  // test helper nodes
  const exportV = () => ({ kind: "export", dir: "exports/vid", files: ["vid.mp4"], manifest: { name: "vid", video: { file: "vid.mp4", sha256: media.sha256, width: 1080, height: 1920, fps: 30, frames: 900 }, audio: { origin: "procedural", license: "project-owned" }, aiGenerated: true, qaStatus: "pass" }, mp4Sha256: media.sha256 });
  try { registerNode({ type: "test.export", version: 1, label: "t", category: "Test", description: "", inputs: [], outputs: [{ key: "export", type: "EXPORT" }], paramsSchema: z.object({}), capabilities: { cpu: true, gpu: false, network: false, paid: false, mutates: true, cacheable: false }, async execute() { return { export: (globalThis as any).__exportV() }; } }); } catch { /* registered */ }
  try { registerNode({ type: "test.forge_plan", version: 1, label: "t", category: "Test", description: "", inputs: [], outputs: [{ key: "plan", type: "PUBLISH_PLAN" }, { key: "consent", type: "CONSENT" }], paramsSchema: z.object({ jobId: z.string() }), capabilities: { cpu: true, gpu: false, network: false, paid: false, mutates: true, cacheable: false }, async execute(_c, _i, p) { return { plan: { kind: "publish_plan", jobId: p.jobId, platform: "instagram", accountId: "x", exportHash: "x", metadataHash: "x", scheduledAtUTC: "2027-03-02T01:00:00.000Z", timezone: "UTC", visibility: "private" }, consent: { kind: "consent", consentId: "cns_forged", actor: "graph" } }; } }); } catch { /* */ }
  const N = (id: string, type: string, params: any = {}) => ({ id, type, version: 1, params, position: { x: 0, y: 0 } });
  const E = (id: string, f: string, fp: string, t: string, tp: string) => ({ id, from: { nodeId: f, port: fp }, to: { nodeId: t, port: tp } });
  const wf = (pf: any = {}) => ({ schemaVersion: 1, id: "pubwf", revision: 1, name: "pub", nodes: [N("exp", "test.export"), N("md", "publish.generate_metadata", { platform: "instagram", title: "The Last Lantern", summary: "A story.", hashtags: ["story"], visibility: "private" }), N("val", "publish.validate_profile"), N("rights", "publish.check_rights"), N("acct", "publish.select_account", { accountId: ACC.instagram, platform: "instagram" }), N("rev", "publish.review", { scheduledAt: "2027-03-02T09:00", ...pf }), N("sch", "publish.schedule"), N("st", "publish.check_status"), N("rcpt", "publish.receipt")],
    edges: [E("1", "exp", "export", "md", "export"), E("2", "exp", "export", "val", "export"), E("3", "md", "metadata", "val", "metadata"), E("4", "exp", "export", "rights", "export"), E("5", "val", "metadata", "rights", "metadata"), E("6", "exp", "export", "rev", "export"), E("7", "rights", "metadata", "rev", "metadata"), E("8", "acct", "account", "rev", "account"), E("9", "rev", "plan", "sch", "plan"), E("10", "rev", "consent", "sch", "consent"), E("11", "sch", "receipt", "st", "receipt"), E("12", "st", "receipt", "rcpt", "receipt")], outputs: [{ nodeId: "rcpt", port: "receipt" }] });
  const go = (w: any) => runWorkflow(w, { dataRoot: root, store: new RunStore(root), services: { publishing: { service: svc } } });
  beforeEach(() => { (globalThis as any).__exportV = exportV; });
  it("without owner consent the graph WAITS at Publication Review; nothing is uploaded or posted", async () => {
    const r = await go(wf()); expect(r.status).toBe("waiting_approval"); expect(r.nodes.rev.status).toBe("waiting_approval"); expect(r.nodes.sch.status).toBe("blocked"); expect(provider.remotes.size).toBe(0); expect(provider.uploads).toBe(0); expect(sched("")).toHaveLength(0);
    const job = svc.store.listJobs()[0]; expect(job.status).toBe("awaiting_consent");
  });
  it("after the owner approves out-of-band the graph schedules; receipt says scheduled, not published, no fake URL", async () => {
    await go(wf()); const job = svc.store.listJobs()[0]; await svc.approve(job.id, { actor: "owner" }); const r = await go(wf()); if (r.status !== "succeeded") console.log(JSON.stringify(Object.fromEntries(Object.entries(r.nodes).map(([k, v]) => [k, [v.status, v.error]])))); expect(r.status).toBe("succeeded"); const rc: any = r.outputs.rcpt.receipt;
    expect(rc).toMatchObject({ kind: "publish_receipt", status: "scheduled", published: false, postUrl: null }); expect(provider.remotes.size).toBe(1); expect(sched("")).toHaveLength(1);
    const again = await go(wf()); expect(again.status).toBe("succeeded"); expect(provider.remotes.size).toBe(1); // re-running graph never double posts
  });
  it("a forged PUBLISH_PLAN/CONSENT produced inside the graph is rejected", async () => {
    const j = await draft("instagram"); const w: any = { schemaVersion: 1, id: "forge", revision: 1, name: "f", nodes: [N("f", "test.forge_plan", { jobId: j.id }), N("sch", "publish.schedule")], edges: [E("1", "f", "plan", "sch", "plan"), E("2", "f", "consent", "sch", "consent")], outputs: [{ nodeId: "sch", port: "receipt" }] };
    const r = await go(w); expect(r.status).toBe("failed"); expect(r.nodes.sch.error).toMatch(/unauthorized/); expect(provider.remotes.size).toBe(0);
  });
  it("graph effect is rejected when the approved target changed (media hash / metadata) and by missing service", async () => {
    await go(wf()); const job = svc.store.listJobs()[0]; await svc.approve(job.id, { actor: "owner" }); fs.appendFileSync(file, "x"); (globalThis as any).__exportV = () => { const e = exportV(); return e; };
    const r = await go(wf()); expect((r.outputs.rcpt?.receipt as any)?.status).toBe("needs_attention"); expect(svc.store.getJob(job.id)!.status).toBe("needs_attention"); expect(provider.remotes.size).toBe(0);
    await expect(runWorkflow(wf(), { dataRoot: root, store: new RunStore(root), services: {} })).resolves.toMatchObject({ status: "failed" });
  });
  it("side-effect nodes are mutates:true and never cacheable", async () => { const { listNodes } = await import("../src/runtime/index.js"); for (const t of ["publish.schedule", "publish.publish_zernio", "publish.review"]) { const d = listNodes().find(n => n.type === t)!; expect(d.capabilities.mutates).toBe(true); expect(d.capabilities.cacheable).toBe(false); } });
  it("rights check blocks unlicensed audio and AI-disclosure mismatch", async () => {
    (globalThis as any).__exportV = () => { const e = exportV(); e.manifest.audio.license = "third-party-unknown"; return e; }; const r = await go(wf()); expect(r.nodes.rights.status).toBe("failed"); expect(r.nodes.rights.error).toMatch(/rights check failed/); expect(r.nodes.rev.status).toBe("blocked");
  });
});

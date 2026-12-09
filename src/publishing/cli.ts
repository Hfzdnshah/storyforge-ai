// `storyforge publishing accounts|draft|approve|schedule|status|pause|reconcile`. DEFAULT DRY RUN: external writes need BOTH env STORYFORGE_PUBLISH_LIVE=1 and --live, plus a valid owner consent.
import fs from "node:fs"; import path from "node:path";
import { createZernioProvider } from "./zernio2.js"; import { PublishingService, PublishingError } from "./service.js"; import { generateMetadata } from "./metadata.js";
import { maskId, redact, type Platform, type PublishingProvider } from "./provider.js";

export interface CliResult { body: unknown; code: number }
export interface CliDeps { provider?: PublishingProvider; service?: PublishingService }
export async function publishingCli(argv: string[], dataRoot: string, deps: CliDeps = {}): Promise<CliResult> {
  const sub = argv[0]; const rest = argv.slice(1);
  const flag = (n: string) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
  const has = (n: string) => rest.includes(`--${n}`);
  const live = process.env.STORYFORGE_PUBLISH_LIVE === "1" && has("live");
  const service = deps.service ?? new PublishingService(deps.provider ?? createZernioProvider({ liveWrites: live }), { dataRoot, liveWrites: live, defaultTimezone: flag("tz") });
  const actor = flag("actor") ?? "owner"; const need = (n: string) => { const v = flag(n); if (!v) throw new PublishingError("bad_args", `--${n} is required`); return v; };
  const mode = { dryRun: !service.live };
  try {
    switch (sub) {
      case "accounts": { const accts = await service.listAccounts(); return { code: 0, body: { ...mode, provider: service.provider.name, accounts: accts.map(a => ({ platform: a.platform, username: a.username, idSuffix: maskId(a.id), ...(has("show-ids") ? { id: a.id } : {}), canPost: a.canPost, needsReconnect: a.needsReconnect, issues: a.issues, lastCheckedAt: a.lastCheckedAt })) } }; }
      case "draft": {
        const exp = need("export"); const dir = path.join(dataRoot, "exports", exp); const mf = path.join(dir, `${exp}-manifest.json`); if (!fs.existsSync(mf)) throw new PublishingError("export_missing", `no export manifest at exports/${exp}`);
        const manifest = JSON.parse(fs.readFileSync(mf, "utf8")); const acc = need("account"); const a = (await service.listAccounts()).find(x => x.id === acc || x.id.endsWith(acc)); if (!a) throw new PublishingError("account_unknown", "account not found (pass the id or unique id suffix)");
        const platform = a.platform as Platform; const abs = path.join(dir, manifest.video.file); const st = fs.statSync(abs);
        const metadata = generateMetadata({ platform, title: flag("title") ?? manifest.name, summary: flag("summary") ?? manifest.name, hashtags: (flag("hashtags") ?? "").split(",").filter(Boolean), visibility: (flag("visibility") as any) ?? "private", language: flag("lang") });
        const job = await service.createDraft({ projectId: flag("project") ?? "cli", exportId: exp, assetPath: path.relative(dataRoot, abs), media: { sha256: manifest.video.sha256, sizeBytes: st.size, mime: "video/mp4", width: manifest.video.width, height: manifest.video.height, durationMs: Math.round(manifest.video.frames / manifest.video.fps * 1000), origin: manifest.audio?.origin, license: manifest.audio?.license }, platform, accountId: a.id, metadata, scheduledAt: flag("at"), timezone: flag("tz"), actor });
        const v = await service.validate(job.id); return { code: v.ok ? 0 : 1, body: { ...mode, job: service.view(job), validation: v, next: "storyforge publishing approve --job ID  (owner consent) then schedule --job ID --at ISO8601" } };
      }
      case "approve": { const r = await service.approve(need("job"), { actor }); return { code: 0, body: { ...mode, job: service.view(r.job), consent: { id: r.consent.id, expiresAt: new Date(r.consent.expiresAt).toISOString(), boundTo: { exportHash: r.consent.exportHash.slice(0, 12), metadataHash: r.consent.metadataHash.slice(0, 12), schedule: r.consent.schedule, visibility: r.consent.visibility } } } }; }
      case "schedule": { const id = need("job"); const at = need("at"); let j = service.store.getJob(id); if (!j) throw new PublishingError("not_found", "job not found");
        j = ["scheduled", "needs_attention", "failed"].includes(j.status) ? await service.reschedule(id, at, { actor, timezone: flag("tz") }) : service.setSchedule(id, at, actor, flag("tz"));
        if (j.status === "draft") return { code: 0, body: { ...mode, job: service.view(j), note: "schedule set; consent (if any) was reset. Run `publishing approve --job ID` then `schedule --job ID --at ...` again to submit." } };
        const r = await service.run(id, { actor }); return { code: 0, body: { ...mode, job: service.view(service.store.getJob(id)!), run: r } }; }
      case "run": { // submit an approved (eligible) job. Same gates as everything else: dry-run unless STORYFORGE_PUBLISH_LIVE=1 + --live, and the job's own consent must be valid.
        const id = need("job"); let j = service.store.getJob(id); if (!j) throw new PublishingError("not_found", "job not found");
        if (has("retry")) j = await service.retry(id, { actor, confirmNotPostedRemotely: has("confirm-not-posted") }); // --confirm-not-posted only after checking the provider's post list; never blind
        const r = await service.run(id, { actor }); const after = service.store.getJob(id)!;
        return { code: ["failed", "needs_attention"].includes(after.status) || r.error ? 1 : 0, body: { ...mode, job: service.view(after), run: r, ...(after.status === "failed" ? { hint: "if the outcome is unclear, check the provider's post list, then: run --job ID --retry [--confirm-not-posted]" } : {}) } }; }
      case "status": { const id = need("job"); const j = has("poll") ? await service.poll(id) : service.store.getJob(id); if (!j) throw new PublishingError("not_found", "job not found"); return { code: 0, body: { ...mode, job: service.view(j), audit: service.store.auditLog(id).map(x => ({ at: new Date(x.at).toISOString(), actor: x.actor, action: x.action })) } }; }
      case "pause": { const id = need("rule"); const r = service.store.getRule(id); if (!r) throw new PublishingError("not_found", "rule not found"); const out = await service.setRuleEnabled(id, false, { actor, expectedRevision: r.revision }); return { code: out.stopped?.some(x => x.remoteCancelFailed) ? 2 : 0, body: { ...mode, rule: out.rule, stopped: out.stopped } }; }
      case "reconcile": { const j = await service.reconcile(need("job")); return { code: 0, body: { ...mode, job: service.view(j) } }; }
      default: return { code: 2, body: { usage: "publishing accounts [--show-ids] | draft --export NAME --account ID [--title T --summary S --hashtags a,b --visibility private --at ISO --tz Asia/Kuala_Lumpur] | approve --job ID | schedule --job ID --at ISO8601 [--tz Z] | run --job ID [--retry [--confirm-not-posted]] | status --job ID [--poll] | pause --rule ID | reconcile --job ID.  Dry run unless STORYFORGE_PUBLISH_LIVE=1 and --live." } };
    }
  } catch (e: any) { return { code: 1, body: { error: e.code ?? "error", message: redact(String(e.message ?? e)) } }; }
}

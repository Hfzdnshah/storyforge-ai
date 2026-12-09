import { PublishingService } from "./service.js";
import { zonedToUtc, utcToLocal, localDay, DEFAULT_TZ } from "./time.js";
import { maskId } from "./provider.js";

export type CalendarView = "day" | "week" | "month";
function addDays(ymd: string, n: number) { const d = new Date(ymd + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
export function calendarRange(view: CalendarView, date: string, tz: string): { fromLocal: string; toLocal: string; from: string; to: string } {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("date must be YYYY-MM-DD");
  let a = date, b: string;
  if (view === "day") b = addDays(date, 1);
  else if (view === "week") { const dow = (new Date(date + "T00:00:00Z").getUTCDay() + 6) % 7; a = addDays(date, -dow); b = addDays(a, 7); }
  else { a = date.slice(0, 8) + "01"; const d = new Date(a + "T00:00:00Z"); d.setUTCMonth(d.getUTCMonth() + 1); b = d.toISOString().slice(0, 10); }
  return { fromLocal: a, toLocal: b, from: zonedToUtc(a + "T00:00", tz), to: zonedToUtc(b + "T00:00", tz) };
}
export function calendar(svc: PublishingService, o: { view?: CalendarView; date: string; timezone?: string; accountId?: string; platform?: string }) {
  const tz = o.timezone ?? svc.tz ?? DEFAULT_TZ; const view = o.view ?? "week"; const r = calendarRange(view, o.date, tz); const caps = svc.provider.capabilities();
  const jobs = svc.store.listJobs({ from: r.from, to: r.to, accountRef: o.accountId, platform: o.platform });
  const days: Record<string, any[]> = {};
  for (const j of jobs) {
    const live = !["published", "canceled"].includes(j.status);
    const e = { jobId: j.id, platform: j.platform, account: maskId(j.accountRef), status: j.status, scheduledAtUTC: j.scheduledAtUTC, scheduledLocal: utcToLocal(j.scheduledAtUTC!, tz), timezone: tz, title: j.metadata.title ?? j.metadata.caption.slice(0, 60), postUrl: j.postUrl,
      canCancel: live && caps.supportsCancel, canReschedule: live && caps.supportsCancel && caps.supportsSchedule, unsupportedReason: live && !caps.supportsCancel ? `${caps.provider} cannot cancel/reschedule remote posts` : undefined };
    (days[localDay(j.scheduledAtUTC!, tz)] ??= []).push(e);
  }
  return { view, timezone: tz, range: r, provider: caps.provider, days, total: jobs.length };
}

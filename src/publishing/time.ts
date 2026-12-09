export const DEFAULT_TZ = "Asia/Kuala_Lumpur";
export function assertTz(tz: string) { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { throw new Error(`invalid IANA time zone: ${tz}`); } }
function partsIn(ms: number, tz: string) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const o: Record<string, number> = {}; for (const p of f.formatToParts(new Date(ms))) if (p.type !== "literal") o[p.type] = Number(p.value);
  return o;
}
/** UTC offset (ms) of tz at instant ms. */
export function tzOffsetMs(ms: number, tz: string): number { const p = partsIn(ms, tz); return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000; }
/** Interpret "YYYY-MM-DDTHH:mm[:ss]" as wall time in tz and return the UTC instant (ISO). Ambiguous/nonexistent DST times resolve to the earlier valid instant. */
export function zonedToUtc(local: string, tz: string): string {
  assertTz(tz);
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local); if (!m) throw new Error(`not a local wall time: ${local}`);
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0));
  let guess = asUtc - tzOffsetMs(asUtc, tz); guess = asUtc - tzOffsetMs(guess, tz);
  return new Date(guess).toISOString();
}
/** Parse owner input: ISO with Z/offset is an absolute instant; naive wall time uses tz. Returns UTC ISO. */
export function parseSchedule(input: string, tz: string): string {
  assertTz(tz);
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(input)) { const d = new Date(input); if (isNaN(+d)) throw new Error(`invalid schedule: ${input}`); return d.toISOString(); }
  return zonedToUtc(input, tz);
}
export function utcToLocal(isoUtc: string, tz: string): string { const p = partsIn(Date.parse(isoUtc), tz); const z = (n: number) => String(n).padStart(2, "0"); return `${p.year}-${z(p.month)}-${z(p.day)}T${z(p.hour)}:${z(p.minute)}:${z(p.second)}`; }
export function localDay(isoUtc: string, tz: string): string { return utcToLocal(isoUtc, tz).slice(0, 10); }
export function localMinutes(isoUtc: string, tz: string): number { const l = utcToLocal(isoUtc, tz); return +l.slice(11, 13) * 60 + +l.slice(14, 16); }
export function describeLocal(isoUtc: string, tz: string) { return `${utcToLocal(isoUtc, tz).replace("T", " ")} ${tz}`; }
export const MIN_LEAD_MS = 60_000;
export function assertFuture(isoUtc: string, now: number, leadMs = MIN_LEAD_MS) { if (Date.parse(isoUtc) < now + leadMs) throw new Error(`schedule ${isoUtc} is in the past or less than ${leadMs / 1000}s ahead; refusing (providers publish past-dated posts immediately)`); }

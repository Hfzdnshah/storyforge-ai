import crypto from "node:crypto";
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";

const line = (n: number) => z.string().trim().min(1).max(n);
const tag = z.string().trim().regex(/^#?[\p{L}\p{N}_]{1,50}$/u, "hashtag: letters, digits or _ only").transform(t => (t.startsWith("#") ? t : `#${t}`));
/** The shared "series bible": everything every episode must keep consistent. Changes apply to NEW episodes only. */
export const SeriesBible = z.object({
  premise: line(600), tone: line(200).optional(), language: z.enum(["en", "ms"]).default("en"), styleId: line(40).default("SF01"), durationSeconds: z.union([z.literal(15), z.literal(30), z.literal(60)]).default(30),
  characters: z.array(z.object({ name: line(60), look: line(240), notes: line(300).optional() }).strict()).max(8).default([]),
  rules: z.array(line(200)).max(12).default([]),
  hashtags: z.array(tag).max(15).default([]), callToAction: line(160).optional(),
  voice: z.object({ engine: z.enum(["espeak-ng", "piper"]), voice: z.string().regex(/^[A-Za-z0-9+_-]{1,40}$/).optional(), wpm: z.number().min(80).max(300).optional(), model: z.string().max(500).optional() }).strict().optional(),
  visuals: z.object({ engine: z.enum(["procedural", "comfyui"]).default("procedural"), model: z.string().max(200).optional() }).strict().optional(),
}).strict();
export type SeriesBible = z.infer<typeof SeriesBible>;
export const EpisodeMeta = z.object({ description: z.string().max(2200).default(""), hashtags: z.array(tag).max(30).default([]), notes: z.string().max(1000).default("") }).strict();
export type EpisodeMeta = z.infer<typeof EpisodeMeta>;
export const MAX_BATCH = 20;
export const EpisodeInput = z.object({ title: line(120), idea: line(2000), durationSeconds: z.union([z.literal(15), z.literal(30), z.literal(60)]).optional(), script: z.unknown().optional() }).strict();
export const SeriesName = line(80);

/** Plain-text series context for an LLM script writer. */
export function bibleContext(b: SeriesBible): string {
  const parts = [`Series premise: ${b.premise}`]; if (b.tone) parts.push(`Tone: ${b.tone}`);
  if (b.characters.length) parts.push("Recurring characters (keep them consistent): " + b.characters.map(c => `${c.name}: ${c.look}${c.notes ? ` (${c.notes})` : ""}`).join("; "));
  if (b.rules.length) parts.push("Rules: " + b.rules.join(" | ")); return parts.join("\n");
}
/** Image-prompt text for local AI visuals: the same look for every episode. Capped to the creator brief's 600 chars. */
export const characterPrompt = (b: SeriesBible) => b.characters.map(c => `${c.name}: ${c.look}`).join("; ").slice(0, 600);

/** Merges a bible and one episode into a creator brief (no script unless the episode brings one). */
export function composeEpisodeBrief(b: SeriesBible, ep: z.infer<typeof EpisodeInput>) {
  const ai = b.visuals?.engine === "comfyui"; const cp = characterPrompt(b);
  return { title: ep.title, idea: ep.idea, language: b.language, durationSeconds: ep.durationSeconds ?? b.durationSeconds, styleId: b.styleId,
    ...(ep.script ? { script: ep.script } : {}), ...(b.voice ? { voice: b.voice } : {}),
    ...(ai ? { visuals: { engine: "comfyui" as const, model: b.visuals!.model, ...(cp ? { characterPrompt: cp } : {}) } } : {}) };
}

export interface SeriesRow { id: string; name: string; bible: SeriesBible; createdAt: number; updatedAt: number }
export interface EpisodeRow { id: string; seriesId: string; number: number; title: string; idea: string; projectId: string; workflowId: string; metadata: EpisodeMeta; createdAt: number }

export class SeriesStore {
  constructor(private db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS series(id TEXT PRIMARY KEY, name TEXT, bible TEXT, created_at INTEGER, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS series_episode(id TEXT PRIMARY KEY, series_id TEXT, number INTEGER, title TEXT, idea TEXT, project_id TEXT, workflow_id TEXT, metadata TEXT, created_at INTEGER, UNIQUE(series_id, number));`);
  }
  private row = (r: any): SeriesRow => ({ id: r.id, name: r.name, bible: SeriesBible.parse(JSON.parse(r.bible)), createdAt: r.created_at, updatedAt: r.updated_at });
  private ep = (r: any): EpisodeRow => ({ id: r.id, seriesId: r.series_id, number: r.number, title: r.title, idea: r.idea, projectId: r.project_id, workflowId: r.workflow_id, metadata: EpisodeMeta.parse(JSON.parse(r.metadata)), createdAt: r.created_at });
  list() { return (this.db.prepare("SELECT s.*, (SELECT COUNT(*) FROM series_episode e WHERE e.series_id=s.id) AS n FROM series s ORDER BY updated_at DESC").all() as any[]).map(r => ({ id: r.id, name: r.name, episodes: r.n as number, updatedAt: r.updated_at as number })); }
  create(name: string, bible: SeriesBible): SeriesRow { const id = `ser_${crypto.randomBytes(5).toString("hex")}`, now = Date.now(); this.db.prepare("INSERT INTO series VALUES(?,?,?,?,?)").run(id, name, JSON.stringify(bible), now, now); return this.get(id)!; }
  get(id: string): SeriesRow | undefined { const r = this.db.prepare("SELECT * FROM series WHERE id=?").get(id); return r ? this.row(r) : undefined; }
  update(id: string, p: { name?: string; bible?: SeriesBible }) { const cur = this.get(id); if (!cur) return undefined; this.db.prepare("UPDATE series SET name=?, bible=?, updated_at=? WHERE id=?").run(p.name ?? cur.name, JSON.stringify(p.bible ?? cur.bible), Date.now(), id); return this.get(id); }
  episodes(seriesId: string): EpisodeRow[] { return (this.db.prepare("SELECT * FROM series_episode WHERE series_id=? ORDER BY number").all(seriesId) as any[]).map(this.ep); }
  episode(seriesId: string, eid: string): EpisodeRow | undefined { const r = this.db.prepare("SELECT * FROM series_episode WHERE series_id=? AND id=?").get(seriesId, eid); return r ? this.ep(r) : undefined; }
  nextNumber(seriesId: string): number { return ((this.db.prepare("SELECT MAX(number) AS m FROM series_episode WHERE series_id=?").get(seriesId) as any)?.m ?? 0) + 1; }
  addEpisode(e: Omit<EpisodeRow, "id" | "createdAt">): EpisodeRow { const id = `epi_${crypto.randomBytes(5).toString("hex")}`; this.db.prepare("INSERT INTO series_episode VALUES(?,?,?,?,?,?,?,?,?)").run(id, e.seriesId, e.number, e.title, e.idea, e.projectId, e.workflowId, JSON.stringify(e.metadata), Date.now()); return this.episode(e.seriesId, id)!; }
  updateEpisode(seriesId: string, eid: string, p: { title?: string; metadata?: EpisodeMeta }) { const cur = this.episode(seriesId, eid); if (!cur) return undefined; this.db.prepare("UPDATE series_episode SET title=?, metadata=? WHERE id=?").run(p.title ?? cur.title, JSON.stringify(p.metadata ?? cur.metadata), eid); return this.episode(seriesId, eid); }
}

import crypto from "node:crypto"; import fs from "node:fs"; import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

/**
 * Versioned schema for storyforge.db. This is the ONLY place tables are defined: RunStore and PublishingStore both call migrateDb() when they open the file.
 *
 * Rules for adding a migration:
 *  - append a new { version: N+1 } entry; NEVER edit or reorder an applied one (its checksum is stored and a changed one is refused);
 *  - SQL migrations run in one transaction (SQLite DDL is transactional), so a failure leaves the database exactly as it was;
 *  - prefer additive changes (new table/column/index). Use `up(db)` for data fixes that SQL alone cannot express.
 * Version 1 is idempotent (IF NOT EXISTS) on purpose: databases created before the runner existed already hold these tables and simply get recorded as version 1.
 */
export interface Migration { version: number; name: string; sql?: string; up?: (db: DatabaseSync) => void }

const V1 = `
  -- runs, workflows, approvals
  CREATE TABLE IF NOT EXISTS run(id TEXT PRIMARY KEY, workflow_id TEXT, workflow_revision INTEGER, graph_hash TEXT, graph_json TEXT, targets TEXT, status TEXT, created_at INTEGER, updated_at INTEGER);
  CREATE TABLE IF NOT EXISTS node_run(run_id TEXT, node_id TEXT, status TEXT, input_hash TEXT, cache_key TEXT, outputs TEXT, error TEXT, started_at INTEGER, finished_at INTEGER, attempt INTEGER, external_job_id TEXT, cache_hit INTEGER, PRIMARY KEY(run_id,node_id), FOREIGN KEY(run_id) REFERENCES run(id));
  CREATE TABLE IF NOT EXISTS run_event(run_id TEXT, seq INTEGER, node_id TEXT, kind TEXT, status TEXT, data TEXT, at INTEGER, PRIMARY KEY(run_id,seq), FOREIGN KEY(run_id) REFERENCES run(id));
  CREATE TABLE IF NOT EXISTS cache_entry(cache_key TEXT PRIMARY KEY, node_type TEXT, outputs TEXT, created_at INTEGER);
  CREATE TABLE IF NOT EXISTS workflow(id TEXT PRIMARY KEY, name TEXT, revision INTEGER, json TEXT, updated_at INTEGER);
  CREATE TABLE IF NOT EXISTS workflow_revision(id TEXT, revision INTEGER, json TEXT, saved_at INTEGER, PRIMARY KEY(id,revision));
  CREATE TABLE IF NOT EXISTS approval(id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, node_id TEXT, artifact_hash TEXT, decision TEXT, actor TEXT, at INTEGER);
  -- queue and creator projects
  CREATE TABLE IF NOT EXISTS queued_run(id TEXT PRIMARY KEY, workflow_id TEXT, revision INTEGER, targets TEXT, state TEXT, error TEXT, continued_from TEXT, continued_by TEXT, created_at INTEGER, updated_at INTEGER);
  CREATE TABLE IF NOT EXISTS creator_project(id TEXT PRIMARY KEY, workflow_id TEXT UNIQUE, brief TEXT, created_at INTEGER);
  -- publishing
  CREATE TABLE IF NOT EXISTS publishing_job(id TEXT PRIMARY KEY, project_id TEXT, export_id TEXT, asset_hash TEXT NOT NULL, asset_path TEXT, media_json TEXT, platform TEXT NOT NULL, account_ref TEXT NOT NULL, metadata_json TEXT NOT NULL, metadata_hash TEXT NOT NULL, scheduled_at_utc TEXT, timezone TEXT NOT NULL, status TEXT NOT NULL, provider TEXT NOT NULL, remote_post_id TEXT, attempt INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER, idempotency_key TEXT NOT NULL, consent_id TEXT, last_error TEXT, logical_key TEXT, visibility TEXT, media_url TEXT, intent_json TEXT, intent_at INTEGER, group_id TEXT, rule_id TEXT, post_url TEXT, reconnect_required INTEGER DEFAULT 0, lease_owner TEXT, lease_expires_at INTEGER, created_at INTEGER, updated_at INTEGER, allow_duplicate INTEGER DEFAULT 0, note TEXT);
  CREATE UNIQUE INDEX IF NOT EXISTS ux_publishing_logical ON publishing_job(logical_key) WHERE logical_key IS NOT NULL AND status NOT IN ('canceled');
  CREATE INDEX IF NOT EXISTS ix_publishing_status ON publishing_job(status, scheduled_at_utc);
  CREATE TABLE IF NOT EXISTS consent(id TEXT PRIMARY KEY, actor TEXT NOT NULL, scope TEXT NOT NULL, account TEXT NOT NULL, platform TEXT NOT NULL, export_hash TEXT NOT NULL, metadata_hash TEXT NOT NULL, visibility TEXT NOT NULL, schedule TEXT, created_at INTEGER, expires_at INTEGER, revoked_at INTEGER, kind TEXT DEFAULT 'post', rule_id TEXT);
  CREATE TABLE IF NOT EXISTS rule(id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 1, workflow_revision INTEGER, accounts TEXT, calendar TEXT, max_per_day INTEGER, policy TEXT, budget TEXT, consent_scope TEXT, updated_at INTEGER);
  CREATE TABLE IF NOT EXISTS audit_log(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, job_id TEXT, data TEXT);
  CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'audit_log is append-only'); END;
  CREATE TABLE IF NOT EXISTS publishing_setting(key TEXT PRIMARY KEY, value TEXT);
  -- series
  CREATE TABLE IF NOT EXISTS series(id TEXT PRIMARY KEY, name TEXT, bible TEXT, created_at INTEGER, updated_at INTEGER);
  CREATE TABLE IF NOT EXISTS series_episode(id TEXT PRIMARY KEY, series_id TEXT, number INTEGER, title TEXT, idea TEXT, project_id TEXT, workflow_id TEXT, metadata TEXT, created_at INTEGER, UNIQUE(series_id, number));
`;
const V2 = `
  CREATE INDEX IF NOT EXISTS ix_run_workflow ON run(workflow_id, created_at);
  CREATE INDEX IF NOT EXISTS ix_node_run_run ON node_run(run_id);
  CREATE INDEX IF NOT EXISTS ix_queued_run_workflow ON queued_run(workflow_id, created_at);
  CREATE INDEX IF NOT EXISTS ix_series_episode_series ON series_episode(series_id, number);
  CREATE INDEX IF NOT EXISTS ix_series_episode_project ON series_episode(project_id);
`;
export const MIGRATIONS: Migration[] = [
  { version: 1, name: "baseline schema (runs, queue, creator projects, publishing, series)", sql: V1 },
  { version: 2, name: "lookup indexes for run, queue and series queries", sql: V2 },
];

export class MigrationError extends Error { constructor(message: string, public code: "NEWER_DATABASE" | "CHECKSUM_MISMATCH" | "MIGRATION_FAILED" | "BACKUP_FAILED" | "BAD_MIGRATION_LIST") { super(message); this.name = "MigrationError"; } }
const checksum = (m: Migration) => (m.sql ? crypto.createHash("sha256").update(m.sql).digest("hex") : null);

export function validateMigrations(list: Migration[]) {
  list.forEach((m, i) => { if (m.version !== i + 1) throw new MigrationError(`migration versions must be 1,2,3... in order (found ${m.version} at position ${i + 1})`, "BAD_MIGRATION_LIST"); if (!!m.sql === !!m.up) throw new MigrationError(`migration ${m.version} needs exactly one of sql or up`, "BAD_MIGRATION_LIST"); });
}
const TRACK = "CREATE TABLE IF NOT EXISTS schema_migration(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL, checksum TEXT)";
interface Row { version: number; name: string; applied_at: number; checksum: string | null }
const appliedRows = (db: DatabaseSync): Row[] => (db.prepare("SELECT version, name, applied_at, checksum FROM schema_migration ORDER BY version").all() as unknown as Row[]);
const hasTracking = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migration'").get();
const hasUserTables = (db: DatabaseSync) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'schema_migration' LIMIT 1").get();

export interface SchemaState { current: number; latest: number; applied: { version: number; name: string; appliedAt: number }[]; pending: { version: number; name: string }[]; newerThanApp: boolean; changedAfterApplied: number[]; legacyUnversioned: boolean }
/** Read-only view of where a database stands. Never changes it. */
export function schemaState(db: DatabaseSync, list: Migration[] = MIGRATIONS): SchemaState {
  const rows = hasTracking(db) ? appliedRows(db) : []; const current = rows.at(-1)?.version ?? 0; const latest = list.length;
  return { current, latest, applied: rows.map(r => ({ version: r.version, name: r.name, appliedAt: r.applied_at })), pending: list.filter(m => m.version > current).map(m => ({ version: m.version, name: m.name })),
    newerThanApp: current > latest, changedAfterApplied: rows.filter(r => { const m = list[r.version - 1]; return m && r.checksum && checksum(m) !== r.checksum; }).map(r => r.version), legacyUnversioned: rows.length === 0 && hasUserTables(db) };
}

export interface MigrateOptions { list?: Migration[]; /** where to put a safety copy before changing an existing database */ backupDir?: string; now?: () => number; log?: (m: string) => void }
export interface MigrateResult { from: number; to: number; applied: number[]; backup?: string }

function backup(db: DatabaseSync, dir: string, from: number, ts: number): string | undefined {
  const file = (db.prepare("PRAGMA database_list").all() as any[]).find(d => d.name === "main")?.file as string | undefined; if (!file) return undefined; // in-memory: nothing to copy
  fs.mkdirSync(dir, { recursive: true }); const out = path.join(dir, `storyforge-before-v${from + 1}-${new Date(ts).toISOString().replace(/[:.]/g, "-")}.db`);
  try { db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`); } catch (e) { throw new MigrationError(`could not make a safety copy of the database (${(e as Error).message}); nothing was changed`, "BACKUP_FAILED"); }
  return out;
}

/**
 * Brings the database to the latest version. Safe to call from every opener and from several processes: each migration re-checks inside its own
 * BEGIN IMMEDIATE transaction. Refuses a database written by a NEWER StoryForge or whose applied migration text was edited. An existing database is
 * copied to backupDir (VACUUM INTO, consistent even in WAL mode) before the first pending migration; a brand-new database is not.
 */
export function migrate(db: DatabaseSync, o: MigrateOptions = {}): MigrateResult {
  const list = o.list ?? MIGRATIONS; validateMigrations(list); const now = o.now ?? Date.now;
  db.exec("PRAGMA busy_timeout=5000"); db.exec(TRACK);
  const st = schemaState(db, list);
  if (st.newerThanApp) throw new MigrationError(`this database is at schema version ${st.current} but this StoryForge only knows up to ${st.latest}. Update StoryForge instead of opening it with an older version.`, "NEWER_DATABASE");
  if (st.changedAfterApplied.length) throw new MigrationError(`migration(s) ${st.changedAfterApplied.join(", ")} were changed after being applied. Never edit an applied migration; add a new one.`, "CHECKSUM_MISMATCH");
  if (!st.pending.length) return { from: st.current, to: st.current, applied: [] };
  let bak: string | undefined; if (o.backupDir && (st.current > 0 || st.legacyUnversioned)) bak = backup(db, o.backupDir, st.current, now());
  const applied: number[] = [];
  for (const m of list.filter(x => x.version > st.current)) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (db.prepare("SELECT 1 FROM schema_migration WHERE version=?").get(m.version)) { db.exec("COMMIT"); continue; } // another process got there first
      if (m.sql) db.exec(m.sql); else m.up!(db);
      db.prepare("INSERT INTO schema_migration(version, name, applied_at, checksum) VALUES(?,?,?,?)").run(m.version, m.name, now(), checksum(m)); db.exec("COMMIT"); applied.push(m.version); o.log?.(`schema: applied ${m.version} (${m.name})`);
    } catch (e) {
      try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
      throw new MigrationError(`migration ${m.version} (${m.name}) failed and was rolled back; the database is unchanged${bak ? ` (safety copy: ${bak})` : ""}: ${(e as Error).message}`, "MIGRATION_FAILED");
    }
  }
  return { from: st.current, to: Math.max(st.current, ...applied), applied, ...(bak ? { backup: bak } : {}) };
}
/** The stores' entry point: migrate with backups under <dataRoot>/backups. */
export const migrateDb = (db: DatabaseSync, dataRoot: string) => migrate(db, { backupDir: path.join(dataRoot, "backups") });

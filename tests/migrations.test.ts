import { describe, it, expect, beforeEach } from "vitest"; import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS, MigrationError, migrate, schemaState, validateMigrations, type Migration } from "../src/runtime/migrations.js"; import { RunStore } from "../src/runtime/store.js"; import { PublishingStore } from "../src/publishing/store.js";

let dir: string; beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "sf-mig-")); });
const open = (f = "t.db") => new DatabaseSync(path.join(dir, f)); const tables = (db: DatabaseSync) => (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as any[]).map(r => r.name);
const m = (version: number, sql: string, name = `m${version}`): Migration => ({ version, name, sql });

describe("migration runner", () => {
  it("brings a fresh database to the latest version without a backup, and is a no-op the second time", () => {
    const db = open(); const r = migrate(db, { backupDir: path.join(dir, "bk") }); expect(r).toMatchObject({ from: 0, to: MIGRATIONS.length, applied: MIGRATIONS.map(x => x.version) }); expect(r.backup).toBeUndefined(); expect(fs.existsSync(path.join(dir, "bk"))).toBe(false);
    expect(tables(db)).toEqual(expect.arrayContaining(["run", "node_run", "workflow", "queued_run", "creator_project", "publishing_job", "audit_log", "series", "series_episode", "schema_migration"]));
    expect(migrate(db, { backupDir: path.join(dir, "bk") })).toMatchObject({ applied: [] }); const s = schemaState(db); expect(s).toMatchObject({ current: MIGRATIONS.length, latest: MIGRATIONS.length, pending: [], newerThanApp: false, legacyUnversioned: false });
  });
  it("adopts a database created before the runner existed: data intact, safety copy made, recorded as migrated", () => {
    const db = open(); db.exec("CREATE TABLE workflow(id TEXT PRIMARY KEY, name TEXT, revision INTEGER, json TEXT, updated_at INTEGER); INSERT INTO workflow VALUES('wf1','Old',3,'{}',1)"); expect(schemaState(db).legacyUnversioned).toBe(true);
    const r = migrate(db, { backupDir: path.join(dir, "bk") }); expect(r.applied.length).toBe(MIGRATIONS.length); expect(r.backup).toMatch(/storyforge-before-v1-.*\.db$/); expect(fs.existsSync(r.backup!)).toBe(true);
    expect((db.prepare("SELECT name, revision FROM workflow").get() as any)).toEqual({ name: "Old", revision: 3 }); const copy = new DatabaseSync(r.backup!); expect((copy.prepare("SELECT name FROM workflow").get() as any).name).toBe("Old"); expect((copy.prepare("SELECT COUNT(*) c FROM schema_migration").get() as any).c).toBe(0); copy.close(); // the copy is the state BEFORE any migration was recorded
  });
  it("rolls a failing migration back completely and leaves the version where it was", () => {
    const db = open(); const good = [m(1, "CREATE TABLE a(x INTEGER); INSERT INTO a VALUES(1)")]; migrate(db, { list: good });
    const bad = [...good, m(2, "CREATE TABLE b(y INTEGER); INSERT INTO a VALUES(2); INSERT INTO nope VALUES(1)")];
    expect(() => migrate(db, { list: bad, backupDir: path.join(dir, "bk") })).toThrowError(/migration 2.*rolled back/); expect(tables(db)).not.toContain("b"); expect((db.prepare("SELECT COUNT(*) c FROM a").get() as any).c).toBe(1); expect(schemaState(db, bad).current).toBe(1);
    expect(fs.readdirSync(path.join(dir, "bk")).length).toBe(1); // the safety copy exists
    const fixed = [...good, m(2, "CREATE TABLE b(y INTEGER)")]; expect(migrate(db, { list: fixed }).applied).toEqual([2]);
  });
  it("supports data migrations written in code and records them", () => {
    const db = open(); migrate(db, { list: [m(1, "CREATE TABLE a(x INTEGER); INSERT INTO a VALUES(1),(2)")] });
    const list: Migration[] = [m(1, "CREATE TABLE a(x INTEGER); INSERT INTO a VALUES(1),(2)"), { version: 2, name: "double", up: d => { d.exec("UPDATE a SET x = x * 2"); } }]; migrate(db, { list }); expect((db.prepare("SELECT SUM(x) s FROM a").get() as any).s).toBe(6);
  });
  it("refuses a database from a newer StoryForge and an applied migration that was edited", () => {
    const db = open(); const v1 = [m(1, "CREATE TABLE a(x INTEGER)")]; migrate(db, { list: [...v1, m(2, "CREATE TABLE b(x INTEGER)")] });
    try { migrate(db, { list: v1 }); expect.unreachable(); } catch (e) { expect(e).toBeInstanceOf(MigrationError); expect((e as MigrationError).code).toBe("NEWER_DATABASE"); }
    try { migrate(db, { list: [m(1, "CREATE TABLE a(x INTEGER, edited TEXT)"), m(2, "CREATE TABLE b(x INTEGER)")] }); expect.unreachable(); } catch (e) { expect((e as MigrationError).code).toBe("CHECKSUM_MISMATCH"); expect(schemaState(db, [m(1, "CREATE TABLE a(x INTEGER, edited TEXT)"), m(2, "CREATE TABLE b(x INTEGER)")]).changedAfterApplied).toEqual([1]); }
  });
  it("validates the migration list itself", () => {
    expect(() => validateMigrations([m(2, "x")])).toThrow(/in order/); expect(() => validateMigrations([m(1, "x"), m(1, "y")])).toThrow(/in order/); expect(() => validateMigrations([{ version: 1, name: "both", sql: "x", up: () => {} }])).toThrow(/exactly one/); expect(() => validateMigrations([{ version: 1, name: "none" }])).toThrow(/exactly one/);
    expect(() => validateMigrations(MIGRATIONS)).not.toThrow();
  });
  it("RunStore and PublishingStore share one file and one version; reopening changes nothing", () => {
    const a = new RunStore(dir); const b = new PublishingStore(dir); expect(schemaState(a.db).current).toBe(MIGRATIONS.length); expect(schemaState(b.db).current).toBe(MIGRATIONS.length); expect(tables(a.db)).toContain("publishing_job");
    a.db.close(); b.close(); const c = new RunStore(dir); expect(schemaState(c.db).applied.length).toBe(MIGRATIONS.length); expect(fs.existsSync(path.join(dir, "backups"))).toBe(false); c.db.close();
  });
  it("opening an old (v1-only) database through the app upgrades it and keeps a backup", () => {
    const f = path.join(dir, "storyforge.db"); const db = new DatabaseSync(f); migrate(db, { list: [MIGRATIONS[0]] }); db.exec("INSERT INTO workflow VALUES('wf9','Keep',1,'{}',1)"); db.close();
    const s = new RunStore(dir); expect(schemaState(s.db).current).toBe(MIGRATIONS.length); expect((s.db.prepare("SELECT name FROM workflow WHERE id='wf9'").get() as any).name).toBe("Keep"); expect(fs.readdirSync(path.join(dir, "backups")).some(n => /before-v2/.test(n))).toBe(true); s.db.close();
  });
});

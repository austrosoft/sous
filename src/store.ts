import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Alert, Notice, Timer } from "./board.js";
import type { EyeRecord } from "./guard.js";
import type { Probe } from "./temps.js";
import type { Watch } from "./watches.js";

/**
 * Timers, alerts, notices, temperatures, cameras and camera watches, in SQLite, so they survive a restart or redeploy.
 * Without a path the database lives in memory only.
 */
export class Store {
  private readonly db: DatabaseSync;

  constructor(path?: string) {
    if (path) mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path ?? ":memory:");
    // FULL: a timer is on disk before set_timer answers.
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS timers (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS alerts (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS probes (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notices (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS eyes (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS watches (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    `);
  }

  load(): { timers: Timer[]; alerts: Alert[]; probes: Probe[]; notices: Notice[] } {
    return { timers: this.read("timers"), alerts: this.read("alerts"), probes: this.read("probes"), notices: this.read("notices") };
  }

  loadEyes(): EyeRecord[] {
    return this.read("eyes");
  }

  saveEyes(eyes: EyeRecord[]): void {
    this.replace({ eyes });
  }

  loadWatches(): Watch[] {
    return this.read("watches");
  }

  private read<T>(table: "timers" | "alerts" | "probes" | "notices" | "eyes" | "watches"): T[] {
    return this.db
      .prepare(`SELECT data FROM ${table} ORDER BY rowid`)
      .all()
      .map((r) => JSON.parse(String(r.data)) as T);
  }

  /** Save the lists together: a fired timer and its alert never get separated. */
  save(timers: Timer[], alerts: Alert[], probes: Probe[], notices: Notice[]): void {
    this.replace({ timers, alerts, probes, notices });
  }

  saveWatches(watches: Watch[]): void {
    this.replace({ watches });
  }

  private replace(tables: Record<string, { id: string }[]>): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [table, rows] of Object.entries(tables)) {
        this.db.exec(`DELETE FROM ${table}`);
        const insert = this.db.prepare(`INSERT INTO ${table} (id, data) VALUES (?, ?)`);
        for (const row of rows) insert.run(row.id, JSON.stringify(row));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  close(): void {
    this.db.close();
  }
}

import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, realpathSync, chmodSync, existsSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { digest } from "./provider-fee-agreements";

/**
 * Durable SYNTHETIC fixture store, never the marketplace DB. No credentials,
 * network, migrations on startup of the app, or environment-variable fallbacks.
 * Production adapter/permissions/retention remain separate reviewed work.
 */
export class SyntheticTaxStore {
  readonly directory: string;
  private db: DatabaseSync;
  constructor(reopenDirectory?: string) {
    const root = realpathSync(tmpdir());
    this.directory = reopenDirectory ?? mkdtempSync(join(root, "nabya-synthetic-tax-"));
    if (dirname(this.directory) !== root || !basename(this.directory).startsWith("nabya-synthetic-tax-") ||
        realpathSync(this.directory) !== this.directory) throw new Error("Isolated synthetic directory required");
    chmodSync(this.directory, 0o700);
    const file = join(this.directory, "synthetic.sqlite");
    if (existsSync(file) && (lstatSync(file).isSymbolicLink() || lstatSync(file).nlink !== 1))
      throw new Error("Linked database file forbidden");
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS evidence(kind TEXT NOT NULL,id TEXT NOT NULL,body TEXT NOT NULL,
        PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS operations(key TEXT PRIMARY KEY,hash TEXT NOT NULL,result TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS evidence_no_update BEFORE UPDATE ON evidence BEGIN
        SELECT RAISE(ABORT,'Append-only evidence'); END;
      CREATE TRIGGER IF NOT EXISTS evidence_no_delete BEFORE DELETE ON evidence BEGIN
        SELECT RAISE(ABORT,'Append-only evidence'); END;`);
  }
  close() { this.db.close(); }
  get<T>(kind: string, id: string): T {
    const row = this.db.prepare("SELECT body FROM evidence WHERE kind=? AND id=?").get(kind, id);
    if (!row) throw new Error(`Missing ${kind} evidence`);
    return JSON.parse(row.body as string);
  }
  list<T>(kind: string): T[] {
    return this.db.prepare("SELECT body FROM evidence WHERE kind=? ORDER BY rowid").all(kind)
      .map(row => JSON.parse(row.body as string));
  }
  append(kind: string, id: string, body: unknown) {
    this.db.prepare("INSERT INTO evidence(kind,id,body) VALUES(?,?,?)").run(kind, id, JSON.stringify(body));
  }
  atomic<T>(key: string, request: unknown, work: () => T): T {
    if (!key.startsWith("synthetic-")) throw new Error("Synthetic idempotency key required");
    const hash = digest(request);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.db.prepare("SELECT hash,result FROM operations WHERE key=?").get(key);
      if (previous) {
        if (previous.hash !== hash) throw new Error("Idempotency key reused with different request");
        this.db.exec("COMMIT"); return JSON.parse(previous.result as string);
      }
      const result = work();
      this.db.prepare("INSERT INTO operations(key,hash,result) VALUES(?,?,?)").run(key, hash, JSON.stringify(result));
      this.db.exec("COMMIT"); return result;
    } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
}

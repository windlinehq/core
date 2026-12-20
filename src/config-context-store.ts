import { Database } from "bun:sqlite";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ConfigRecord } from "@windline/sdk";

const MAX_CONTEXT_BYTES = 1024 * 1024;
const DB_NAME = "config-contexts.sqlite";
const BUSY_TIMEOUT_MS = 10_000;

export interface StoredContext {
  readonly id: string;
  readonly title: string;
  readonly revision: number;
  readonly overrides: Readonly<Record<string, ConfigRecord>>;
}

interface RawContextRow {
  id: string;
  title: string;
  revision: number;
  overrides_json: string;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

function assertIdentity(value: string, label: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid context ${label}: expected a non-empty string.`);
  }
}

function assertExpectedRevision(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid context revision: expected a non-negative safe integer.");
  }
}

function jsonString(value: string): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Context contains a value that cannot be stored as JSON.");
  return encoded;
}

function copyJson(value: unknown, ancestors: Set<object>): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Context contains a non-finite number that cannot be stored as JSON.");
    return value;
  }
  if (typeof value !== "object") throw new Error("Context contains a value that cannot be stored as JSON.");
  if (ancestors.has(value)) throw new Error("Context contains a cycle that cannot be stored as JSON.");

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        throw new Error("Context contains an unsupported array object.");
      }
      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.length !== value.length + 1 || !ownKeys.includes("length")) {
        throw new Error("Context contains an array with extra properties that cannot be stored as JSON.");
      }
      const result: JsonValue[] = [];
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) throw new Error("Context contains a sparse array that cannot be stored as JSON.");
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
          throw new Error("Context contains an array property that cannot be stored as JSON.");
        }
        result.push(copyJson(descriptor.value, ancestors));
      }
      return result;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error("Context contains an unsupported object that cannot be stored as JSON.");
    }
    const keys = Reflect.ownKeys(value);
    const result = Object.create(null) as Record<string, JsonValue>;
    for (const key of keys) {
      if (typeof key !== "string") throw new Error("Context contains a symbol property that cannot be stored as JSON.");
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !("value" in descriptor)) {
        throw new Error("Context contains a property that cannot be stored as JSON.");
      }
      Object.defineProperty(result, key, {
        value: copyJson(descriptor.value, ancestors),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function serializeJson(value: JsonValue): string {
  if (value === null) return "null";
  if (typeof value === "string") return jsonString(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Object.is(value, -0) ? "-0" : String(value);
  if (Array.isArray(value)) return `[${value.map(serializeJson).join(",")}]`;
  return `{${Object.keys(value).map(key => `${jsonString(key)}:${serializeJson(value[key]!)}`).join(",")}}`;
}

function copyOverrides(value: unknown): { copy: Readonly<Record<string, ConfigRecord>>; json: string } {
  const copied = copyJson(value, new Set());
  if (copied === null || Array.isArray(copied) || typeof copied !== "object") {
    throw new Error("Context overrides must be a JSON object.");
  }
  for (const [name, config] of Object.entries(copied)) {
    if (config === null || Array.isArray(config) || typeof config !== "object") {
      throw new Error(`Context override ${JSON.stringify(name)} must be a JSON object.`);
    }
  }
  return { copy: freezeJson(copied) as Readonly<Record<string, ConfigRecord>>, json: serializeJson(copied) };
}

function freezeJson(value: JsonValue): JsonValue {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
    Object.freeze(value);
  }
  return value;
}

function decodeOverrides(json: string, title: string): Readonly<Record<string, ConfigRecord>> {
  if (Buffer.byteLength(json, "utf8") > MAX_CONTEXT_BYTES) {
    throw new Error("Stored context exceeds the 1 MiB limit.");
  }
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new Error("Stored context contains invalid JSON.", { cause: error });
  }
  const copied = copyOverrides(value);
  assertContextSize(title, copied.json);
  return copied.copy;
}

function assertContextSize(title: string, overridesJson: string): void {
  const bytes = Buffer.byteLength(`{"title":${jsonString(title)},"overrides":${overridesJson}}`, "utf8");
  if (bytes > MAX_CONTEXT_BYTES) throw new Error("Context exceeds the 1 MiB limit.");
}

function rowToContext(row: RawContextRow): StoredContext {
  return Object.freeze({
    id: row.id,
    title: row.title,
    revision: row.revision,
    overrides: decodeOverrides(row.overrides_json, row.title),
  });
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

export class ConfigContextStore {
  private readonly dbPath: string;
  private readonly preparedOverrides = new WeakMap<object, string>();
  private db: Database | undefined;

  constructor(home: string) {
    this.dbPath = join(home, "data", DB_NAME);
  }

  open(owner: string, id: string, title: string): StoredContext {
    assertIdentity(owner, "owner");
    assertIdentity(id, "id");
    if (typeof title !== "string") throw new Error("Invalid context title: expected a string.");
    const db = this.ensureDatabase();
    return db.transaction(() => {
      const existing = db.query(`
        SELECT id, title, revision, overrides_json
        FROM config_contexts WHERE owner = ? AND id = ?
      `).get(owner, id) as RawContextRow | null;
      if (existing) return rowToContext(existing);

      const previous = db.query(`
        SELECT last_revision FROM config_context_versions WHERE owner = ? AND id = ?
      `).get(owner, id) as { last_revision: number } | null;
      const revision = previous ? nextRevision(previous.last_revision) : 0;
      const emptyOverrides = "{}";
      assertContextSize(title, emptyOverrides);
      db.query(`
        INSERT INTO config_contexts (owner, id, title, revision, overrides_json)
        VALUES (?, ?, ?, ?, ?)
      `).run(owner, id, title, revision, emptyOverrides);
      db.query(`
        INSERT INTO config_context_versions (owner, id, last_revision) VALUES (?, ?, ?)
        ON CONFLICT(owner, id) DO UPDATE SET last_revision = excluded.last_revision
      `).run(owner, id, revision);
      return rowToContext({ id, title, revision, overrides_json: emptyOverrides });
    }).immediate();
  }

  read(owner: string, id: string): StoredContext | undefined {
    assertIdentity(owner, "owner");
    assertIdentity(id, "id");
    const db = this.existingDatabase();
    if (!db) return undefined;
    const row = db.query(`
      SELECT id, title, revision, overrides_json
      FROM config_contexts WHERE owner = ? AND id = ?
    `).get(owner, id) as RawContextRow | null;
    return row ? rowToContext(row) : undefined;
  }

  readRevision(owner: string, id: string): number | undefined {
    assertIdentity(owner, "owner");
    assertIdentity(id, "id");
    const db = this.existingDatabase();
    if (!db) return undefined;
    const row = db.query(`
      SELECT revision FROM config_contexts WHERE owner = ? AND id = ?
    `).get(owner, id) as { revision: number } | null;
    return row?.revision;
  }

  prepare(overrides: StoredContext["overrides"]): ReturnType<typeof copyOverrides> {
    const prepared = Object.freeze(copyOverrides(overrides));
    this.preparedOverrides.set(prepared, prepared.json);
    return prepared;
  }

  list(owner: string): StoredContext[] {
    assertIdentity(owner, "owner");
    const db = this.existingDatabase();
    if (!db) return [];
    const rows = db.query(`
      SELECT id, title, revision, overrides_json
      FROM config_contexts WHERE owner = ? ORDER BY id COLLATE BINARY
    `).all(owner) as RawContextRow[];
    return rows.map(rowToContext);
  }

  save(
    owner: string,
    id: string,
    expectedRevision: number,
    overrides: StoredContext["overrides"],
  ): StoredContext {
    return this.savePrepared(owner, id, expectedRevision, this.prepare(overrides));
  }

  savePrepared(
    owner: string,
    id: string,
    expectedRevision: number,
    prepared: ReturnType<typeof copyOverrides>,
  ): StoredContext {
    assertIdentity(owner, "owner");
    assertIdentity(id, "id");
    assertExpectedRevision(expectedRevision);
    const json = this.preparedOverrides.get(prepared);
    if (json === undefined) throw new Error("Invalid prepared config context overrides.");
    const db = this.ensureDatabase();
    return db.transaction(() => {
      const current = db.query(`
        SELECT id, title, revision, overrides_json
        FROM config_contexts WHERE owner = ? AND id = ?
      `).get(owner, id) as RawContextRow | null;
      assertCurrentRevision(current, expectedRevision);
      assertContextSize(current.title, json);
      const revision = nextRevision(current.revision);
      db.query(`
        UPDATE config_contexts SET revision = ?, overrides_json = ? WHERE owner = ? AND id = ?
      `).run(revision, json, owner, id);
      db.query(`
        UPDATE config_context_versions SET last_revision = ? WHERE owner = ? AND id = ?
      `).run(revision, owner, id);
      return Object.freeze({ id: current.id, title: current.title, revision, overrides: prepared.copy });
    }).immediate();
  }

  delete(owner: string, id: string, expectedRevision: number): void {
    assertIdentity(owner, "owner");
    assertIdentity(id, "id");
    assertExpectedRevision(expectedRevision);
    const db = this.ensureDatabase();
    db.transaction(() => {
      const current = db.query(`
        SELECT revision FROM config_contexts WHERE owner = ? AND id = ?
      `).get(owner, id) as { revision: number } | null;
      assertCurrentRevision(current, expectedRevision);
      const revision = nextRevision(current.revision);
      db.query(`
        UPDATE config_context_versions SET last_revision = ? WHERE owner = ? AND id = ?
      `).run(revision, owner, id);
      db.query("DELETE FROM config_contexts WHERE owner = ? AND id = ?").run(owner, id);
    }).immediate();
  }

  close(): void {
    if (!this.db) return;
    this.db.close();
    this.db = undefined;
  }

  private ensureDatabase(): Database {
    if (this.db) return this.db;
    const directory = dirname(this.dbPath);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!lstatSync(directory).isDirectory()) throw new Error("Expected data/ to be a directory.");
    this.assertDatabaseFiles();
    this.setPrivateModes();

    const db = new Database(this.dbPath, { create: true });
    try {
      this.verifyDatabaseFile();
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
      db.exec("PRAGMA journal_mode = WAL;");
      // In WAL mode, NORMAL can lose the latest commit on power loss, but remains consistent.
      db.exec("PRAGMA synchronous = NORMAL;");
      db.transaction(() => {
        db.exec(`
          CREATE TABLE IF NOT EXISTS config_contexts (
            owner TEXT NOT NULL,
            id TEXT NOT NULL,
            title TEXT NOT NULL,
            revision INTEGER NOT NULL CHECK (revision >= 0),
            overrides_json TEXT NOT NULL,
            PRIMARY KEY (owner, id)
          );
          CREATE TABLE IF NOT EXISTS config_context_versions (
            owner TEXT NOT NULL,
            id TEXT NOT NULL,
            last_revision INTEGER NOT NULL CHECK (last_revision >= 0),
            PRIMARY KEY (owner, id)
          );
        `);
      }).immediate();
      this.setPrivateModes();
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private existingDatabase(): Database | undefined {
    if (this.db) return this.db;
    let file;
    try {
      file = lstatSync(this.dbPath);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    if (!file.isFile()) throw new Error(`Expected a regular file at ${this.dbPath}.`);
    this.assertDatabaseFiles();
    this.setPrivateModes();
    const db = new Database(this.dbPath);
    try {
      this.verifyDatabaseFile();
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS};`);
      // In WAL mode, NORMAL can lose the latest commit on power loss, but remains consistent.
      db.exec("PRAGMA synchronous = NORMAL;");
      this.setPrivateModes();
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private assertDatabaseFiles(): void {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const path = this.dbPath + suffix;
      try {
        if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file at ${path}.`);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
  }

  private verifyDatabaseFile(): void {
    if (!lstatSync(this.dbPath).isFile()) throw new Error(`Expected a regular file at ${this.dbPath}.`);
  }

  private setPrivateModes(): void {
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      const path = this.dbPath + suffix;
      try {
        if (lstatSync(path).isFile()) chmodSync(path, 0o600);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
  }
}

function nextRevision(revision: number): number {
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Context revision limit reached.");
  }
  return revision + 1;
}

function assertCurrentRevision(
  current: { readonly revision: number } | null,
  expectedRevision: number,
): asserts current is { readonly revision: number } {
  if (!current || current.revision !== expectedRevision) {
    throw new Error(`Stale context revision. Expected ${current?.revision ?? "no current context"}.`);
  }
}

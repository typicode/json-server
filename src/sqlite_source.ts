import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, parse } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { DatabaseError, hasSqliteCode, open, SQLITE_NOTADB } from "./db.ts";
import { readSchema, type ResourceSchema } from "./schema.ts";

export type SourceOptions = {
  /** Receives one line per notable event (a database created, an unusable schema). Default: silent. */
  log?: (line: string) => void;
};

/** The SQL file a database is created from: same directory and name, `.sql` extension. */
export function sqlFileOf(file: string): string {
  const { dir, name } = parse(file);
  return join(dir, `${name}.sql`);
}

/**
 * A SQLite database file, read and written in place. A file that does not exist is
 * created once from the `.sql` file next to it (`sqlFileOf`): its tables and its first
 * rows. Its schema is read from its tables (`readSchema`) again whenever `sync` finds it
 * changed, so a migration run elsewhere is seen by the next operation.
 */
export class SqliteSource {
  readonly db: DatabaseSync;
  readonly #file: string;
  readonly #log: (line: string) => void;
  #schema: Map<string, ResourceSchema>;
  #schemaVersion: number;

  /** Throws `DatabaseError` when the file cannot be created or its tables cannot be mapped to resources. */
  constructor(file: string, { log = () => {} }: SourceOptions = {}) {
    this.#file = file;
    this.#log = log;

    // What v0 and v1 took, and what the database is made from: say what to pass instead.
    const { dir, name, ext } = parse(file);
    const sqlFile = sqlFileOf(file);
    const database = join(dir, `${name}.sqlite`);
    if (ext.toLowerCase() === ".json") {
      throw new DatabaseError(
        `${file}: a JSON file is no longer served, write its tables and rows as SQL in ` +
          `${sqlFile} and pass ${database}, which is created from it`,
      );
    }
    if (ext.toLowerCase() === ".sql") {
      throw new DatabaseError(
        `${file}: this is the SQL a database is created from, pass ${database}`,
      );
    }

    // `DatabaseSync` would create a missing file; a typo must not become an empty database.
    if (!existsSync(file)) {
      create(file, sqlFile);
      log(`created ${file} from ${sqlFile}`);
    }

    this.db = open(file);
    try {
      this.#schemaVersion = schemaVersion(this.db);
      this.#schema = readSchema(this.db, file);
    } catch (error) {
      this.db.close(); // nothing keeps it: the constructor throws
      // SQLite opens any file and fails at the first read; a db.yaml lands here.
      if (!hasSqliteCode(error, SQLITE_NOTADB)) throw error;
      throw new DatabaseError(`${file}: not a SQLite database`);
    }
  }

  schema(): Map<string, ResourceSchema> {
    return this.#schema;
  }

  /**
   * Rereads the schema when it changed: a migration run elsewhere is picked up here.
   * Checking `schema_version` takes a few microseconds, `readSchema` a query per table.
   * While the new tables cannot be mapped, every operation logs why and throws the
   * `DatabaseError` telling the client: the version is not recorded, so the next one tries
   * again.
   */
  sync(): void {
    const version = schemaVersion(this.db);
    if (version === this.#schemaVersion) return;
    try {
      this.#schema = readSchema(this.db, this.#file);
    } catch (error) {
      if (!(error instanceof DatabaseError)) throw error;
      this.#log(`${this.#file} is not usable: ${error.message}`);
      throw new DatabaseError(`${this.#file} is not usable, fix it and retry: ${error.message}`);
    }
    this.#schemaVersion = version;
  }
}

/**
 * Creates the database `file` by running `sqlFile`. It is built under another name and
 * renamed once its SQL ran and its tables map to resources: a failure leaves no file, so
 * the next start runs the corrected SQL. Throws `DatabaseError`, naming the SQL file.
 */
function create(file: string, sqlFile: string): void {
  let sql: string;
  try {
    sql = readFileSync(sqlFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new DatabaseError(`${sqlFile}: ${(error as Error).message}`);
    }
    throw new DatabaseError(
      `${file}: no such file, and no ${sqlFile} to create it from (CREATE TABLE, INSERT)`,
    );
  }

  const temp = `${file}.${process.pid}.tmp`;
  try {
    const db = open(temp);
    try {
      db.exec(sql);
      readSchema(db, sqlFile);
    } finally {
      db.close();
    }
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    if (error instanceof DatabaseError) throw error;
    throw new DatabaseError(`${sqlFile}: ${(error as Error).message}`);
  }
}

/** SQLite bumps it at every schema change, made by any connection. */
function schemaVersion(db: DatabaseSync): number {
  return db.prepare("PRAGMA schema_version").get()?.schema_version as number;
}

import { existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join, parse } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { DatabaseError, hasSqliteCode, open, SQLITE_NOTADB } from "./db.ts";
import { readSchema, type PropertyType, type ResourceSchema } from "./schema.ts";

export type SourceOptions = {
  /** Receives one line per notable event (a database created, an unusable schema). Default: silent. */
  log?: (line: string) => void;
  /**
   * Creates the database again from its SQL file at start, in place of the one there: for
   * development, where the SQL changes, and for a test's fixture. SQL that fails leaves
   * the database as it was. Default: false, the SQL file only creates a missing database.
   */
  reset?: boolean;
};

/** The SQL file a database is created from: same directory and name, `.sql` extension. */
export function sqlFileOf(file: string): string {
  const { dir, name } = parse(file);
  return join(dir, `${name}.sql`);
}

/**
 * A SQLite database file, read and written in place. A file that does not exist is
 * created once from the `.sql` file next to it (`sqlFileOf`): its tables and its first
 * rows; `reset` creates it again at every start. Its schema is read from its tables
 * (`readSchema`) again whenever `sync` finds it changed, so a migration run elsewhere is
 * seen by the next operation.
 */
export class SqliteSource {
  readonly db: DatabaseSync;
  readonly #file: string;
  readonly #log: (line: string) => void;
  #schema: Map<string, ResourceSchema>;
  #schemaVersion: number;

  /** Throws `DatabaseError` when the file cannot be created, opened, or its tables mapped to resources. */
  constructor(file: string, { log = () => {}, reset = false }: SourceOptions = {}) {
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
    const exists = existsSync(file);
    if (reset || !exists) {
      create(file, sqlFile, exists);
      log(`${exists ? "recreated" : "created"} ${file} from ${sqlFile}`);
    }

    try {
      this.db = open(file);
    } catch (error) {
      throw new DatabaseError(`${file}: ${(error as Error).message}`); // a folder, no permission
    }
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
 * Creates the database `file` by running `sqlFile`, in place of the one there when it
 * `exists`. It is built under another name and renamed once its SQL ran and what it made
 * can be served (`check`): a failure leaves no file, or the database as it was, so the
 * next start runs the corrected SQL. Throws `DatabaseError`: on the SQL file, with the
 * line of the statement that failed, or on the database when it cannot be written.
 */
function create(file: string, sqlFile: string, exists: boolean): void {
  let sql: string;
  try {
    sql = readFileSync(sqlFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new DatabaseError(`${sqlFile}: ${(error as Error).message}`);
    }
    throw new DatabaseError(
      exists
        ? `${sqlFile}: no such file, ${file} is created again from it (CREATE TABLE, INSERT)`
        : `${file}: no such file, and no ${sqlFile} to create it from (CREATE TABLE, INSERT)`,
    );
  }

  const temp = `${file}.${process.pid}.tmp`;
  try {
    build(temp, sql, sqlFile);
    // What the database replaced left behind would be read as the new one's.
    for (const suffix of ["-journal", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    if (error instanceof DatabaseError) throw error;
    // Not the SQL: the temporary file or the rename, so the folder.
    throw new DatabaseError(`${file}: cannot be created: ${(error as Error).message}`);
  }
}

/** Runs `sql` into a new database at `path` and checks what it made; closed when it returns. */
function build(path: string, sql: string, sqlFile: string): void {
  using db = open(path);
  try {
    db.exec(sql);
  } catch (error) {
    const failed = failingStatement(sql);
    throw new DatabaseError(
      failed === undefined
        ? `${sqlFile}: ${(error as Error).message}`
        : `${sqlFile}:${failed.line}: ${failed.message}`,
    );
  }
  check(db, sqlFile);
}

/** The blanks and comments before a statement: SQLite counts them as part of its text. */
const BLANKS = /^(?:\s+|--[^\n]*|\/\*[\s\S]*?\*\/)*/;

/**
 * The statement of `sql` that fails and the line it starts at, found by running them one
 * by one in a scratch database: SQLite's message says what failed, not where, and a file
 * of inserts has many alike. `undefined` when none fails this way.
 */
function failingStatement(sql: string): { line: number; message: string } | undefined {
  using db = open(":memory:");
  let rest = sql.replace(BLANKS, "");
  while (rest !== "") {
    try {
      const statement = db.prepare(rest);
      statement.run();
      rest = rest.slice(statement.sourceSQL.length).replace(BLANKS, "");
    } catch (error) {
      const line = sql.slice(0, sql.length - rest.length).split("\n").length;
      return { line, message: (error as Error).message };
    }
  }
  return undefined;
}

/** What a value of a typed column must be, as a SQL condition on `value`, and how to say it is not. */
const VALUE_RULES: Partial<Record<PropertyType, { valid: string; expected: string }>> = {
  boolean: {
    valid: `typeof(value) = 'integer' AND value IN (0, 1)`,
    expected: "a boolean, write true or false",
  },
  array: {
    valid: `CASE WHEN json_valid(value) THEN json_type(value) = 'array' ELSE 0 END`,
    expected: `a JSON array, write it like '["a","b"]'`,
  },
  object: {
    valid: `CASE WHEN json_valid(value) THEN json_type(value) = 'object' ELSE 0 END`,
    expected: `a JSON object, write it like '{"a":1}'`,
  },
};

/**
 * Checks what a SQL file made, where SQLite itself would let a mistake pass in silence:
 * a transaction left open (its rows are gone when the connection closes), no resource at
 * all, a value that is not what its column says (SQLite stores any). Throws
 * `DatabaseError`, one line per problem, each prefixed by `sqlFile`.
 */
function check(db: DatabaseSync, sqlFile: string): void {
  if (db.isTransaction) {
    throw new DatabaseError(`${sqlFile}: a transaction is still open at the end, add COMMIT;`);
  }
  const schema = readSchema(db, sqlFile);
  if (schema.size === 0) {
    throw new DatabaseError(
      `${sqlFile}: creates no resource, a resource is a table with an "id INTEGER PRIMARY KEY" ` +
        `column (not INT, and not a key under another name)`,
    );
  }

  const errors: string[] = [];
  for (const [table, properties] of schema) {
    for (const [property, type] of properties) {
      const rule = VALUE_RULES[type];
      if (rule === undefined) continue;
      // The first row at fault is enough to find the others. Names are identifiers (`readSchema`).
      const row = db
        .prepare(
          `SELECT id FROM (SELECT id, "${property}" AS value FROM "${table}")
           WHERE value IS NOT NULL AND NOT (${rule.valid}) LIMIT 1`,
        )
        .get();
      if (row !== undefined) {
        errors.push(
          `${sqlFile}: ${table}.${property}: the row with id ${row.id} is not ${rule.expected}`,
        );
      }
    }
  }
  if (errors.length > 0) throw new DatabaseError(errors.join("\n"));
}

/** SQLite bumps it at every schema change, made by any connection. */
function schemaVersion(db: DatabaseSync): number {
  return db.prepare("PRAGMA schema_version").get()?.schema_version as number;
}

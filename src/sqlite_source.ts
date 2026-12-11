import { existsSync, readFileSync } from "node:fs";
import { join, parse } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { DatabaseError, hasSqliteCode, open, SQLITE_NOTADB } from "./db.ts";
import { readSchema, type PropertyType, type ResourceSchema } from "./schema.ts";

export type SourceOptions = {
  /** Receives one line per notable event (SQL served from memory, an unusable schema). Default: silent. */
  log?: (line: string) => void;
};

/**
 * What a store operates on, by the extension of `file`. A `.sql` file is run into a
 * database in memory: its tables and its first rows, made again at every start, what is
 * written to it gone when the process stops. Any other file is a SQLite database, read
 * and written in place; it is never created here. Either is checked at start (`check`):
 * what it holds is what the API serves. The schema is read from the tables
 * (`readSchema`) again whenever `sync` finds it changed, so a migration is seen by the
 * next operation: one run by another tool on a database file, or by the host through `db`.
 */
export class SqliteSource {
  readonly db: DatabaseSync;
  readonly #file: string;
  readonly #log: (line: string) => void;
  #schema: Map<string, ResourceSchema>;
  #schemaVersion: number;

  /** Throws `DatabaseError` when the SQL fails, or the database cannot be opened or served as it is. */
  constructor(file: string, { log = () => {} }: SourceOptions = {}) {
    this.#file = file;
    this.#log = log;

    const { dir, ext } = parse(file);
    const sqlFile = join(dir, "seed.sql");
    if (ext.toLowerCase() === ".json") {
      // What v0 and v1 took: say what to pass instead.
      throw new DatabaseError(
        `${file}: a JSON file is no longer served, write its tables and rows as SQL ` +
          `(CREATE TABLE, INSERT) in ${sqlFile} and pass that`,
      );
    }
    const memory = ext.toLowerCase() === ".sql";
    if (memory) {
      this.db = memoryDatabase(file);
    } else {
      // `DatabaseSync` would create a missing file; a typo must not become an empty database.
      if (!existsSync(file)) {
        throw new DatabaseError(
          `${file}: no such file, pass a database that exists, or a SQL file to serve ` +
            `from memory, as in ${sqlFile}`,
        );
      }
      try {
        this.db = open(file);
      } catch (error) {
        throw new DatabaseError(`${file}: ${(error as Error).message}`); // a folder, no permission
      }
    }
    try {
      this.#schemaVersion = schemaVersion(this.db);
      this.#schema = readSchema(this.db, file);
      check(this.db, this.#schema, file);
    } catch (error) {
      this.db.close(); // nothing keeps it: the constructor throws
      // SQLite opens any file and fails at the first read; a db.yaml lands here.
      if (!hasSqliteCode(error, SQLITE_NOTADB)) throw error;
      throw new DatabaseError(`${file}: not a SQLite database`);
    }
    if (memory) log(`serving ${file} from memory: what is written is not saved`);
  }

  schema(): Map<string, ResourceSchema> {
    return this.#schema;
  }

  /**
   * Rereads the schema when it changed: a migration is picked up here.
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
 * A database in memory made by running `sqlFile`. Throws `DatabaseError` on the SQL file:
 * with the line of the statement that failed, or for a transaction left open, which
 * SQLite lets pass in silence (the same SQL run into a database file loses its rows).
 */
function memoryDatabase(sqlFile: string): DatabaseSync {
  let sql: string;
  try {
    sql = readFileSync(sqlFile, "utf8");
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    throw new DatabaseError(
      missing
        ? `${sqlFile}: no such file, write your tables and rows in it (CREATE TABLE, INSERT)`
        : `${sqlFile}: ${(error as Error).message}`,
    );
  }

  const db = open(":memory:");
  try {
    db.exec(sql);
  } catch (error) {
    db.close();
    const failed = failingStatement(sql);
    throw new DatabaseError(
      failed === undefined
        ? `${sqlFile}: ${(error as Error).message}`
        : `${sqlFile}:${failed.line}: ${failed.message}`,
    );
  }
  if (db.isTransaction) {
    db.close();
    throw new DatabaseError(`${sqlFile}: a transaction is still open at the end, add COMMIT;`);
  }
  return db;
}

/** The blanks, comments and stray `;` before a statement: SQLite counts them as part of its text. */
const BLANKS = /^(?:\s+|;|--[^\n]*|\/\*[\s\S]*?\*\/)*/;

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

/**
 * What a value of a typed column must be, as a SQL condition on `value`, and how to say it
 * is not. `other` is the column type to declare for the kind of JSON that is not this one:
 * to SQLite `JSON` is any JSON, here it is an object.
 */
const VALUE_RULES: Partial<
  Record<PropertyType, { valid: string; expected: string; other?: { json: string; type: string } }>
> = {
  boolean: {
    valid: `typeof(value) = 'integer' AND value IN (0, 1)`,
    expected: "a boolean, write true or false",
  },
  array: {
    valid: `CASE WHEN json_valid(value) THEN json_type(value) = 'array' ELSE 0 END`,
    expected: `a JSON array, write it like '["a","b"]'`,
    other: { json: "object", type: "JSON" },
  },
  object: {
    valid: `CASE WHEN json_valid(value) THEN json_type(value) = 'object' ELSE 0 END`,
    expected: `a JSON object, write it like '{"a":1}'`,
    other: { json: "array", type: "ARRAY" },
  },
};

/**
 * Checks what is about to be served, a SQL file's database or a database file, where
 * SQLite itself lets a mistake pass in silence: no resource at all, a value that is not
 * what its column says (SQLite stores any, and reading it back fails). Throws
 * `DatabaseError`, one line per problem, each prefixed by `file`.
 */
function check(db: DatabaseSync, schema: Map<string, ResourceSchema>, file: string): void {
  if (schema.size === 0) {
    throw new DatabaseError(
      `${file}: has no resource, a resource is a table with an "id INTEGER PRIMARY KEY" ` +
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
          `SELECT id, CASE WHEN json_valid(value) THEN json_type(value) END AS json
           FROM (SELECT id, "${property}" AS value FROM "${table}")
           WHERE value IS NOT NULL AND NOT (${rule.valid}) LIMIT 1`,
        )
        .get();
      if (row !== undefined) {
        const other = rule.other?.json === row.json ? rule.other.type : undefined;
        const declare = other === undefined ? "" : `, or declare the column ${other}`;
        errors.push(
          `${file}: ${table}.${property}: the row with id ${row.id} is not ${rule.expected}${declare}`,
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

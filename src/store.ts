import type { DatabaseSync } from "node:sqlite";

import {
  DatabaseError,
  hasSqliteCode,
  readOnly,
  SQLITE_AUTH,
  SQLITE_CONSTRAINT_CHECK,
  SQLITE_CONSTRAINT_FOREIGNKEY,
  SQLITE_CONSTRAINT_NOTNULL,
  SQLITE_CONSTRAINT_TRIGGER,
  SQLITE_CONSTRAINT_UNIQUE,
} from "./db.ts";
import { isPositiveInteger, listOf, type JsonObject, type ValidationError } from "./json_types.ts";
import { foreignKeys, type ResourceSchema } from "./schema.ts";
import type { SqliteSource } from "./sqlite_source.ts";
import {
  fromSqlRow,
  fromSqlValue,
  insertRowSql,
  noRow,
  propertyType,
  toSqlValue,
  updateRowSql,
  type SqlValue,
} from "./sql.ts";
import { countSql, parseProperty, parseQuery, selectSql, type ListParams } from "./where.ts";
import { validateBody, type WriteMode } from "./validate.ts";

/** The HTTP status a `StoreError` stands for. */
export type StoreErrorStatus = 400 | 404 | 409 | 503;

/**
 * The error a `Store` method throws on purpose. `status` and `errors` are the
 * HTTP response it stands for: `c.json({ errors }, status)`.
 */
export class StoreError extends Error {
  readonly status: StoreErrorStatus;
  readonly errors: readonly ValidationError[];

  constructor(status: StoreErrorStatus, errors: readonly ValidationError[]) {
    super(errors.map((e) => (e.field ? `${e.field} ${e.message}` : e.message)).join(", "));
    this.status = status;
    this.errors = errors;
  }
}

/**
 * The rows of each resource, by its name. Given to `createApp`, it types what the store
 * takes and returns; `json-server types` writes it from a database. Default: any name,
 * rows of unknown properties.
 */
export type Resources = Record<string, JsonObject>;

/** The name of a resource of `R`. */
type Name<R> = keyof R & string;

/**
 * The resources of a SQLite database, with the same validation and semantics as the HTTP
 * routes: one method per route, and `count` for the total of a list, throwing a
 * `StoreError` with the status the route would answer (400, 404, 409 or 503), and two
 * without a route, for the host app's own:
 * `query` runs their SQL, `parse` reads a text they received as a property's value. Rows
 * come back as JSON objects, never as raw SQLite rows; `query` types the columns it reads
 * from a table the same way, and returns computed ones as SQLite does.
 *
 * Every operation starts with `source.sync()`, which picks up a schema changed by a
 * migration; one whose tables no longer map is the 503. A write is in the database when
 * it returns.
 */
export class Store<R extends Resources = Resources> {
  /** The SQLite connection. `db.close()` discards the store. */
  readonly db: DatabaseSync;
  readonly #source: SqliteSource;

  constructor(source: SqliteSource) {
    this.#source = source;
    this.db = source.db;
  }

  /** Resource names, sorted. */
  resources(): string[] {
    this.#sync();
    return this.#names();
  }

  /**
   * Rows of `resource` matching `query`: a `ListParams`, or the search params of a
   * `GET /:resource` as they come.
   */
  list<K extends Name<R>>(resource: K, query: ListParams | URLSearchParams = {}): R[K][] {
    this.#sync();
    const schema = this.#resourceSchema(resource);
    const parsed = parseQuery(query, schema);
    if (parsed.errors.length > 0) throw new StoreError(400, parsed.errors);

    const { sql, values } = selectSql(resource, parsed);
    return this.db
      .prepare(sql)
      .all(...values)
      .map((row) => fromSqlRow(row, schema) as R[K]);
  }

  /**
   * How many rows of `resource` the filters of `query` keep, whatever its `limit` and
   * `offset`: the total a page of `list` is a part of.
   */
  count(resource: Name<R>, query: ListParams | URLSearchParams = {}): number {
    this.#sync();
    const parsed = parseQuery(query, this.#resourceSchema(resource));
    if (parsed.errors.length > 0) throw new StoreError(400, parsed.errors);

    const { sql, values } = countSql(resource, parsed);
    return this.db.prepare(sql).get(...values)?.n as number;
  }

  /** The row `id` of `resource`. */
  get<K extends Name<R>>(resource: K, id: number): R[K] {
    const schema = this.#target(resource, id);
    return this.#row(resource, schema, id) as R[K];
  }

  /**
   * Inserts `body` (without an `id`) and returns the created row. A property the body
   * leaves out is not in the `INSERT`, so the column takes its `DEFAULT`, or `NULL`.
   */
  create<K extends Name<R>>(resource: K, body: unknown): R[K] {
    this.#sync();
    const schema = this.#resourceSchema(resource);
    const row = this.#validated(body, schema, "create");
    const columns = [...schema.keys()].filter((property) => Object.hasOwn(row, property));
    const values = columns.map((column) => toSqlValue(row[column]));
    const result = this.#write(
      () => this.db.prepare(insertRowSql(resource, columns)).run(...values),
      () => danglingValues(this.db, resource, row),
    );
    return this.#row(resource, schema, Number(result.lastInsertRowid)) as R[K];
  }

  /** Replaces the row `id` with `body`; an `id` in the body must match, a property left out becomes `null`. Returns the new row. */
  replace<K extends Name<R>>(resource: K, id: number, body: unknown): R[K] {
    const schema = this.#target(resource, id);
    const row = this.#validated(body, schema, "replace");
    if (Object.hasOwn(row, "id") && row.id !== id) throw idMismatch();
    return this.#update(resource, schema, id, row) as R[K];
  }

  /** Merges `body` into the row `id`; an `id` in the body must match. Returns the new row. */
  patch<K extends Name<R>>(resource: K, id: number, body: unknown): R[K] {
    const schema = this.#target(resource, id);
    const patch = this.#validated(body, schema, "patch");
    if (Object.hasOwn(patch, "id") && patch.id !== id) throw idMismatch();

    const row = this.#row(resource, schema, id);
    for (const property of schema.keys()) {
      if (Object.hasOwn(patch, property)) row[property] = patch[property];
    }
    return this.#update(resource, schema, id, row) as R[K];
  }

  /** Deletes the row `id`. */
  remove(resource: Name<R>, id: number): void {
    this.#target(resource, id);
    const result = this.#write(
      () => this.db.prepare(`DELETE FROM "${resource}" WHERE "id" = ?`).run(id),
      () => references(this.db, resource, id),
    );
    if (result.changes === 0) throw missingRow(resource, id);
  }

  /**
   * Runs one read-only SQL statement (the first one of `sql`; anything after a `;` is
   * ignored) and returns its column names and rows. `params` gives its parameters their
   * values, an object for named ones (`:name`), an array for `?`: what a request sent
   * goes there, never into `sql`. A column read straight from a table comes back as `list`
   * returns it (a boolean, an object, an array); a computed one (`count(*)`,
   * `json_extract(...)`) as SQLite returns it. A statement that writes is a 400; any
   * other failure (a syntax error, an unknown parameter) throws SQLite's error, not a
   * `StoreError`: it is a bug of the caller's SQL, not a bad request.
   */
  query(
    sql: string,
    params: Record<string, SqlValue> | SqlValue[] = {},
  ): { columns: string[]; rows: JsonObject[] } {
    this.#sync();
    try {
      return readOnly(this.db, () => {
        const statement = this.db.prepare(sql);
        const meta = statement.columns();
        const columns = meta.map((column) => column.name);
        // SQLite gives the declared type of a column read from a table, alias or not.
        const types = meta.map((column) =>
          column.table === null || column.type === null ? undefined : propertyType(column.type),
        );
        const all = Array.isArray(params) ? statement.all(...params) : statement.all(params);
        const rows = all.map((row) =>
          Object.fromEntries(
            columns.map((name, i) => {
              const type = types[i];
              return [name, type === undefined ? row[name] : fromSqlValue(type, row[name])];
            }),
          ),
        );
        return { columns, rows };
      });
    } catch (error) {
      if (!hasSqliteCode(error, SQLITE_AUTH)) throw error;
      throw new StoreError(400, [
        { message: "only read statements are allowed, write with POST, PUT, PATCH or DELETE" },
      ]);
    }
  }

  /**
   * The value `text` writes for `property` of `resource`, as a filter of `list` reads it
   * from a URL: a number, `true` or `false`, the text itself for a string. For the
   * parameters of `query`: what a request sent is text, and this follows the schema.
   * Throws a 400 on `property` when the text is not such a value, or is missing.
   */
  parse<K extends Name<R>>(
    resource: K,
    property: keyof R[K] & string,
    text: string | undefined,
  ): string | number | boolean {
    this.#sync();
    const parsed = parseProperty(property, text, this.#resourceSchema(resource));
    if (typeof parsed === "string") {
      throw new StoreError(400, [{ field: property, message: parsed }]);
    }
    return parsed.value;
  }

  /** Starts an operation: the source picks up a schema change. One it cannot map is a 503 carrying its reason. */
  #sync(): void {
    try {
      this.#source.sync();
    } catch (error) {
      if (!(error instanceof DatabaseError)) throw error;
      throw new StoreError(503, [{ message: error.message }]);
    }
  }

  #names(): string[] {
    return [...this.#source.schema().keys()].sort();
  }

  #resourceSchema(resource: string): ResourceSchema {
    const schema = this.#source.schema().get(resource);
    if (schema === undefined) {
      // A table written without the key that makes it a resource: say so, not "unknown".
      const table = this.db
        .prepare(
          `SELECT 1 FROM pragma_table_list
           WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' AND name = ?`,
        )
        .get(resource);
      if (table !== undefined) {
        throw notFound(
          `"${resource}" is a table but not a resource, it needs an "id INTEGER PRIMARY KEY" column`,
        );
      }
      const names = this.#names();
      const message = `unknown resource "${resource}"`;
      throw notFound(names.length > 0 ? `${message}, use ${listOf(names)}` : message);
    }
    return schema;
  }

  /** Starts an operation on one row: refuses an impossible id before touching the source, then syncs and resolves the resource. */
  #target(resource: string, id: number): ResourceSchema {
    if (!isPositiveInteger(id)) throw notFound("id must be a positive integer");
    this.#sync();
    return this.#resourceSchema(resource);
  }

  #validated(body: unknown, schema: ResourceSchema, mode: WriteMode): JsonObject {
    const errors = validateBody(body, schema, mode);
    if (errors.length > 0) throw new StoreError(400, errors);
    return body as JsonObject;
  }

  /** Writes every property of `row` over the row `id` and returns the row as stored. */
  #update(resource: string, schema: ResourceSchema, id: number, row: JsonObject): JsonObject {
    const values = [...schema.keys()].map((column) => toSqlValue(row[column]));
    const result = this.#write(
      () => this.db.prepare(updateRowSql(resource, schema)).run(...values, id),
      () => danglingValues(this.db, resource, row),
    );
    if (result.changes === 0) throw missingRow(resource, id);
    return this.#row(resource, schema, id);
  }

  #row(resource: string, schema: ResourceSchema, id: number): JsonObject {
    const row = this.db.prepare(`SELECT * FROM "${resource}" WHERE "id" = ?`).get(id);
    if (row === undefined) throw missingRow(resource, id);
    return fromSqlRow(row, schema);
  }

  /**
   * Runs a write, turning a constraint failure into the error the caller can act on: a
   * foreign key (dangling value, `RESTRICT`ed delete) or a `UNIQUE` is a conflict, a
   * `NOT NULL`, a `CHECK` or a trigger's `RAISE` is invalid input. Constraints are the
   * schema's to declare and SQLite's to enforce; this is where their refusals become
   * responses. `foreignKeyErrors` says which foreign key failed, as SQLite does not.
   */
  #write<T>(fn: () => T, foreignKeyErrors: () => ValidationError[]): T {
    try {
      return fn();
    } catch (error) {
      // A `RESTRICT` raises a trigger error with the foreign key's message.
      if (
        hasSqliteCode(error, SQLITE_CONSTRAINT_FOREIGNKEY) ||
        (hasSqliteCode(error, SQLITE_CONSTRAINT_TRIGGER) &&
          error.message === "FOREIGN KEY constraint failed")
      ) {
        const errors = foreignKeyErrors();
        throw new StoreError(
          409,
          errors.length > 0 ? errors : [{ message: "foreign key constraint failed" }],
        );
      }
      if (hasSqliteCode(error, SQLITE_CONSTRAINT_UNIQUE)) {
        throw new StoreError(409, [{ field: constraintColumn(error), message: "must be unique" }]);
      }
      if (hasSqliteCode(error, SQLITE_CONSTRAINT_NOTNULL)) {
        throw new StoreError(400, [
          { field: constraintColumn(error), message: "must not be null" },
        ]);
      }
      // SQLite's message is the most useful there is: a trigger's `RAISE(ABORT, '...')`
      // carries its author's, a `CHECK` names the failed expression (or the constraint's
      // name), `CHECK constraint failed: "draft" IN (0, 1)`.
      if (hasSqliteCode(error, SQLITE_CONSTRAINT_TRIGGER, SQLITE_CONSTRAINT_CHECK)) {
        throw new StoreError(400, [{ message: error.message }]);
      }
      throw error;
    }
  }
}

// SQLite does not say which foreign key failed. The failed statement was rolled back,
// so the functions below find it by reading the keys (`foreignKeys`) and the rows as
// they were.

/** The values of `row` that point to no row, on their column. */
function danglingValues(db: DatabaseSync, resource: string, row: JsonObject): ValidationError[] {
  const keys = foreignKeys(db).filter((fk) => fk.child === resource);
  return keys.flatMap(({ table, from, to }) => {
    const value = toSqlValue(row[from]);
    if (value == null || to === null) return [];
    const found = db.prepare(`SELECT 1 FROM "${table}" WHERE "${to}" = ?`).get(value);
    return found ? [] : [{ field: from, message: noRow(table, to, value) }];
  });
}

/** The tables whose rows still point to the row `id` of `resource`. */
function references(db: DatabaseSync, resource: string, id: number): ValidationError[] {
  const keys = foreignKeys(db).filter((fk) => fk.table.toLowerCase() === resource.toLowerCase());
  return keys.flatMap(({ child, from, to }) => {
    if (to === null) return [];
    const found = db
      .prepare(
        `SELECT 1 FROM "${child}" WHERE "${from}" IN (SELECT "${to}" FROM "${resource}" WHERE "id" = ?)`,
      )
      .get(id);
    const message = `the row is still referenced by "${from}" in "${child}", delete or update those rows first`;
    return found ? [{ message }] : [];
  });
}

/** The column of a `... constraint failed: table.column` SQLite message; `undefined` if unreadable. */
function constraintColumn(error: Error): string | undefined {
  return /constraint failed: [^.\s]+\.(\S+)$/.exec(error.message)?.[1];
}

function notFound(message: string): StoreError {
  return new StoreError(404, [{ message }]);
}

function missingRow(resource: string, id: number): StoreError {
  return notFound(noRow(resource, "id", id));
}

function idMismatch(): StoreError {
  return new StoreError(409, [{ field: "id", message: "does not match the id in the path" }]);
}

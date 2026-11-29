// What the test files share. Named `.test.ts` so the build leaves it out like them; the
// runner also loads it on its own, as a test file with no test.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after } from "node:test";

import { valueType, type JsonObject } from "./json_types.ts";
import { insertRowSql, toSqlValue } from "./sql.ts";
import { SqliteSource } from "./sqlite_source.ts";
import { Store, StoreError, type StoreErrorStatus } from "./store.ts";

const dirs: string[] = [];
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A new temporary directory, removed when the test file that asked for it is done. */
export function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "json-server-"));
  dirs.push(dir);
  return dir;
}

/** Rows by table, as a test writes its data: `{ posts: [{ id: 1, title: "Hello" }] }`. */
export type Rows = Record<string, JsonObject[]>;

const COLUMN_TYPE: Record<string, string> = {
  string: "TEXT",
  number: "REAL",
  boolean: "BOOLEAN",
  object: "JSON",
  array: "ARRAY",
};

/** The column type of the first value a property has in `rows`; `TEXT` when it has none. */
function columnType(rows: readonly JsonObject[], property: string): string {
  const value = rows.map((row) => row[property]).find((v) => v !== null && v !== undefined);
  return COLUMN_TYPE[valueType(value)] ?? "TEXT";
}

/**
 * The path of a temporary `db.sqlite` holding `rows`. `ddl` runs first; a table it does
 * not create gets an `id INTEGER PRIMARY KEY` and one column per property, typed by its
 * first value. Foreign keys are enforced: a parent goes before its children.
 */
export function tempDb(rows: Rows, ddl = ""): string {
  const file = path.join(tempDir(), "db.sqlite");
  const db = new DatabaseSync(file);
  db.exec(ddl);
  for (const [table, tableRows] of Object.entries(rows)) {
    const properties = [...new Set(tableRows.flatMap((row) => Object.keys(row)))];
    const columns = properties
      .filter((property) => property !== "id")
      .map((property) => `"${property}" ${columnType(tableRows, property)}`);
    db.exec(
      `CREATE TABLE IF NOT EXISTS "${table}" (${[`"id" INTEGER PRIMARY KEY`, ...columns].join(", ")})`,
    );
    for (const row of tableRows) {
      const keys = Object.keys(row);
      db.prepare(insertRowSql(table, keys)).run(...keys.map((key) => toSqlValue(row[key])));
    }
  }
  db.close();
  return file;
}

/** A store on a temporary database holding `rows` (see `tempDb`). */
export function tempStore(rows: Rows, ddl?: string): { store: Store } {
  return { store: new Store(new SqliteSource(tempDb(rows, ddl))) };
}

/** For `assert.throws`: the error is a `StoreError` with this status. */
export const status =
  (code: StoreErrorStatus) =>
  (error: unknown): boolean =>
    error instanceof StoreError && error.status === code;

// What the test files share. Named `.test.ts` so the build leaves it out like them; the
// runner also loads it on its own, as a test file with no test.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after } from "node:test";

import { SqliteSource } from "./sqlite_source.ts";
import { Store, StoreError, type Resources, type StoreErrorStatus } from "./store.ts";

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

/** The path of a temporary `seed.sql` holding `sql`. */
export function tempSql(sql: string): string {
  const file = path.join(tempDir(), "seed.sql");
  writeFileSync(file, sql);
  return file;
}

/** The path of a temporary `db.sqlite` made by running `sql`: its tables and its rows. */
export function tempDb(sql: string): string {
  const file = path.join(tempDir(), "db.sqlite");
  using db = new DatabaseSync(file);
  db.exec(sql);
  return file;
}

/** A store on a temporary database made by running `sql` (see `tempDb`). */
export function tempStore<R extends Resources = Resources>(sql: string): { store: Store<R> } {
  return { store: new Store<R>(new SqliteSource(tempDb(sql))) };
}

/** For `assert.throws`: the error is a `StoreError` with this status. */
export const status =
  (code: StoreErrorStatus) =>
  (error: unknown): boolean =>
    error instanceof StoreError && error.status === code;

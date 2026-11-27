// What the test files share. Named `.test.ts` so the build leaves it out like them; the
// runner also loads it on its own, as a test file with no test.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after } from "node:test";

import { JsonSource, schemaFileOf } from "./json_source.ts";
import type { SourceOptions } from "./source.ts";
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

/** A temporary `db.json` holding `dataset`, with `schema` as its schema file next to it when given. */
export function tempJson(dataset: unknown, schema?: string): { file: string; schemaFile: string } {
  const file = path.join(tempDir(), "db.json");
  writeFileSync(file, JSON.stringify(dataset));
  const schemaFile = schemaFileOf(file);
  if (schema !== undefined) writeFileSync(schemaFile, schema);
  return { file, schemaFile };
}

/** A store on a temporary `db.json` holding `dataset` (see `tempJson`), and that file. */
export function tempStore(
  dataset: unknown,
  schema?: string,
  options: SourceOptions = {},
): { store: Store; file: string } {
  const { file } = tempJson(dataset, schema);
  return { store: new Store(new JsonSource(file, options)), file };
}

/** For `assert.throws`: the error is a `StoreError` with this status. */
export const status =
  (code: StoreErrorStatus) =>
  (error: unknown): boolean =>
    error instanceof StoreError && error.status === code;

import { DatabaseSync } from "node:sqlite";

/** The database cannot be served: a file is missing or unreadable, its SQL fails, its tables do not map. */
export class DatabaseError extends Error {}

/**
 * Opens `path` with foreign keys enforced. A file may be written by another process (a
 * migration, `sqlite3`): rather than fail at once with `SQLITE_BUSY`, wait up to five
 * seconds for its lock.
 */
export function open(path: string): DatabaseSync {
  return new DatabaseSync(path, { enableForeignKeyConstraints: true, timeout: 5000 });
}

/**
 * SQLite result codes. `node:sqlite` puts the (extended) code on a thrown error as
 * `errcode` but exports neither the codes nor the error type, so they live here.
 * https://sqlite.org/rescode.html
 */
export const SQLITE_NOTADB = 26; // the file is not a database
export const SQLITE_CONSTRAINT_CHECK = 275;
export const SQLITE_CONSTRAINT_FOREIGNKEY = 787;
export const SQLITE_CONSTRAINT_NOTNULL = 1299;
export const SQLITE_CONSTRAINT_TRIGGER = 1811; // what ON DELETE RESTRICT raises
export const SQLITE_CONSTRAINT_UNIQUE = 2067;

/** Whether `error` was thrown by `node:sqlite` with one of these result codes. */
export function hasSqliteCode(
  error: unknown,
  ...codes: number[]
): error is Error & { errcode: number } {
  if (!(error instanceof Error)) return false;
  const { errcode } = error as { errcode?: unknown };
  return typeof errcode === "number" && codes.includes(errcode);
}

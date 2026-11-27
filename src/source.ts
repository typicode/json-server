import type { DatabaseSync } from "node:sqlite";

import type { ResourceSchema } from "./schema.ts";

/** The source cannot be loaded: a file is missing or unreadable, its content is invalid. */
export class DatasetError extends Error {}

export type SourceOptions = {
  /** Receives one line per notable event (a reload, an unusable file). Default: silent. */
  log?: (line: string) => void;
};

/**
 * What a `Store` operates on: a SQLite connection, its schema, and the hooks to refresh
 * or persist them. `JsonSource` mirrors a JSON file into memory;
 * `SqliteSource` opens a database file in place.
 */
export interface Source {
  /** The current connection; a source may replace it at a `sync`. */
  readonly db: DatabaseSync;
  /** The current schema. May change from one call to the next, after a `sync`. */
  schema(): Map<string, ResourceSchema>;
  /** Runs at the start of every store operation: picks up an external change. Throws `DatasetError` (see `unusable`) while the source cannot be loaded, which the store answers with a 503. */
  sync(): void;
  /** Runs after every successful write. */
  persist(): void;
}

/**
 * What a `sync` throws for the `error` that kept `file` from loading: when it is a
 * `DatasetError`, logs why and returns the one telling the client; anything else is a bug
 * and comes back as it is.
 */
export function unusable(file: string, error: unknown, log: (line: string) => void): unknown {
  if (!(error instanceof DatasetError)) return error;
  log(`${file} is not usable: ${error.message}`);
  return new DatasetError(`${file} is not usable, fix it and retry: ${error.message}`);
}

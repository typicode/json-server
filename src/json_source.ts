import {
  appendFileSync,
  chmodSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, parse } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { open } from "./db.ts";
import { validateDataset } from "./validate.ts";
import type { Dataset, JsonObject } from "./json_types.ts";
import { foreignKeys, readSchema, tableNames, type ResourceSchema } from "./schema.ts";
import { DatasetError, unusable, type Source, type SourceOptions } from "./source.ts";
import {
  createTableSql,
  fromSqlRow,
  insertRowSql,
  noRow,
  resourceColumns,
  toSqlValue,
} from "./sql.ts";

/** The schema file that goes with a JSON file: same directory and name, `.schema.sql` extension. */
export function schemaFileOf(file: string): string {
  const { dir, name } = parse(file);
  return join(dir, `${name}.schema.sql`);
}

/**
 * A JSON file mirrored into an in-memory SQLite connection, its tables declared by the
 * `.schema.sql` file next to it (`schemaFileOf`), which JSON Server creates and appends to but
 * never edits. `sync` reloads when either file changed, and throws a `DatasetError`
 * as long as they fail to load. `persist` writes the dataset back to the JSON file.
 */
export class JsonSource implements Source {
  readonly #file: string;
  readonly #schemaFile: string;
  readonly #log: (line: string) => void;
  // The connection, its schema and the text of both files as last loaded or written,
  // replaced together at a reload. `sync` rereads the files and treats any difference as
  // an edit to reload.
  #current: Loaded;

  /** Throws `DatasetError` when the files cannot be loaded. */
  constructor(file: string, { log = () => {} }: SourceOptions = {}) {
    this.#file = file;
    this.#schemaFile = schemaFileOf(file);
    this.#log = log;
    this.#current = this.#load(this.#readFiles());
  }

  /** The current connection: a reload opens a new one, so read it when needed rather than keeping it. */
  get db(): DatabaseSync {
    return this.#current.db;
  }

  schema(): Map<string, ResourceSchema> {
    return this.#current.schema;
  }

  /**
   * Reloads the files if one changed on disk since it was last loaded or written. Runs at
   * the start of every operation, so an edit is noticed by the first operation after it.
   * While the files fail to load, every operation logs why and throws: nothing is
   * recorded as loaded, so the next one tries again.
   */
  sync(): void {
    try {
      const files = this.#readFiles();
      const changed: string[] = [];
      if (files.data !== this.#current.data) changed.push(this.#file);
      if (files.ddl !== this.#current.ddl) changed.push(this.#schemaFile);
      if (changed.length === 0) return;

      const next = this.#load(files);
      this.#current.db.close();
      this.#current = next;
      this.#log(`reloaded ${changed.join(", ")}`);
    } catch (error) {
      throw unusable(this.#file, error, this.#log);
    }
  }

  /**
   * Copies the database, schema and rows, to a new SQLite file at `target`: what
   * `SqliteSource` expects. Throws `DatasetError` if `target` exists.
   */
  export(target: string): void {
    this.sync();
    try {
      this.db.prepare("VACUUM INTO ?").run(target);
    } catch (error) {
      throw new DatasetError(`${target}: ${(error as Error).message}`);
    }
  }

  /**
   * Writes the whole dataset back to the JSON file. What it wrote is what is loaded, so
   * the next `sync` does not reload it. When it fails, the file lacks a write the database
   * has: nothing is recorded as loaded, so the next `sync` reloads the file, the truth.
   */
  persist(): void {
    const { db, schema } = this.#current;
    try {
      const text = `${JSON.stringify(dumpDataset(db, schema), null, 2)}\n`;
      writeFileAtomically(this.#file, text);
      this.#current.data = text;
    } catch (error) {
      this.#current.data = null;
      throw error;
    }
  }

  /** The text of the JSON file (which must exist) and of the schema file (which may not). Throws `DatasetError`. */
  #readFiles(): Files {
    let data: string;
    try {
      data = readFileSync(this.#file, "utf8"); // Node's message names the file already
    } catch (error) {
      throw new DatasetError((error as Error).message);
    }
    return { data, ddl: readText(this.#schemaFile) };
  }

  /**
   * Builds a new database from the files' text and returns it with its schema, the
   * current one untouched. Appends the tables the data has and the schema file does not
   * to the schema file (created when missing); the `ddl` returned is the file's text
   * after that. Throws `DatasetError` when the data does not parse or does not fit, or
   * the schema file cannot be written.
   */
  #load(files: Files): Loaded {
    const data = parseJson(this.#file, files.data);
    const { db, schema, inferred } = build(data, files.ddl ?? "", this.#file, this.#schemaFile);
    if (inferred.size === 0) return { db, schema, ...files };

    const tables = [...inferred].map(([r, s]) => `${createTableSql(r, s)};`).join("\n\n");
    const created = files.ddl === null;
    const ddl = created ? `${schemaHeader(this.#file)}\n${tables}\n` : `${files.ddl}\n${tables}\n`;
    try {
      if (created) writeFileAtomically(this.#schemaFile, ddl);
      else appendFileSync(this.#schemaFile, `\n${tables}\n`);
    } catch (error) {
      db.close(); // nothing keeps it: the caller never gets it
      const reason = (error as Error).message;
      throw new DatasetError(`${this.#schemaFile}: cannot be written: ${reason}`);
    }
    if (created) {
      this.#log(`created ${this.#schemaFile}`);
    } else {
      const names = [...inferred.keys()].map((r) => `"${r}"`).join(", ");
      this.#log(`added ${names} to ${this.#schemaFile}`);
    }
    return { db, schema, data: files.data, ddl };
  }
}

/** The text of the JSON file and of the schema file (`null` when it does not exist). */
type Files = { data: string; ddl: string | null };

/**
 * A database, its schema, and the text of the files it was built from; `data` is `null`
 * once the database holds a write the JSON file does not.
 */
type Loaded = {
  db: DatabaseSync;
  schema: Map<string, ResourceSchema>;
  data: string | null;
  ddl: string | null;
};

/**
 * Builds an in-memory database from the data: runs the schema SQL, checks the data
 * against the tables it declared, creates the tables it did not declare from the data,
 * inserts every row, and checks the foreign keys. Each problem with the data is a line
 * of the `DatasetError`, prefixed by `file`. Returns the database, its schema with
 * the resources in the data's order, and the tables it had to infer. Throws
 * `DatasetError` on any failure, with nothing left open.
 */
function build(
  data: unknown,
  ddl: string,
  file: string,
  schemaFile: string,
): {
  db: DatabaseSync;
  schema: Map<string, ResourceSchema>;
  inferred: Map<string, ResourceSchema>;
} {
  const db = open();
  try {
    try {
      db.exec(ddl);
    } catch (error) {
      throw new DatasetError(`${schemaFile}: ${(error as Error).message}`);
    }
    const declared = readSchema(db, schemaFile);

    const fail = (errors: string[]) =>
      new DatasetError(errors.map((error) => `${file}: ${error}`).join("\n"));

    const otherTables = new Set(tableNames(db).filter((table) => !declared.has(table)));
    const { errors, inferred } = validateDataset(data, declared, schemaFile, otherTables);
    if (errors.length > 0) throw fail(errors);

    const dataset = data as Dataset;
    // The name may be taken: a view, a virtual table, an index, a table in another case.
    const taken: string[] = [];
    for (const [resource, schema] of inferred) {
      try {
        db.exec(createTableSql(resource, schema));
      } catch (error) {
        const reason = `${(error as Error).message} in ${schemaFile}`;
        taken.push(`${resource}: ${reason} (names ignore case), rename one of them`);
      }
    }
    if (taken.length > 0) throw fail(taken);
    // The data's order, so a save keeps the file's; tables only the schema declares last.
    const all = new Map([...declared, ...inferred]);
    const schema = new Map([...Object.keys(dataset).map((r) => [r, all.get(r)!] as const), ...all]);

    // Rows go in file order, a child before its parent if the file says so: foreign keys
    // are checked once all are in.
    db.exec("PRAGMA foreign_keys = OFF");
    for (const [resource, columns] of schema) {
      const error = insertRows(db, resource, columns, dataset[resource] ?? []);
      if (error !== undefined) throw fail([error]);
    }
    const dangling = danglingKeys(db, dataset, file, schemaFile);
    if (dangling.length > 0) throw new DatasetError(dangling.join("\n"));
    db.exec("PRAGMA foreign_keys = ON");
    return { db, schema, inferred };
  } catch (error) {
    db.close();
    throw error;
  }
}

/** The comment opening a schema file JSON Server creates. */
function schemaHeader(file: string): string {
  return (
    `-- Generated by JSON Server from ${file}: its tables, columns and types.\n` +
    `-- Edit freely (REFERENCES, NOT NULL, UNIQUE, CHECK). JSON Server only appends to this\n` +
    `-- file: the CREATE TABLE of a resource it finds in the data and not here.\n`
  );
}

function parseJson(file: string, raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new DatasetError(`${file}: not valid JSON: ${(error as Error).message}`);
  }
}

/** The file's content, or `null` when it does not exist. Throws `DatasetError` on any other failure. */
function readText(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new DatasetError(`${file}: ${(error as Error).message}`);
  }
}

// Persistence helpers: filling a database from a dataset, and the file side.

/**
 * Inserts the rows of a resource, `id` included. A property the table has and the row
 * lacks is `NULL`. Returns the first constraint the table carries (`NOT NULL`, `UNIQUE`,
 * `CHECK`) that a row fails, with its path.
 */
function insertRows(
  db: DatabaseSync,
  resource: string,
  schema: ResourceSchema,
  rows: readonly JsonObject[],
): string | undefined {
  const columns = resourceColumns(schema);
  const insert = db.prepare(insertRowSql(resource, columns));
  for (const [index, row] of rows.entries()) {
    try {
      insert.run(...columns.map((column) => toSqlValue(row[column])));
    } catch (error) {
      return `${resource}[${index}]: ${(error as Error).message}`;
    }
  }
  return undefined;
}

/**
 * Every row with a foreign key that points to no row, as a line naming its file and its
 * path there: down to the value when the key is one column (`foreignKeys`), the row
 * otherwise. A row that is not in the data was put there by the schema file (an `INSERT`
 * after a `PRAGMA foreign_keys = OFF`, a trigger): the line names that file.
 */
function danglingKeys(
  db: DatabaseSync,
  dataset: Dataset,
  file: string,
  schemaFile: string,
): string[] {
  const failures = db.prepare("PRAGMA foreign_key_check").all() as {
    table: string;
    rowid: number | null; // null in a WITHOUT ROWID table
    parent: string;
    fkid: number;
  }[];
  if (failures.length === 0) return [];

  const keys = foreignKeys(db);
  // The index of a table's rows, built once however many of them fail: a file that stays
  // broken is rebuilt at every call.
  const indexes = new Map<string, Map<unknown, number>>();
  return failures.map(({ table, rowid, parent, fkid }) => {
    let indexOf = indexes.get(table);
    if (indexOf === undefined) {
      indexOf = new Map((dataset[table] ?? []).map((row, index) => [row.id, index]));
      indexes.set(table, indexOf);
    }
    // A resource's rowid is its id.
    const index = indexOf.get(rowid);
    if (index === undefined) {
      const which = rowid === null ? "" : ` (rowid ${rowid})`;
      return `${schemaFile}: ${table}: a row this file inserts${which} points to no row in "${parent}"`;
    }
    const at = `${file}: ${table}[${index}]`;
    const fk = keys.find((fk) => fk.child === table && fk.id === fkid);
    if (fk === undefined || fk.to === null) {
      return `${at}: no row in "${parent}" matches its foreign key`;
    }
    const value = toSqlValue(dataset[table]![index]![fk.from]);
    return `${at}.${fk.from}: ${noRow(parent, fk.to, value)}`;
  });
}

/**
 * Reads every resource back out of SQLite as a dataset: resources in schema order,
 * rows by ascending `id`, and `id` first in each row.
 */
export function dumpDataset(db: DatabaseSync, schema: Map<string, ResourceSchema>): Dataset {
  const dataset: Dataset = {};
  for (const [resource, resourceSchema] of schema) {
    const rows = db.prepare(`SELECT * FROM "${resource}" ORDER BY "id"`).all();
    dataset[resource] = rows.map((row) => fromSqlRow(row, resourceSchema));
  }
  return dataset;
}

/**
 * Writes `content` to `file` atomically: it goes to a temporary file in the same
 * directory, which is then renamed over the target, with its permissions. A crash
 * mid-write leaves the old file intact rather than a truncated one.
 */
export function writeFileAtomically(file: string, content: string): void {
  const temp = `${file}.${process.pid}.tmp`;
  // A new file takes the place of the old one: with the default permissions, a data file
  // kept to its owner (600) would come back readable by all (644).
  const mode = statSync(file, { throwIfNoEntry: false })?.mode;
  try {
    writeFileSync(temp, content, { mode: mode === undefined ? 0o666 : mode & 0o777 });
    if (mode !== undefined) chmodSync(temp, mode & 0o777); // the umask may have narrowed it
    renameSync(temp, file);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

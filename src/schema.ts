import type { DatabaseSync } from "node:sqlite";

import { DatabaseError } from "./db.ts";
import { propertyType } from "./sql.ts";

export type PropertyType = "string" | "number" | "boolean" | "object" | "array";

/**
 * What a table and a column may be named, a resource's or not. A name goes as it is into
 * SQL, URLs and the home page, so `readSchema` refuses any other.
 */
const NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `NAME_PATTERN` in words, to end the message refusing a name. */
const NAME_RULE = "use letters, digits and _, not starting with a digit";

/** Property -> type. */
export type ResourceSchema = Map<string, PropertyType>;

/**
 * The plain tables of the database, in creation order: no view, no virtual table (an
 * FTS index) and none of the shadow tables a virtual table brings along.
 */
export function tableNames(db: DatabaseSync): string[] {
  return db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
         AND name IN (SELECT name FROM pragma_table_list WHERE schema = 'main' AND type = 'table')
       ORDER BY rowid`,
    )
    .all()
    .map((row) => row.name as string);
}

/**
 * Reads the schema from the tables of `db`. Every plain table with an `"id" INTEGER
 * PRIMARY KEY` column is a resource, its other columns are the properties, typed by their
 * declared type (`TEXT`, `REAL` or `INTEGER`, `BOOLEAN`, `JSON` for an object, `ARRAY`;
 * see `propertyType`). Other tables are not resources but stay reachable through
 * `query`. Relations are SQLite's business: a foreign key is declared in the DDL and
 * enforced by the engine, JSON Server only translates its errors. Throws `DatabaseError`,
 * each line prefixed by `file`, when a table or a column, of a resource or not, has a
 * name that is not an identifier (`NAME_PATTERN`), or a resource's column type cannot be
 * mapped.
 */
export function readSchema(db: DatabaseSync, file: string): Map<string, ResourceSchema> {
  const schema = new Map<string, ResourceSchema>();
  const errors: string[] = [];

  const tableInfo = db.prepare("SELECT * FROM pragma_table_info(?)");
  for (const table of tableNames(db)) {
    const columns = tableInfo.all(table) as {
      name: string;
      type: string;
      pk: number;
    }[];
    // Every plain table, a resource or not: a foreign key leads the store to any of them.
    if (!NAME_PATTERN.test(table)) {
      errors.push(`${file}: ${JSON.stringify(table)}: invalid table name, ${NAME_RULE}`);
      continue;
    }
    for (const column of columns) {
      if (NAME_PATTERN.test(column.name)) continue;
      const at = `${table}[${JSON.stringify(column.name)}]`;
      errors.push(`${file}: ${at}: invalid column name, ${NAME_RULE}`);
    }
    const id = columns.find((c) => c.name === "id");
    if (id === undefined || id.pk !== 1 || id.type.toUpperCase() !== "INTEGER") continue;

    const resourceSchema: ResourceSchema = new Map();
    for (const column of columns) {
      if (column.name === "id" || !NAME_PATTERN.test(column.name)) continue;
      const type = propertyType(column.type);
      if (type === undefined) {
        // What SQL written for another database names a date with.
        const instead = /DATE|TIME/i.test(column.type)
          ? "use TEXT: a date is an ISO string, like '2026-03-15T08:30:00Z'"
          : "use TEXT, REAL, INTEGER, BOOLEAN, JSON or ARRAY";
        errors.push(
          `${file}: ${table}.${column.name}: unsupported column type "${column.type}", ${instead}`,
        );
        continue;
      }
      resourceSchema.set(column.name, type);
    }
    schema.set(table, resourceSchema);
  }

  if (errors.length > 0) throw new DatabaseError(errors.join("\n"));
  return schema;
}

/**
 * A foreign key from `child.from` to `table.to`. `to` is the parent's primary key when the
 * key names no column, `null` when that is not one column.
 */
export type ForeignKey = {
  child: string;
  id: number;
  table: string;
  from: string;
  to: string | null;
};

/**
 * The single-column foreign keys of every table, in the order they are declared. SQLite
 * does not say which one failed: this is where the store looks it up.
 */
export function foreignKeys(db: DatabaseSync): ForeignKey[] {
  // SQLite numbers a table's keys from the last declared.
  const keys = db
    .prepare(
      `SELECT t.name AS child, fk.id, fk.seq, fk."table", fk."from",
              coalesce(fk."to", (SELECT CASE WHEN count(*) = 1 THEN max(name) END
                                 FROM pragma_table_info(fk."table") WHERE pk > 0)) AS "to"
       FROM sqlite_schema AS t, pragma_foreign_key_list(t.name) AS fk
       WHERE t.type = 'table' ORDER BY t.rowid, fk.id DESC`,
    )
    .all() as (ForeignKey & { seq: number })[];
  const composite = keys.filter((fk) => fk.seq > 0);
  return keys.filter((fk) => !composite.some((c) => c.child === fk.child && c.id === fk.id));
}

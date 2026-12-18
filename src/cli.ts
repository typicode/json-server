import { once } from "node:events";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { extname } from "node:path";
import { convertProcessSignalToExitCode, parseArgs, styleText } from "node:util";

import { createAdaptorServer, type ServerType } from "@hono/node-server";

// Not a static import: that would pull package.json into the tsc root and emit dist/src/.
// Both src/bin.ts and dist/bin.js sit one level below package.json.
const pkg: { version: string } = createRequire(import.meta.url)("../package.json");

import { createApp } from "./app.ts";
import { DatabaseError } from "./db.ts";
import { tableNames } from "./schema.ts";
import { SqliteSource } from "./sqlite_source.ts";
import { resourceTypes } from "./types.ts";

const defaultPort = 3000;
const defaultHost = process.env.HOST ?? "127.0.0.1";

const helpText = `Usage: json-server <file> [options]
       json-server types <file>
       json-server create <database> --from <seed.sql>

  <file> is a SQL file, as in seed.sql: its tables and its first rows, served from memory
  and made again at every start. Or a SQLite database, as in db.sqlite: served in place,
  what is written stays.

Commands:
  types <file>          Print the TypeScript types of its resources, for createApp<Resources>
  create <database> --from <seed.sql>
                        Make a database from a SQL file, to keep what is written

Options:
  -p, --port <port>     HTTP port (default: PORT or 3000; a busy 3000 falls back to a free port)
  -H, --host <address>  Listen address (default: HOST or 127.0.0.1)
  -q, --quiet           Print nothing but errors
  -h, --help            Show this help
  -v, --version         Show version
`;

/** Prints `message` as an error, in red on a terminal, and returns the exit code 1. */
function fail(message: string): number {
  const line = styleText("red", `json-server: ${message}`, { stream: process.stderr });
  process.stderr.write(`${line}\n`);
  return 1;
}

// Listen on `port`; when it is busy and `fallback` is allowed, on a free port the system
// picks. Resolves the port that worked; rejects with the listen error.
async function listen(
  server: ServerType,
  host: string,
  port: number,
  fallback: boolean,
  log?: (line: string) => void,
): Promise<number> {
  server.listen(port, host);
  try {
    await once(server, "listening");
  } catch (error) {
    if (!fallback || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    log?.(styleText("yellow", `json-server: port ${port} in use, taking a free one`));
    server.listen(0, host);
    await once(server, "listening");
  }
  const address = server.address();
  return typeof address === "object" && address !== null ? address.port : port;
}

export async function run(argv: string[] = process.argv.slice(2)): Promise<number> {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      allowNegative: true,
      options: {
        // No parseArgs default: an explicit port and the fallback are handled differently.
        port: { type: "string", short: "p" },
        host: { type: "string", short: "H" },
        quiet: { type: "boolean", short: "q" },
        from: { type: "string" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        // json-server v0 and v1 had it: say why it is gone rather than "unknown option".
        watch: { type: "boolean", short: "w" },
      },
    }));
  } catch (error) {
    return fail((error as Error).message);
  }

  if (values.help) {
    process.stdout.write(helpText);
    return 0;
  }

  if (values.watch) {
    return fail("--watch is gone: a database is served in place, restart to read a SQL file again");
  }

  if (values.version) {
    process.stdout.write(`${pkg.version}\n`);
    return 0;
  }

  const log = values.quiet ? undefined : (line: string) => process.stdout.write(`${line}\n`);

  const createUsage = "as in: json-server create db.sqlite --from seed.sql";
  if (positionals[0] === "create") {
    const dbFile = positionals[1];
    const sqlFile = values.from;
    if (
      dbFile === undefined ||
      sqlFile === undefined ||
      positionals.length > 2 ||
      extname(sqlFile).toLowerCase() !== ".sql" ||
      // Served, either would be read as SQL or refused, not opened as a database.
      [".sql", ".json"].includes(extname(dbFile).toLowerCase())
    ) {
      return fail(`create takes the database to make and --from a SQL file, ${createUsage}`);
    }
    // SQLite fills an empty file: refuse whatever is there, so nothing is ever replaced.
    if (existsSync(dbFile)) {
      return fail(`${dbFile}: already exists, remove it first or make another database`);
    }
    let source;
    try {
      // The SQL run in memory and checked as at start: a file is written only if it passes.
      source = new SqliteSource(sqlFile);
    } catch (error) {
      return fail(error instanceof DatabaseError ? error.message : "cannot read the SQL file");
    }
    try {
      source.db.prepare("VACUUM INTO ?").run(dbFile);
    } catch {
      return fail(`${dbFile}: cannot be written there (no such folder, or no permission)`);
    } finally {
      source.db.close();
    }
    log?.(`${dbFile} created from ${sqlFile}, serve it with: json-server ${dbFile}`);
    return 0;
  }
  if (values.from !== undefined) {
    return fail(`--from goes with create, ${createUsage}`);
  }

  if (positionals[0] === "types") {
    const file = positionals[1];
    if (file === undefined || positionals.length > 2) {
      return fail("types takes one <file>, as in: json-server types seed.sql > db.types.ts");
    }
    try {
      const source = new SqliteSource(file);
      process.stdout.write(resourceTypes(source, file));
      source.db.close();
    } catch (error) {
      return fail(error instanceof DatabaseError ? error.message : "cannot read the database");
    }
    return 0;
  }

  if (!positionals[0]) {
    return fail("missing <file>, as in: json-server seed.sql");
  }
  if (positionals.length > 1) {
    return fail(`takes one <file>, got ${positionals.length}: ${positionals.join(" ")}`);
  }
  const file = positionals[0];

  const requestedPort = values.port ?? process.env.PORT;
  let port = requestedPort === undefined ? defaultPort : Number(requestedPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return fail(`invalid port "${requestedPort}"`);
  }

  const host = values.host ?? defaultHost;

  let app;
  let store;
  try {
    ({ app, store } = createApp(file, { log }));
  } catch (error) {
    const message = error instanceof DatabaseError ? error.message : "cannot start";
    return fail(message);
  }

  // A busy default falls back to a free port. An explicit `--port` or `PORT` never
  // moves: the user asked for that one, so say it is taken and stop.
  const server = createAdaptorServer({ fetch: app.fetch, hostname: host });
  try {
    port = await listen(server, host, port, requestedPort === undefined, log);
  } catch (error) {
    store.db.close();
    return fail((error as Error).message);
  }

  // Exits like a process the signal killed: 130 for Ctrl+C, 143 for SIGTERM.
  const shutdown = (signal: NodeJS.Signals) => {
    server.close();
    store.db.close();
    process.exit(convertProcessSignalToExitCode(signal));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  // Only once the handlers are in: whoever waits for this line may send a signal at once.
  // In the same write, what is served and the tables that are not: one written without
  // the key is otherwise named by a 404 only.
  const resources = store.resources();
  const left = tableNames(store.db).filter((name) => !resources.includes(name));
  const notServed = `  not served: ${left.join(", ")} (no "id INTEGER PRIMARY KEY" column)`;
  log?.(
    [
      `json-server ${styleText("bold", `http://${host}:${port}`)}`,
      ...resources.map((name) => `  /${name}`),
      ...(left.length > 0 ? [notServed] : []),
    ].join("\n"),
  );

  return 0;
}

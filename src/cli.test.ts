import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo, type Server } from "node:net";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { run } from "./cli.ts";
import { tempDb, tempDir, tempSql } from "./helpers.test.ts";

const binPath = path.join(import.meta.dirname, "bin.ts");
const seed = `CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT);
  INSERT INTO posts VALUES (1, 'Hello');`;
// Tests that expect `run()` to fail pass `--host 127.0.0.1`: `run()` returns only an exit
// code, so a server it unexpectedly leaves listening (a `HOST` in the environment that
// dodges the occupied loopback port) cannot be closed and keeps the runner alive.

// Hold a port so the CLI finds it busy. Port 0 takes any free port; a fixed port that
// something else already holds resolves to null, which is just as busy for a test.
function occupy(port: number): Promise<Server | null> {
  return new Promise((resolve, reject) => {
    const blocker = createServer();
    blocker.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") resolve(null);
      else reject(error);
    });
    blocker.listen(port, "127.0.0.1", () => resolve(blocker));
  });
}

function spawnCli(args: string[], env = process.env): ChildProcess {
  return spawn(process.execPath, [binPath, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
}

// Resolve with everything the CLI printed up to and including its ready line.
function waitForListening(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("server did not start in time")), 5000);
    let stdout = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.includes("http://")) {
        clearTimeout(timer);
        resolve(stdout);
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`CLI exited early with code ${code}`));
    });
  });
}

async function fetchWithRetry(url: string, init?: RequestInit): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    try {
      return await fetch(url, init);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw lastError;
}

const refusedCases = [
  { name: "no file", args: [] },
  { name: "two files", args: ["db.sqlite", "other.sqlite"] },
  { name: "--watch", args: ["db.sqlite", "--watch"] },
  { name: "--from without create", args: ["db.sqlite", "--from", "seed.sql"] },
];
for (const { name, args } of refusedCases) {
  test(`${name} returns exit code 1 before reading any file`, async () => {
    assert.equal(await run([...args, "--port", "4000", "--host", "127.0.0.1"]), 1);
  });
}

test("a file that cannot be served returns exit code 1", async () => {
  const dir = tempDir();
  writeFileSync(path.join(dir, "db.json"), `{ "posts": [] }`);
  // What v0 and v1 took, and a database that does not exist.
  for (const name of ["db.json", "missing.sqlite"]) {
    assert.equal(await run([path.join(dir, name), "--port", "4001", "--host", "127.0.0.1"]), 1);
  }
});

test("explicit --port that is busy returns exit code 1", async () => {
  const file = tempDb(seed);
  await using blocker = (await occupy(0)) as Server;
  const { port } = blocker.address() as AddressInfo;
  const code = await run([file, "--port", String(port), "--host", "127.0.0.1", "--quiet"]);
  assert.equal(code, 1);
});

test("unresolvable --host returns exit code 1", async () => {
  const file = tempDb(seed);
  // `.invalid` never resolves (RFC 6761), so this fails before any bind on any OS.
  const code = await run([file, "--host", "json-server.invalid", "--port", "4005", "--quiet"]);
  assert.equal(code, 1);
});

test("CLI serves a SQL file from memory, and falls back to a free port when the default is busy", async () => {
  // A key SQLite accepts and that makes no resource: said with the address, not only by a 404.
  const file = tempSql(`${seed} CREATE TABLE notes (id INT PRIMARY KEY, body TEXT);`);
  await using _blocker = await occupy(3000);
  const env = { ...process.env };
  delete env.PORT;
  delete env.HOST;
  using child = spawnCli([file], env); // SIGTERM at the end of the scope

  const stdout = await waitForListening(child);
  assert.match(
    stdout,
    /^serving .*seed\.sql from memory:.*\njson-server: port 3000 in use, taking a free one\n/,
  );
  const port = Number(/http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)?.[1]);
  assert.ok(port > 0 && port !== 3000);
  assert.match(
    stdout,
    /http:\/\/127\.0\.0\.1:\d+\S*\n  \/posts\n  not served: notes \(no "id INTEGER PRIMARY KEY" column\)\n$/,
  );
  const response = await fetchWithRetry(`http://127.0.0.1:${port}/posts`);
  assert.deepEqual(await response.json(), [{ id: 1, title: "Hello" }]);
});

test("Ctrl+C stops the CLI with exit code 130", async () => {
  const file = tempDb(seed);
  using child = spawnCli([file, "--port", "4006", "--host", "127.0.0.1"]);
  await waitForListening(child);
  child.kill("SIGINT");
  const [code] = await once(child, "exit");
  assert.equal(code, 130);
});

test("types prints the TypeScript types of the resources and exits", async () => {
  const file = tempDb(seed);
  const child = spawnCli(["types", file]);
  let stdout = "";
  child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  const [code] = await once(child, "exit");

  assert.equal(code, 0);
  assert.match(
    stdout,
    /^\/\/ Generated by `json-server types .*db\.sqlite`.*\nexport type Resources = \{/,
  );

  // No file, or more than one.
  assert.equal(await run(["types"]), 1);
  assert.equal(await run(["types", file, file]), 1);
});

test("create makes a database from a SQL file and replaces nothing", async () => {
  const sql = tempSql(seed);
  const dir = tempDir();
  const file = path.join(dir, "db.sqlite");

  assert.equal(await run(["create", file, "--from", sql, "--quiet"]), 0);
  {
    using db = new DatabaseSync(file);
    assert.equal(db.prepare("SELECT title FROM posts WHERE id = 1").get()?.title, "Hello");
  }

  const other = path.join(dir, "other.sqlite");
  const named = path.join(dir, "other.sql");
  const empty = path.join(dir, "empty.sqlite");
  writeFileSync(empty, "");
  const refused: [string, string[]][] = [
    ["no database", ["--from", sql]],
    ["no --from", [other]],
    ["two databases", [other, other, "--from", sql]],
    ["--from a database", [other, "--from", file]],
    ["a database named as a SQL file", [named, "--from", sql]],
    ["a database that exists", [file, "--from", sql]],
    ["an empty file that exists", [empty, "--from", sql]],
    ["SQL that fails", [other, "--from", tempSql(`${seed} INSERT INTO nope VALUES (1);`)]],
    ["no resource", [other, "--from", tempSql("CREATE TABLE tags (id INT PRIMARY KEY);")]],
    ["a folder that does not exist", [path.join(dir, "nope", "db.sqlite"), "--from", sql]],
  ];
  for (const [name, args] of refused) {
    assert.equal(await run(["create", ...args]), 1, name);
  }
  assert.deepEqual([existsSync(other), existsSync(named)], [false, false]);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo, type Server } from "node:net";
import { writeFileSync } from "node:fs";
import path from "node:path";

import { run } from "./cli.ts";
import { tempDb, tempDir } from "./helpers.test.ts";
import { sqlFileOf } from "./sqlite_source.ts";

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
];
for (const { name, args } of refusedCases) {
  test(`${name} returns exit code 1 before reading any file`, async () => {
    assert.equal(await run([...args, "--port", "4000", "--host", "127.0.0.1"]), 1);
  });
}

test("a file that cannot be served returns exit code 1", async () => {
  const dir = tempDir();
  writeFileSync(path.join(dir, "db.json"), `{ "posts": [] }`);
  // What v0 and v1 took, and a database that neither exists nor has SQL to come from.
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

test("CLI creates the database from its SQL, and falls back to a free port when the default is busy", async () => {
  const file = path.join(tempDir(), "db.sqlite");
  writeFileSync(
    sqlFileOf(file),
    `CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT);
     INSERT INTO posts (title) VALUES ('Hello');`,
  );
  await using _blocker = await occupy(3000);
  const env = { ...process.env };
  delete env.PORT;
  delete env.HOST;
  using child = spawnCli([file], env); // SIGTERM at the end of the scope

  const stdout = await waitForListening(child);
  assert.match(
    stdout,
    /^created .*db\.sqlite from .*db\.sql\njson-server: port 3000 in use, taking a free one\n/,
  );
  const port = Number(/http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout)?.[1]);
  assert.ok(port > 0 && port !== 3000);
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
  assert.match(stdout, /^\/\/ Generated by `json-server types .*db\.sqlite`/);
  assert.match(
    stdout,
    /export type Resources = \{\n  posts: \{\n    id: number;\n    title: string \| null;/,
  );

  // No file, or more than one.
  assert.equal(await run(["types"]), 1);
  assert.equal(await run(["types", file, file]), 1);
});

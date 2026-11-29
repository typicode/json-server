import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { createApp } from "./app.ts";
import { tempDb } from "./helpers.test.ts";
import type { ValidationError } from "./json_types.ts";

/** Serves a temporary database made by running `sql`. `lines` collects the log. */
function serve(sql: string) {
  const file = tempDb(sql);
  const lines: string[] = [];
  const { app, store } = createApp(file, { log: (line) => lines.push(line) });
  return { app, store, file, lines };
}

const jsonRequest = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

const one = `
  CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT);
  INSERT INTO posts VALUES (1, 'Hello');
`;
const typed = `
  CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, draft BOOLEAN, tags ARRAY);
  INSERT INTO posts VALUES (1, 'Hello', true, '["a"]');
`;
const seed = `
  CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, draft BOOLEAN);
  CREATE TABLE comments (id INTEGER PRIMARY KEY, body TEXT);
  INSERT INTO posts VALUES (1, 'Hello', false), (2, 'World', true);
  INSERT INTO comments VALUES (1, 'Nice');
`;

test("GET /:resource returns rows typed by their columns", async () => {
  const { app } = serve(`
    CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, draft BOOLEAN, tags ARRAY, meta JSON);
    INSERT INTO posts VALUES (1, 'Hello', true, '["a"]', '{"rank":1}');
  `);
  const response = await app.request("/posts");

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), [
    { id: 1, title: "Hello", draft: true, tags: ["a"], meta: { rank: 1 } },
  ]);
});

test("GET / lists each resource as a link", async () => {
  const { app } = serve(`${one} CREATE TABLE comments (id INTEGER PRIMARY KEY, body TEXT);`);
  const response = await app.request("/");

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
  const html = await response.text();
  assert.match(html, /href="posts"/);
  assert.match(html, /href="comments"/);
  assert.match(html, /<h1><svg /);
});

test("GET /favicon.ico serves the icon as SVG", async () => {
  const { app } = serve(one);
  const response = await app.request("/favicon.ico");

  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/svg+xml");
  assert.match(await response.text(), /^<svg /);
});

test("GET /:resource and /:resource/:id return 404 for what does not exist", async () => {
  const { app } = serve(one);
  const response = await app.request("/comments");

  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), {
    errors: [{ message: 'unknown resource "comments", use posts' }],
  });
  assert.equal((await app.request("/posts/2")).status, 404);
});

const notFoundCases = [
  { path: "/posts/1/2/3", message: "not found, use /<resource> or /<resource>/<id>" },
  { path: "/posts/1/comments", message: "no nested routes, use /comments?where.postId.eq=1" },
];
for (const { path, message } of notFoundCases) {
  test(`a path that matches no route is a 404 that says what to request: ${path}`, async () => {
    const { app } = serve(one);
    const response = await app.request(path);

    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { errors: [{ message }] });
  });
}

test("an unexpected error is a JSON 500 and goes to the log", async () => {
  const { app, store, lines } = serve(one);
  store.db.close(); // every query now throws

  const response = await app.request("/posts");

  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { errors: [{ message: "internal server error" }] });
  assert.match(lines[0] ?? "", /^error: /);
  assert.match(lines[1] ?? "", /^GET \/posts 500 \d+ms$/);
});

test("GET /:resource passes the query string to the store", async () => {
  const { app } = serve(`
    CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT, views INTEGER, draft BOOLEAN);
    INSERT INTO posts VALUES (1, 'Hello', 10, false), (2, 'World', 20, true), (3, 'Hello', 30, false);
  `);
  const response = await app.request("/posts?where.title.eq=Hello&where.draft.eq=false");

  assert.equal(response.status, 200);
  assert.deepEqual(
    ((await response.json()) as { id: number }[]).map((row) => row.id),
    [1, 3],
  );
});

test("POST /:resource creates a row with a generated id", async () => {
  const { app } = serve(typed);
  const body = { title: "World", draft: false, tags: ["b"] };
  const response = await app.request("/posts", jsonRequest("POST", body));

  assert.equal(response.status, 201);
  assert.equal(response.headers.get("location"), "posts/2");
  assert.equal(response.headers.get("access-control-expose-headers"), "Location,X-Total-Count");
  assert.deepEqual(await response.json(), { id: 2, ...body });
  assert.deepEqual(await (await app.request("/posts/2")).json(), { id: 2, ...body });
});

test("POST /:resource rejects a missing Content-Type with 415", async () => {
  const { app } = serve(typed);
  const response = await app.request("/posts", { method: "POST", body: "{}" });

  assert.equal(response.status, 415);
  assert.deepEqual(await response.json(), {
    errors: [{ message: "content-type must be application/json" }],
  });
});

test("POST /:resource rejects malformed JSON with 400", async () => {
  const { app } = serve(typed);
  const response = await app.request("/posts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    errors: [
      {
        message:
          "body is not valid JSON: Expected property name or '}' in JSON at position 1 (line 1 column 2)",
      },
    ],
  });
});

test("POST /:resource answers an invalid body with the store's 400", async () => {
  const { app } = serve(typed);
  const response = await app.request(
    "/posts",
    jsonRequest("POST", { title: "World", draft: "false", tags: ["b"] }),
  );

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    errors: [{ field: "draft", message: "must be a boolean" }],
  });
});

test("PUT /:resource/:id replaces a row", async () => {
  const { app } = serve(typed);
  const body = { id: 1, title: "World", draft: false, tags: ["b"] };
  const response = await app.request("/posts/1", jsonRequest("PUT", body));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), body);
  assert.deepEqual(await (await app.request("/posts/1")).json(), body);
});

test("PUT /:resource/:id answers a mismatched id with the store's 409", async () => {
  const { app } = serve(typed);
  const response = await app.request(
    "/posts/1",
    jsonRequest("PUT", { id: 2, title: "World", draft: false, tags: ["b"] }),
  );

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    errors: [{ field: "id", message: "does not match the id in the path" }],
  });
});

test("PATCH /:resource/:id updates only the sent fields", async () => {
  const { app } = serve(typed);
  const response = await app.request("/posts/1", jsonRequest("PATCH", { title: "World" }));

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: 1, title: "World", draft: true, tags: ["a"] });
});

test("DELETE /:resource/:id removes a row and answers 204", async () => {
  const { app } = serve(typed);
  const response = await app.request("/posts/1", { method: "DELETE" });

  assert.equal(response.status, 204);
  assert.equal(await response.text(), "");
  assert.equal((await app.request("/posts/1")).status, 404);
  assert.equal((await app.request("/posts/1", { method: "DELETE" })).status, 404);
});

test("POST /:resource rejects a body larger than 1 MiB with 413", async () => {
  const { app } = serve(one);
  const response = await app.request("/posts", {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": String(1024 * 1024 + 1) },
    body: "{}",
  });

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), {
    errors: [{ message: "body must not exceed 1 MiB" }],
  });
});

const methodCases = [
  {
    method: "POST",
    path: "/posts/1",
    message:
      "method not allowed, use GET, HEAD, PUT, PATCH or DELETE; POST takes no id, as in /posts",
    allow: "GET, HEAD, PUT, PATCH, DELETE",
  },
  {
    method: "PATCH",
    path: "/posts",
    message: "method not allowed, use GET, HEAD or POST; PATCH takes an id, as in /posts/<id>",
    allow: "GET, HEAD, POST",
  },
  {
    method: "PUT",
    path: "/",
    message: "method not allowed, use GET or HEAD",
    allow: "GET, HEAD",
  },
  {
    // No route takes SQL: a query is a route of the host app over `store.query`.
    method: "QUERY",
    path: "/",
    message: "method not allowed, use GET or HEAD",
    allow: "GET, HEAD",
  },
];
for (const { method, path, message, allow } of methodCases) {
  test(`${method} ${path} returns 405 with the allowed methods`, async () => {
    const { app } = serve(one);
    const response = await app.request(path, jsonRequest(method, {}));

    assert.equal(response.status, 405);
    assert.deepEqual(await response.json(), { errors: [{ message }] });
    assert.equal(response.headers.get("allow"), allow);
  });
}

test(
  "a write SQLite cannot make returns 500 and logs why",
  { skip: process.getuid?.() === 0 },
  async () => {
    const { app, file, lines } = serve(seed);
    const dir = path.dirname(file);
    chmodSync(dir, 0o500); // no journal can be created next to the database
    try {
      assert.equal((await app.request("/posts/1", { method: "DELETE" })).status, 500);
    } finally {
      chmodSync(dir, 0o700);
    }
    assert.match(lines[0] ?? "", /^error: /);
    assert.match(lines[1] ?? "", /^DELETE \/posts\/1 500 \d+ms$/);
  },
);

/** A migration, run by another connection, after which `posts` no longer maps to a resource. */
function breakSchema(file: string): void {
  using migration = new DatabaseSync(file);
  migration.exec("ALTER TABLE posts ADD COLUMN data BLOB");
}

test("after a migration the tables no longer map, every request gets a 503, logged each time", async () => {
  const { app, file, lines } = serve(seed);
  const events = () => lines.filter((line) => !/^[A-Z]+ \/\S* \d{3} \d+ms$/.test(line));
  await app.request("/posts");
  assert.deepEqual(events(), []);

  breakSchema(file);
  for (const [target, init] of [
    ["/posts/1", undefined],
    ["/posts", undefined],
    ["/posts/1", { method: "DELETE" }],
  ] as [string, RequestInit | undefined][]) {
    const response = await app.request(target, init);
    assert.equal(response.status, 503);
    const body = (await response.json()) as { errors: ValidationError[] };
    assert.match(body.errors[0]?.message ?? "", /is not usable, fix it and retry: .*BLOB/);
  }
  assert.equal(events().length, 3);
  assert.match(events()[0] ?? "", new RegExp(`^${file} is not usable: .*BLOB`));
});

test("log prints one line per request with method, path, status, and duration", async () => {
  const { app, lines } = serve(seed);

  await app.request("/posts?limit=1");
  await app.request("/users/1", { method: "DELETE" });
  await app.request("/posts", { method: "PUT" });
  await app.request("/posts", jsonRequest("POST", { title: "New", draft: true }));

  assert.equal(lines.length, 4);
  assert.match(lines[0] ?? "", /^GET \/posts\?limit=1 200 \d+ms$/);
  assert.match(lines[1] ?? "", /^DELETE \/users\/1 404 \d+ms$/);
  assert.match(lines[2] ?? "", /^PUT \/posts 405 \d+ms$/);
  assert.match(lines[3] ?? "", /^POST \/posts 201 \d+ms$/);
});

test("createApp exposes a store that shares the app's data", async () => {
  const { app, store } = serve(one);
  assert.deepEqual(store.list("posts"), [{ id: 1, title: "Hello" }]);

  const created = store.create("posts", { title: "From the store" });
  const response = await app.request(`/posts/${created.id}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), created);
});

test("a row has one URL: its id written any other way is a 404", async () => {
  const { app } = serve(one);
  assert.equal((await app.request("/posts/1")).status, 200);
  for (const id of ["01", "1.0", "1e0", "0x1", "+1", "%201"]) {
    const response = await app.request(`/posts/${id}`);
    assert.equal(response.status, 404, id);
    assert.deepEqual(await response.json(), {
      errors: [{ message: "id must be a positive integer" }],
    });
  }
});

test("a request rejected before it reaches the store does not see an unusable database", async () => {
  const { app, file, lines } = serve(one);
  breakSchema(file);
  const unusable = () => lines.filter((line) => line.includes("is not usable")).length;

  // The request's own fault comes first, and the database is not even looked at.
  assert.equal((await app.request("/posts", { method: "POST", body: "x" })).status, 415);
  assert.equal((await app.request("/posts/abc", { method: "DELETE" })).status, 404);
  assert.equal((await app.request("/posts", { method: "PUT" })).status, 405);
  assert.equal(unusable(), 0);

  // Every operation that reaches the store notices the migration and says so.
  assert.equal((await app.request("/posts", jsonRequest("POST", { title: "x" }))).status, 503);
  assert.equal((await app.request("/posts")).status, 503);
  assert.equal(unusable(), 2);
});

test("GET /:resource says in X-Total-Count how many rows the filters keep, whatever the page", async () => {
  const { app } = serve(`
    CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT);
    INSERT INTO posts (title) VALUES ('Hello'), ('World'), ('Hello');
  `);
  const cases: [url: string, rows: number, total: string][] = [
    ["/posts", 3, "3"],
    ["/posts?limit=1", 1, "3"],
    ["/posts?limit=1&offset=2", 1, "3"],
    ["/posts?where.title.eq=Hello&limit=1", 1, "2"],
    ["/posts?where.title.eq=Nope&limit=1", 0, "0"],
  ];
  for (const [url, rows, total] of cases) {
    const response = await app.request(url);
    assert.equal(((await response.json()) as unknown[]).length, rows, url);
    assert.equal(response.headers.get("x-total-count"), total, url);
  }
});

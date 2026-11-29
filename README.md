<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-wordmark-dark.svg">
    <img src="assets/logo-wordmark-light.svg" alt="JSON Server" width="372" height="76">
  </picture>
</p>

Get a full REST API with **zero coding** in **less than 30 seconds** (seriously).

> [!NOTE]
> New in v2:
>
> - Runs on Node's SQLite: faster, with real constraints.
> - Mounts in a Hono app: the way to production, behind your own routes and auth.
> - Clearer errors, for people and agents.

- **Start with a SQL file.** Your tables and your first rows, written by hand or by your agent.
- **Add rules in the same SQL** when you need them: relations, `NOT NULL`, `UNIQUE`, defaults, triggers.
- **It is SQLite from the first run**, in memory. Make it a database file when the data must stay: the same SQL, the same API.
- **Mount it in a Hono app** for production: your routes and your auth in front, the same data behind.

The `json-server` command is a development server: it has no auth, and whoever reaches it can read and write everything. Production is the last step, [in your own app](#use-it-in-a-hono-app).

> [!CAUTION]
> v2 has breaking changes: it no longer reads a `db.json`. v0 is still available: [v0.17.4](https://github.com/typicode/json-server/tree/v0.17.4).

## Getting started

Requires Node.js 26.10 or later.

Create a `db.sql` file:

```sql
CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  title TEXT,
  draft BOOLEAN,
  tags ARRAY
);

INSERT INTO posts (title, draft, tags) VALUES ('Hello', false, '["intro"]');
```

Start JSON Server:

```bash
npx json-server db.sql
```

Go to `http://localhost:3000/posts/1`:

```json
{ "id": 1, "title": "Hello", "draft": false, "tags": ["intro"] }
```

Write to it:

```bash
curl -X POST http://localhost:3000/posts -H "Content-Type: application/json" -d '{"title":"Second"}'
```

The new post is there until the server stops: `db.sql` is served from memory, and every start begins from it again. Change `db.sql`, restart, and the API follows. [Keep the data](#keep-the-data) when you need to.

## Routes

```
GET    /posts
GET    /posts/1
POST   /posts
PUT    /posts/1
PATCH  /posts/1
DELETE /posts/1
```

Bodies are validated against the columns' types. Errors list every problem at once:

```json
{
  "errors": [
    { "field": "title", "message": "must be a string" },
    { "field": "titel", "message": "unknown property, use title, draft or tags" }
  ]
}
```

## Filter, sort, page

```
GET /posts?where.title.eq=Hello&where.draft.eq=false
GET /posts?where.views.gte=10&where.title.not.like=Hel*
GET /posts?where.tags.has=news
GET /posts?orderBy.title=asc&limit=20&offset=40
```

| Operator                     | Works on                |
| ---------------------------- | ----------------------- |
| `eq`, `in`                   | string, number, boolean |
| `lt`, `lte`, `gt`, `gte`     | string, number          |
| `like` (`*` is the wildcard) | string                  |
| `has`                        | array                   |
| `is` (`null`)                | anything                |

Add `not.` before an operator to negate it. Store dates as ISO strings (`2026-03-15T08:30:00Z`) and the string operators just work.

A list answers with an `X-Total-Count` header: how many rows the filters keep, whatever the page.

For anything query parameters can't express, write the SQL in [a route of your own](#custom-queries).

## Schema

Every table with an `id INTEGER PRIMARY KEY` is a resource, and its columns are the properties:

| Column type       | JSON value |
| ----------------- | ---------- |
| `TEXT`            | string     |
| `INTEGER`, `REAL` | number     |
| `BOOLEAN`         | boolean    |
| `JSON`            | object     |
| `ARRAY`           | array      |

It's plain SQLite, and it's yours. Say in it what the API must refuse:

```sql
CREATE TABLE comments (
  id INTEGER PRIMARY KEY,
  postId INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  body TEXT NOT NULL
);
```

That's it. The API now refuses a comment without a post (`409`, `{ "field": "postId", "message": "no row with id 99 in \"posts\"" }`), and deleting a post deletes its comments. Anything SQLite supports works the same way: `UNIQUE`, `CHECK`, `DEFAULT`, `COLLATE NOCASE`, triggers, indexes, views, full-text search.

SQL that fails names the line of its statement (`db.sql:12: NOT NULL constraint failed: posts.title`).

### Keep the data

When the data must stay, make a database of the SQL, with SQLite's own tool, and serve that:

```bash
sqlite3 db.sqlite < db.sql
```

```bash
npx json-server db.sqlite
```

The database is served in place: a write is in the file when the request returns. From then on it is the truth, and `db.sql` is no longer read. Change it with any SQLite tool (`ALTER TABLE …`): JSON Server sees the new schema at the next request, without a restart.

JSON Server never creates or replaces a database: a file that does not exist is refused. Serve `db.sql` once before you make a database of it: a statement that fails is reported there with its line, where `sqlite3` goes on to the next one. With many rows, put the `INSERT`s between `BEGIN;` and `COMMIT;`: SQLite then writes them to the file in one go, which is far faster.

### What JSON Server checks, and what it leaves to SQLite

JSON Server checks:

- **A body**: a JSON object, with known properties of the column's type.
- **A filter**: a known property, an operator its type allows, a value of that type.
- **What it serves, at start**, a SQL file or a database: at least one table with an `id INTEGER PRIMARY KEY`, and every `BOOLEAN`, `ARRAY` and `JSON` value being one (`true`, `'["a"]'`, `'{"a":1}'`). In a SQL file, no transaction left open.
- **Names and types**: tables and columns are plain identifiers (`postId`, `post_id`), and a column has one of the types above: a `BLOB` is refused.

SQLite decides everything else, and JSON Server turns its refusals into `400` and `409`: `NOT NULL`, `UNIQUE`, `CHECK`, foreign keys, triggers, defaults. What another tool writes into a database after the start is not checked.

## Options

```
json-server <db.sql | db.sqlite> [--port 3000] [--host 127.0.0.1] [--quiet]
json-server types <db.sql | db.sqlite>
```

## Use it in a Hono app

> [!TIP]
> `createApp` returns the REST API to mount, and the `store` behind it for your own routes.

This is how JSON Server goes to production. The public API is the routes you write over `store`; the REST API becomes an admin API, behind a middleware of yours, or is not mounted at all.

```ts
import { Hono } from "hono";
import { basicAuth } from "hono/basic-auth";
import { html } from "hono/html";
import { createApp } from "json-server";

const { app, store } = createApp("db.sqlite");

const server = new Hono();

server.get("/", (c) => {
  const posts = store.list("posts", { orderBy: { id: "desc" }, limit: 10 });
  return c.html(
    html`<ul>
      ${posts.map((p) => html`<li>${p.title}</li>`)}
    </ul>`,
  );
});

// Your routes and middleware first, JSON Server last: it answers every path under its prefix.
server.use("/api/*", basicAuth({ username: "admin", password: process.env.ADMIN_PASSWORD! }));
server.mount("/api", app.fetch);
```

A route under that prefix declared after `mount`, or added to `app` itself, is never reached: `/:resource` already answers it. Mount at `/` to serve your routes next to its own, `/top-posts` next to `/posts`.

`createApp` takes what the command takes. `db.sqlite` is the database [made above](#keep-the-data), never created here; `db.sql` is served from memory: a new database for each of your tests, and no file to clean up.

`store` has one method per route, `list`, `get`, `create`, `replace`, `patch`, `remove`, and `count` for the total of a list. It validates and saves like the API does, and throws a `StoreError` with the same `status` and `errors`. Answer it once, for all your routes:

```ts
import { StoreError } from "json-server";

server.onError((error, c) => {
  if (error instanceof StoreError) return c.json({ errors: error.errors }, error.status);
  console.error(error);
  return c.text("Internal Server Error", 500);
});
```

`list` takes the query parameters as an object, and `count` the same ones, for the total: `{ where: { views: { gte: 10 }, title: { not: { like: "Hel*" } } } }` is `?where.views.gte=10&where.title.not.like=Hel*`.

`json-server types` writes the TypeScript types of your resources, and `createApp` takes them: `store` then knows their names and their rows.

```bash
json-server types db.sqlite > db.types.ts
```

```ts
import type { Resources } from "./db.types.ts";

const { app, store } = createApp<Resources>("db.sqlite");

const posts = store.list("posts"); // { id: number; title: string | null; draft: boolean | null; ... }[]
store.get("postz", 1); // does not compile: no such resource
```

Run it again after a schema change. What an array or an object holds is `unknown`: SQLite does not say.

### Custom queries

The routes above are the whole API. For anything else (`OR`, joins, nested values, full-text search), add a route to your app and run your SQL with `store.query`:

```ts
server.get("/top-posts", (c) => {
  const { rows } = store.query(
    `SELECT p.id, p.title, p.draft, count(c.id) AS comments
     FROM posts p LEFT JOIN comments c ON c.postId = p.id
     WHERE p.draft = :draft AND json_extract(p.author, '$.city') = :city
     GROUP BY p.id ORDER BY comments DESC LIMIT 5`,
    {
      draft: store.parse("posts", "draft", c.req.query("draft") ?? "false"),
      city: c.req.query("city") ?? "Paris",
    },
  );
  return c.json(rows);
});
```

`store.query` runs one read-only statement and returns `{ columns, rows }`, a column read from a table typed as the REST API returns it (`false`, not `0`). Pass what the request sent as parameters (`:name` with an object, `?` with an array), never inside the SQL. A mistake in your SQL throws SQLite's error, not a `StoreError`: your app answers a `500` and logs it, the client is not told it sent a bad request.

A value from a URL is a string, and `store.query` doesn't know what a parameter should be. `store.parse(resource, property, text)` reads the text as a filter does, by the property's type: `"true"` is `true` for a boolean, `"10"` is `10` for a number, and anything else is a `400` on the property (`must be true or false`), as is a text left out. It follows the schema: the day `draft` becomes a string, the same line returns `"true"`.

For a parameter that is no property (a count, a nested value), convert and check it in your route. SQLite reports neither a string where a number belongs nor a parameter left out (it is `NULL`): the rows are just wrong.

Nested JSON needs no SQL. Read twice and assemble, as an ORM does:

```ts
server.get("/posts/:id/thread", (c) => {
  const id = Number(c.req.param("id"));
  const post = store.get("posts", id); // a 404 when there is none
  const comments = store.list("comments", { where: { postId: { eq: id } } });
  return c.json({ ...post, comments });
});
```

Full-text search, with an [FTS5](https://sqlite.org/fts5.html) table in your schema (here `posts_fts`, fed by triggers), reads operators in the text it is given (`OR`, `+`, `*`, quotes): `c++` is a syntax error. Quote what a user typed, then pass it like any other value:

```ts
const phrase = (text: string) => `"${text.replaceAll('"', '""')}"`;

server.get("/search", (c) => {
  const { rows } = store.query(
    `SELECT p.id, p.title FROM posts_fts JOIN posts p ON p.id = posts_fts.rowid
     WHERE posts_fts MATCH :q ORDER BY rank LIMIT 20`,
    { q: phrase(c.req.query("q") ?? "") },
  );
  return c.json(rows);
});
```

### Add login

JSON Server has no users or auth. Your Hono app does, with any Hono middleware. Here, GitHub login with [`@hono/oauth-providers`](https://github.com/honojs/middleware/tree/main/packages/oauth-providers) and a signed cookie:

```sql
-- db.sql
CREATE TABLE "users" (
  "id" INTEGER PRIMARY KEY,
  "githubId" INTEGER NOT NULL UNIQUE,
  "name" TEXT
);

CREATE TABLE "posts" (
  "id" INTEGER PRIMARY KEY,
  "title" TEXT,
  "draft" BOOLEAN,
  "tags" ARRAY,
  "userId" INTEGER NOT NULL REFERENCES "users"("id")
);
```

```ts
import { Hono } from "hono";
import { getSignedCookie, setSignedCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { githubAuth } from "@hono/oauth-providers/github";
import { createApp } from "json-server";

const { store } = createApp("db.sqlite");
const secret = process.env.SESSION_SECRET!;

const server = new Hono();

// GitHub sends the user back here: find or create them, then open a session.
// Reads GITHUB_ID and GITHUB_SECRET from the environment.
server.use("/login", githubAuth({ scope: ["read:user"], oauthApp: true }));
server.get("/login", async (c) => {
  const github = c.get("user-github")!;
  const [user] = store.list("users", { where: { githubId: { eq: github.id } } });
  const { id } = user ?? store.create("users", { githubId: github.id, name: github.login });
  await setSignedCookie(c, "userId", String(id), secret, { httpOnly: true, sameSite: "Lax" });
  return c.redirect("/");
});

const auth = createMiddleware<{ Variables: { userId: number } }>(async (c, next) => {
  const userId = await getSignedCookie(c, secret, "userId");
  if (!userId) return c.redirect("/login");
  c.set("userId", Number(userId));
  await next();
});

// Each user sees and creates their own posts. The owner comes from the session, never the body.
server.get("/posts", auth, (c) => {
  return c.json(store.list("posts", { where: { userId: { eq: c.var.userId } } }));
});
server.post("/posts", auth, async (c) => {
  const post = store.create("posts", { ...(await c.req.json()), userId: c.var.userId });
  return c.json(post, 201);
});
```

The mounted REST API knows nothing about users. Don't expose it to them: mount it behind an admin-only middleware, or not at all.

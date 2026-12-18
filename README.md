<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-wordmark-dark.svg">
    <img src="assets/logo-wordmark-light.svg" alt="JSON Server" width="372" height="76">
  </picture>
</p>

Get a full REST API from **one SQL file** in **less than 30 seconds**

For development, prototypes and tests. The same SQL file works later for your real app.

- **Start with a SQL file** your tables and your first rows
- **Add rules** relations, `NOT NULL`, `UNIQUE`, defaults, triggers
- **Built-in SQLite** use it in memory or turn it into a `db.sqlite` file when you need to keep the data
- **Mount it in a [Hono](https://hono.dev) app** when you need more (your own routes, auth, ...)
- **Made for agents** every error says what to write instead

Coming from v0? v2 no longer reads a `db.json`. See [From v0.17 to v2](#from-v017-to-v2) or point your agent to this README. You can still use [v0.17.4](https://github.com/typicode/json-server/tree/v0.17.4).

## Sponsors

<br>
<br>

<p align="center">
  <a href="https://serpapi.com/?utm_source=typicode" target="_blank">
    <img src="https://github.com/user-attachments/assets/52b3039d-1e4c-4c68-951c-93f0f1e73611" height="70px">
  </a>
</p>

<p align="center">
  <a href="https://betterstack.com/" target="_blank">
    <img src="https://github.com/typicode/json-server/assets/5502029/44679f8f-9671-470d-b77e-26d90b90cbdc" height="35px">
  </a>
</p>

<br>
<br>

[Become a sponsor and have your company logo here](https://github.com/sponsors/typicode) 👉 [GitHub Sponsors](https://github.com/sponsors/typicode)

## Getting started

> [!NOTE]
> v2 is a release candidate, so expect small breaking changes. Use `json-server@next`.

Requires Node.js 26.10 or later.

Ask your agent for a `seed.sql` or write one:

```sql
CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  title TEXT,
  draft BOOLEAN
);

INSERT INTO posts (title, draft) VALUES
  ('Hello', FALSE),
  ('World', TRUE);
```

Start JSON Server:

```bash
npx json-server@next seed.sql
```

Now if you go to `http://localhost:3000/posts/1`, you'll get:

```json
{ "id": 1, "title": "Hello", "draft": false }
```

You can also write to it:

```bash
curl -X POST http://localhost:3000/posts -H "Content-Type: application/json" -d '{"title":"Second"}'
```

```json
{ "id": 3, "title": "Second", "draft": null }
```

`seed.sql` is served from memory. Restart your server to reset the data. When you need to, you can [keep the data](#keep-the-data).

## Why the switch to SQLite?

In 2013, JSON Server started with a JSON file because SQLite was a separate binary to install and JSON was simpler to write.

Now Node embeds SQLite and agents are very good at writing SQL.

SQL also gives you types, validation and constraints out of the box. Your `seed.sql` is plain SQLite, so the same file can be used for the database of your real app. You can even use JSON Server as a lib.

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
    { "field": "titel", "message": "unknown property, use title or draft" },
    { "field": "title", "message": "must be a string" }
  ]
}
```

## Filter, sort, page

Add `where.<property>.<operator>`:

```
GET /posts?where.title.eq=Hello&where.draft.eq=false
GET /posts?where.views.gte=10          # lt, lte, gt, gte
GET /posts?where.id.in=1,2
GET /posts?where.title.like=Hel*       # * is the wildcard
GET /posts?where.tags.has=news         # an ARRAY column
GET /posts?where.title.is=null
GET /posts?where.title.not.like=Hel*   # not. negates any operator
```

Add `orderBy`, `limit` and `offset`:

```
GET /posts?orderBy.title=asc&limit=20&offset=40
```

The `X-Total-Count` header says how many rows the filters keep, whatever the page.

Store dates as ISO strings (`2026-03-15T08:30:00Z`).

Need an `OR`, a join, a search? Write the SQL in [a route of your own](#use-it-in-a-hono-app).

## Schema

A resource must have an `id INTEGER PRIMARY KEY`. The following types are supported:

```sql
CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  title TEXT,     -- string
  views INTEGER,  -- number (REAL too)
  draft BOOLEAN,  -- boolean
  meta JSON,      -- object
  tags ARRAY      -- array
);
```

Relationships and constraints can be defined using SQL. For example, a comment that belongs to a post is written this way:

```sql
CREATE TABLE comments (
  id INTEGER PRIMARY KEY,
  postId INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  body TEXT
);
```

Now deleting a post deletes its comments and a comment without a post is a `409 Conflict`:

```json
{ "errors": [{ "field": "postId", "message": "no row with id 99 in \"posts\"" }] }
```

Anything SQLite supports works the same way: `UNIQUE`, `CHECK`, `DEFAULT`, triggers, indexes, views.

JSON Server reports mistakes in your SQL with the line number (`seed.sql:12: …`) and how to fix them.

### Keep the data

Create a database from `seed.sql` and pass it to JSON Server:

```bash
npx json-server@next create db.sqlite --from seed.sql
npx json-server@next db.sqlite
```

The database holds the schema and the data, so `seed.sql` is no longer read. `create` never replaces a file (remove `db.sqlite` first to make it again).

You can change the database with any SQLite tool (`ALTER TABLE …`) and JSON Server follows at the next request, without a restart.

## Options

```
json-server <seed.sql | db.sqlite> [--port 3000] [--host 127.0.0.1] [--quiet]
json-server types <seed.sql | db.sqlite>           # print the TypeScript types of your resources
json-server create <db.sqlite> --from <seed.sql>   # make a database from your SQL file
```

Use `types` when you write TypeScript [in a Hono app](#use-it-in-a-hono-app) so `store` knows your resources and their rows. Run it again after a schema change.

JSON Server has no auth, so whoever reaches it can read and write everything. Nothing stops you from running it in production, [in your own app](#use-it-in-a-hono-app), but auth, migrations and backups are yours.

## Use it in a Hono app

> [!TIP]
> `createApp` returns the REST API to mount and the `store` behind it for your own routes.

Need a join, a search, a login? Write your own routes next to the API:

```ts
import { Hono } from "hono";
import { basicAuth } from "hono/basic-auth";
import { HTTPException } from "hono/http-exception";
import { mount } from "hono/mount";
import { createApp, StoreError } from "json-server";

// JSON Server app and store
const { app, store } = createApp("seed.sql");

const server = new Hono();

// The store's methods validate and save like the API does.
server.get("/posts/:id/thread", (c) => {
  const id = Number(c.req.param("id"));
  const post = store.get("posts", id); // a 404 when there is none
  const comments = store.list("comments", { where: { postId: { eq: id } } });
  return c.json({ ...post, comments });
});

// Run your own SQL for anything else.
server.get("/top-posts", (c) => {
  const { rows } = store.query(
    `SELECT p.id, p.title, count(c.id) AS comments
     FROM posts p LEFT JOIN comments c ON c.postId = p.id
     WHERE p.draft = :draft
     GROUP BY p.id ORDER BY comments DESC LIMIT 5`,
    { draft: c.req.query("draft") === "true" },
  );
  return c.json(rows);
});

// Answer the store's errors as the API does.
server.onError((error, c) => {
  if (error instanceof StoreError) return c.json({ errors: error.errors }, error.status);
  if (error instanceof HTTPException) return error.getResponse(); // the 401 of basicAuth
  console.error(error);
  return c.text("Internal Server Error", 500);
});

// Mount JSON Server last: it answers every path under /api, so anything added after it is never reached.
server.use("/api/*", basicAuth({ username: "admin", password: process.env.ADMIN_PASSWORD! }));
server.all("/api/*", mount(app.fetch));
```

- **`createApp`** takes what the command takes: a `seed.sql` (a new database for each of your tests) or a database.
- **`store`** has one method per route (`list`, `get`, `create`, `replace`, `patch`, `remove`) and `count`. They throw a `StoreError` with the same `status` and `errors` as the API.
- **`store.query`** runs your SQL as-is (writes included). Pass what the request sent as parameters, never inside the SQL.
- **Types**: run `json-server types seed.sql > db.types.ts`, then use `createApp<Resources>("seed.sql")` so `store` knows your resources and their rows.
- **Auth**: JSON Server has none. If you need a login, add your Hono middleware in front of your routes. Don't expose the mounted REST API to your users: it knows nothing about them.

## From v0.17 to v2

v0 guessed a filter from the name of a parameter and a relation from an `Id` suffix. It ignored what it didn't understand. In v2 you say it in SQL and when v2 refuses something, it tells you what to send instead:

```
GET /posts?views_gte=10&_sort=views
```

```json
{
  "errors": [
    { "field": "views_gte", "message": "unknown query parameter, use where.views.gte" },
    { "field": "_sort", "message": "unknown query parameter, use orderBy.<property>=asc or desc" }
  ]
}
```

Your `db.json` becomes a `seed.sql`, with a table for each array and a row for each object. It's one request to your agent.

```sql
-- { "posts": [{ "id": 1, "title": "Hello" }] }
CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT);
INSERT INTO posts (id, title) VALUES
  (1, 'Hello');
```

Notable changes:

| v0.17 | v2 |
| --- | --- |
| Writes saved to `db.json` | `seed.sql` is never rewritten, [a database](#keep-the-data) keeps the data |
| `title_like=server` (a RegExp) | `where.title.like=*server*` (`*` is the wildcard) |
| Relations guessed from the `Id` suffix | `REFERENCES` and `ON DELETE CASCADE`, in your SQL |
| Singular routes (`/profile`) | A table with one row (`/profile/1`) |
| `_embed`, `_expand`, `q`, `author.name=` | [A route of your own](#use-it-in-a-hono-app) |
| `--routes`, `--middlewares`, `--static`, `--read-only`, `--delay`, `--no-cors`, `--snapshots`, `--config` | Routes and middleware of [your Hono app](#use-it-in-a-hono-app) |
| `jsonServer.router()`, `router.db`, `router.render`, on Express | `createApp()`, `store`, `store.db`, on Hono |

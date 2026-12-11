# Roadmap

Candidates distilled from the typicode/json-server issue tracker (617 open, 576 closed, reviewed 2026-09-18), filtered by what fits JSON Server: a server for development, prototypes and tests. Every item is weighed as code complexity against value. Anything complex on query parameters belongs in a route of the host app over `store.query`.

## Candidates

By value for the cost.

- **Bulk writes**: `POST /posts` with an array body creates many rows, `DELETE /posts?where...` deletes many, each in one transaction. Roughly 60 lines. Issues #482, #860, #487, #310, #885.
- **Server-sent events**: `GET /_events` streams create/update/delete notifications for `EventSource`. Moderate cost, no alternative. Issues #288, #870, #1610, #589.
- **OpenAPI**: `GET /openapi.json` generated from the tables, for typed clients and Swagger UI. Moderate cost, no alternative. Only worth it as a selling point. Issues #1236, #1760.

## Not built: a route of your own

A few lines over `store.query` (see [Use it in a Hono app](README.md#use-it-in-a-hono-app)): nested values and array membership (`json_extract`, `json_each`), `OR`, full-text search, field selection, embedding relations (a `JOIN`). The operators already cover a simple search (`like`) and date ranges (ISO strings with `gte`/`lt`).

## Out of scope

Mock conveniences: `--delay`, jitter. json-server 0.17 features that would bring its complexity back: custom or string ids, routes and rewrites, middlewares and `db.js`, multiple files, nested resource URLs (`/posts/1/comments`), auth, HTTPS, file upload, static files.

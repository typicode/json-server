import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { status, tempDb, tempDir, tempSql } from "./helpers.test.ts";
import { DatabaseError } from "./db.ts";
import { SqliteSource } from "./sqlite_source.ts";
import { Store } from "./store.ts";

const blog = `
  CREATE TABLE posts (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    slug VARCHAR(80) UNIQUE,
    views INTEGER,
    score REAL,
    draft BOOLEAN,
    author JSON,
    tags ARRAY
  );
  CREATE TABLE comments (
    id INTEGER PRIMARY KEY,
    body TEXT,
    postId INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE
  );
  CREATE TABLE post_tags (postId INTEGER, tag TEXT);
  INSERT INTO posts VALUES (1, 'Hello', 'hello', 10, 4.5, 1, '{"name":"Ann"}', '["a","b"]');
  INSERT INTO comments VALUES (1, 'Nice', 1);
`;

test("the schema comes from the tables, typed by declared column type", () => {
  const store = new Store(new SqliteSource(tempDb(blog)));
  // post_tags has no INTEGER PRIMARY KEY id: not a resource, still there for query().
  assert.deepEqual(store.resources(), ["comments", "posts"]);
  assert.deepEqual(store.get("posts", 1), {
    id: 1,
    title: "Hello",
    slug: "hello",
    views: 10,
    score: 4.5,
    draft: true,
    author: { name: "Ann" },
    tags: ["a", "b"],
  });
  assert.deepEqual(store.list("posts", { where: { draft: { eq: true } } }).length, 1);
  assert.equal(store.query("SELECT count(*) AS n FROM post_tags").rows[0]?.n, 0);
});

test("relations are the foreign keys, enforced by SQLite", () => {
  const store = new Store(new SqliteSource(tempDb(blog)));
  assert.throws(() => store.create("comments", { body: "x", postId: null }), {
    status: 400,
    errors: [{ field: "postId", message: "must not be null" }],
  });
  assert.throws(() => store.create("comments", { body: "x", postId: 99 }), status(409));
  store.remove("posts", 1);
  assert.equal(store.list("comments").length, 0); // cascaded
});

test("any foreign key SQLite accepts is fine: composite, to another column, SET DEFAULT", () => {
  const store = new Store(
    new SqliteSource(
      tempDb(
        `
      CREATE TABLE posts (id INTEGER PRIMARY KEY, slug TEXT UNIQUE, a INTEGER, b INTEGER, UNIQUE (a, b));
      CREATE TABLE comments (id INTEGER PRIMARY KEY, postSlug TEXT REFERENCES posts(slug),
        a INTEGER, b INTEGER, FOREIGN KEY (a, b) REFERENCES posts(a, b));
      CREATE TABLE likes (id INTEGER PRIMARY KEY, postId INTEGER DEFAULT 1 REFERENCES posts(id) ON DELETE SET DEFAULT);
      INSERT INTO posts VALUES (1, 'hello', 1, 2), (2, 'two', 3, 4);
    `,
      ),
    ),
  );
  assert.deepEqual(store.resources(), ["comments", "likes", "posts"]);
  store.create("comments", { postSlug: "hello", a: 1, b: 2 });
  assert.throws(() => store.create("comments", { postSlug: "nope", a: 1, b: 2 }), status(409));
  const like = store.create("likes", { postId: 2 });
  store.remove("posts", 2);
  assert.equal(store.get("likes", like.id as number).postId, 1);
});

const invalidCases = [
  {
    name: "an unsupported column type",
    ddl: "CREATE TABLE posts (id INTEGER PRIMARY KEY, data BLOB)",
    message:
      'posts.data: unsupported column type "BLOB", use TEXT, REAL, INTEGER, BOOLEAN, JSON or ARRAY',
  },
  {
    name: "a date type of another database",
    ddl: "CREATE TABLE posts (id INTEGER PRIMARY KEY, at DATETIME DEFAULT CURRENT_TIMESTAMP)",
    message:
      "posts.at: unsupported column type \"DATETIME\", use TEXT: a date is an ISO string, like '2026-03-15T08:30:00Z'",
  },
  {
    name: "a resource whose name is not an identifier",
    ddl: 'CREATE TABLE "<b>posts" (id INTEGER PRIMARY KEY, title TEXT)',
    message: '"<b>posts": invalid table name, use letters, digits and _, not starting with a digit',
  },
  {
    name: "a table that is not a resource whose name is not an identifier",
    ddl: 'CREATE TABLE "audit-log" (line TEXT)',
    message:
      '"audit-log": invalid table name, use letters, digits and _, not starting with a digit',
  },
  {
    name: "a column whose name is not an identifier",
    ddl: 'CREATE TABLE posts (id INTEGER PRIMARY KEY, "a""b" TEXT)',
    message:
      'posts["a\\"b"]: invalid column name, use letters, digits and _, not starting with a digit',
  },
];
for (const { name, ddl, message } of invalidCases) {
  test(`SqliteSource rejects ${name}`, () => {
    assert.throws(
      () => new SqliteSource(tempDb(ddl)),
      (error: unknown) => error instanceof DatabaseError && error.message.includes(message),
    );
  });
}

test("a .sql file is served from memory, made again at every start", () => {
  const file = tempSql(blog);
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);

  const store = new Store(new SqliteSource(file, { log }));
  assert.deepEqual(store.resources(), ["comments", "posts"]);
  assert.equal(store.get("posts", 1).title, "Hello");
  store.create("posts", { title: "Written" });
  assert.equal(store.list("posts").length, 2);
  assert.deepEqual(lines, [`serving ${file} from memory: what is written is not saved`]);

  // The SQL changed: the next start serves it, and what was written is gone.
  writeFileSync(file, `${blog} CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);`);
  const again = new Store(new SqliteSource(file));
  assert.deepEqual(again.resources(), ["comments", "posts", "users"]);
  assert.equal(again.list("posts").length, 1);
  // No file is made, next to the SQL or anywhere.
  assert.deepEqual(readdirSync(path.dirname(file)), ["seed.sql"]);
});

test("the SQL may hold indexes, triggers, views, generated columns and an FTS table", () => {
  const file = tempSql(
    `CREATE TABLE posts (
       id INTEGER PRIMARY KEY,
       title TEXT NOT NULL,
       views REAL DEFAULT 0,
       createdAt TEXT DEFAULT (datetime('now')),
       slug TEXT GENERATED ALWAYS AS (lower(title)) VIRTUAL
     );
     CREATE INDEX posts_views ON posts(views);
     CREATE VIEW popular AS SELECT id, title FROM posts WHERE views > 0;
     CREATE VIRTUAL TABLE posts_fts USING fts5(title);
     CREATE TRIGGER posts_ai AFTER INSERT ON posts BEGIN
       INSERT INTO posts_fts(rowid, title) VALUES (NEW.id, NEW.title);
     END;
     INSERT INTO posts (title, views) VALUES ('Hello', 1);`,
  );
  const store = new Store(new SqliteSource(file));

  // Only the plain table is a resource; the generated column is not a property.
  assert.deepEqual(store.resources(), ["posts"]);
  const created = store.create("posts", { title: "Fresh Post" });
  assert.deepEqual(Object.keys(created), ["id", "title", "views", "createdAt"]);
  assert.equal(created.views, 0);
  assert.match(String(created.createdAt), /^\d{4}-\d{2}-\d{2} /);

  // The trigger fed the FTS table; it, the view and the generated column answer `query`.
  assert.deepEqual(store.query(`SELECT rowid FROM posts_fts WHERE posts_fts MATCH 'fresh'`).rows, [
    { rowid: created.id },
  ]);
  assert.deepEqual(
    store.query(`SELECT slug FROM posts ORDER BY id`).rows.map((r) => r.slug),
    ["hello", "fresh post"],
  );
  assert.equal(store.query(`SELECT count(*) AS n FROM popular`).rows[0]?.n, 1);
});

const noResource =
  `: has no resource, a resource is a table with an "id INTEGER PRIMARY KEY" ` +
  `column (not INT, and not a key under another name)`;

const sqlCases = [
  {
    name: "SQL that fails",
    sql: "CREATE TABL posts (id INTEGER PRIMARY KEY)",
    message: `:1: near "TABL": syntax error`,
  },
  {
    name: "a statement that fails among others, with its line",
    sql: `CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT NOT NULL);;
-- two that pass
INSERT INTO posts (title) VALUES ('a; b');
INSERT INTO posts (title) VALUES ('c');

/* and one that does not */
INSERT INTO posts (title) VALUES (NULL);
INSERT INTO posts (title) VALUES ('d');`,
    message: ":7: NOT NULL constraint failed: posts.title",
  },
  {
    name: "SQL whose tables do not map",
    sql: "CREATE TABLE posts (id INTEGER PRIMARY KEY, data BLOB)",
    message: `: posts.data: unsupported column type "BLOB", use TEXT, REAL, INTEGER, BOOLEAN, JSON or ARRAY`,
  },
  {
    name: "SQL that leaves a transaction open",
    sql: `CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT);
       BEGIN;
       INSERT INTO posts (title) VALUES ('one');`,
    message: ": a transaction is still open at the end, add COMMIT;",
  },
  {
    name: "SQL that creates no resource",
    sql: "CREATE TABLE posts (id INT PRIMARY KEY, title TEXT)",
    message: noResource,
  },
  {
    name: "an empty SQL file",
    sql: "-- nothing yet\n",
    message: noResource,
  },
];
for (const { name, sql, message } of sqlCases) {
  test(`SqliteSource refuses ${name}`, () => {
    const file = tempSql(sql);
    assert.throws(() => new SqliteSource(file), new DatabaseError(`${file}${message}`));
  });
}

test("SqliteSource refuses values that are not what their columns say, every column at once", () => {
  const file = tempSql(
    `CREATE TABLE posts (id INTEGER PRIMARY KEY, draft BOOLEAN, tags ARRAY, meta JSON);
     INSERT INTO posts (draft, tags, meta) VALUES
       (true, '["a"]', '{"a":1}'),
       (NULL, NULL, NULL),
       ('true', '[intro]', '["not an object"]');`,
  );
  assert.throws(
    () => new SqliteSource(file),
    new DatabaseError(
      [
        `${file}: posts.draft: the row with id 3 is not a boolean, write true or false`,
        `${file}: posts.tags: the row with id 3 is not a JSON array, write it like '["a","b"]'`,
        // To SQLite `JSON` is any JSON: the type for an array is named.
        `${file}: posts.meta: the row with id 3 is not a JSON object, write it like '{"a":1}', or declare the column ARRAY`,
      ].join("\n"),
    ),
  );
});

test("a database is checked as a SQL file is", () => {
  const empty = tempDb("CREATE TABLE posts (id INT PRIMARY KEY, title TEXT)");
  assert.throws(() => new SqliteSource(empty), new DatabaseError(`${empty}${noResource}`));

  const wrong = tempDb(
    `CREATE TABLE posts (id INTEGER PRIMARY KEY, tags ARRAY);
     INSERT INTO posts (tags) VALUES ('[intro]');`,
  );
  assert.throws(
    () => new SqliteSource(wrong),
    new DatabaseError(
      `${wrong}: posts.tags: the row with id 1 is not a JSON array, write it like '["a","b"]'`,
    ),
  );
});

const fileCases: {
  name: string;
  /** The file passed, in a new directory, and what to write in it first. */
  file: string;
  content?: string;
  message: (file: string, sqlFile: string) => string;
}[] = [
  {
    name: "a database that does not exist",
    file: "db.sqlite",
    message: (file, sqlFile) =>
      `${file}: no such file, pass a database that exists, or a SQL file to serve ` +
      `from memory, as in ${sqlFile}`,
  },
  {
    name: "a SQL file that does not exist",
    file: "seed.sql",
    message: (file) =>
      `${file}: no such file, write your tables and rows in it (CREATE TABLE, INSERT)`,
  },
  {
    name: "a JSON file, which v0 and v1 took",
    file: "db.json",
    content: `{ "posts": [] }`,
    message: (file, sqlFile) =>
      `${file}: a JSON file is no longer served, write its tables and rows as SQL ` +
      `(CREATE TABLE, INSERT) in ${sqlFile} and pass that`,
  },
  {
    name: "a file that is not a database",
    file: "db.yaml",
    content: "posts: []\n",
    message: (file) => `${file}: not a SQLite database`,
  },
];
for (const { name, file: base, content, message } of fileCases) {
  test(`SqliteSource refuses ${name}`, () => {
    const dir = tempDir();
    const file = path.join(dir, base);
    if (content !== undefined) writeFileSync(file, content);

    assert.throws(
      () => new SqliteSource(file),
      new DatabaseError(message(file, path.join(dir, "seed.sql"))),
    );
  });
}

test("writes land in the file", () => {
  const file = tempDb(blog);
  const store = new Store(new SqliteSource(file));
  const created = store.create("posts", {
    title: "Second",
    slug: "second",
    views: 0,
    score: null,
    draft: false,
    author: null,
    tags: [],
  });
  store.patch("posts", 1, { views: 11 });

  using other = new DatabaseSync(file, { readOnly: true });
  assert.deepEqual(
    other.prepare("SELECT id, title, draft, tags FROM posts ORDER BY id").all(),
    [
      { id: 1, title: "Hello", draft: 1, tags: '["a","b"]' },
      { id: created.id, title: "Second", draft: 0, tags: "[]" },
    ].map((row) => Object.assign(Object.create(null), row)),
  );
  assert.equal(other.prepare("SELECT views FROM posts WHERE id = 1").get()?.views, 11);
});

test("NOT NULL and UNIQUE constraints of the table become 400 and 409 on the column", () => {
  const store = new Store(new SqliteSource(tempDb(blog)));
  const post = {
    title: null,
    slug: "hello",
    views: 0,
    score: null,
    draft: false,
    author: null,
    tags: null,
  };
  assert.throws(() => store.create("posts", post), {
    status: 400,
    errors: [{ field: "title", message: "must not be null" }],
  });
  assert.throws(() => store.create("posts", { ...post, title: "Dup" }), {
    status: 409,
    errors: [{ field: "slug", message: "must be unique" }],
  });
});

test("a migration run elsewhere is picked up by the next operation", () => {
  const file = tempDb("CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)");
  const store = new Store(new SqliteSource(file));
  assert.throws(() => store.get("posts", 1), status(404)); // no rows yet

  {
    using migration = new DatabaseSync(file);
    migration.exec(
      "ALTER TABLE posts ADD COLUMN published BOOLEAN; CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT)",
    );
  }

  assert.deepEqual(store.resources(), ["posts", "tags"]);
  const created = store.create("posts", { title: "x", published: true });
  assert.equal(created.published, true);
});

test("a migration the schema cannot map is a 503 with the reason, logged, until it is fixed", () => {
  const file = tempDb("CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT)");
  const lines: string[] = [];
  const store = new Store(new SqliteSource(file, { log: (line) => lines.push(line) }));
  using migration = new DatabaseSync(file);
  migration.exec("ALTER TABLE posts ADD COLUMN data BLOB");

  const reason = `${file}: posts.data: unsupported column type "BLOB", use TEXT, REAL, INTEGER, BOOLEAN, JSON or ARRAY`;
  for (const operation of [() => store.resources(), () => store.create("posts", {})]) {
    assert.throws(operation, {
      status: 503,
      errors: [{ message: `${file} is not usable, fix it and retry: ${reason}` }],
    });
  }
  assert.deepEqual(lines, [`${file} is not usable: ${reason}`, `${file} is not usable: ${reason}`]);

  migration.exec("ALTER TABLE posts DROP COLUMN data");
  assert.deepEqual(store.resources(), ["posts"]);
});

test("a CHECK failure from the table is a 400 carrying SQLite's message", () => {
  const store = new Store(
    new SqliteSource(
      tempDb("CREATE TABLE posts (id INTEGER PRIMARY KEY, views INTEGER CHECK (views >= 0))"),
    ),
  );
  assert.throws(() => store.create("posts", { views: -1 }), {
    status: 400,
    errors: [{ message: "CHECK constraint failed: views >= 0" }],
  });
});

test("a database that cannot be opened says so, naming it", () => {
  const dir = tempDir();
  assert.throws(
    () => new SqliteSource(dir),
    new DatabaseError(`${dir}: unable to open database file`),
  );
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { status, tempDb, tempDir } from "./helpers.test.ts";
import { DatabaseError } from "./db.ts";
import { SqliteSource, sqlFileOf } from "./sqlite_source.ts";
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

test("a missing database is created from the .sql file next to it, once", () => {
  const file = path.join(tempDir(), "db.sqlite");
  const sqlFile = sqlFileOf(file);
  writeFileSync(sqlFile, blog);
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);

  const store = new Store(new SqliteSource(file, { log }));
  assert.deepEqual(store.resources(), ["comments", "posts"]);
  assert.equal(store.get("posts", 1).title, "Hello");
  store.create("posts", { title: "Second" });
  store.db.close();
  assert.deepEqual(lines, [`created ${file} from ${sqlFile}`]);

  // The database is the truth from then on: the SQL is not run again.
  writeFileSync(sqlFile, "CREATE TABLE users (id INTEGER PRIMARY KEY)");
  const again = new Store(new SqliteSource(file, { log }));
  assert.deepEqual(again.resources(), ["comments", "posts"]);
  assert.equal(again.list("posts").length, 2);
  assert.equal(lines.length, 1);
});

test("the SQL may hold indexes, triggers, views, generated columns and an FTS table", () => {
  const file = path.join(tempDir(), "db.sqlite");
  writeFileSync(
    sqlFileOf(file),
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

const unusableCases: {
  name: string;
  /** The file passed, and the `.sql` or other content to write first, in a new directory. */
  file: string;
  write?: [name: string, content: string];
  message: (file: string, sqlFile: string) => string;
}[] = [
  {
    name: "a missing database with no SQL to create it from",
    file: "missing.sqlite",
    message: (file, sqlFile) =>
      `${file}: no such file, and no ${sqlFile} to create it from (CREATE TABLE, INSERT)`,
  },
  {
    name: "SQL that fails",
    file: "db.sqlite",
    write: ["db.sql", "CREATE TABL posts (id INTEGER PRIMARY KEY)"],
    message: (_file, sqlFile) => `${sqlFile}:1: near "TABL": syntax error`,
  },
  {
    name: "a statement that fails among others, with its line",
    file: "db.sqlite",
    write: [
      "db.sql",
      `CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT NOT NULL);
-- two that pass
INSERT INTO posts (title) VALUES ('a; b');
INSERT INTO posts (title) VALUES ('c');

/* and one that does not */
INSERT INTO posts (title) VALUES (NULL);
INSERT INTO posts (title) VALUES ('d');`,
    ],
    message: (_file, sqlFile) => `${sqlFile}:7: NOT NULL constraint failed: posts.title`,
  },
  {
    name: "SQL whose tables do not map",
    file: "db.sqlite",
    write: ["db.sql", "CREATE TABLE posts (id INTEGER PRIMARY KEY, data BLOB)"],
    message: (_file, sqlFile) =>
      `${sqlFile}: posts.data: unsupported column type "BLOB", use TEXT, REAL, INTEGER, BOOLEAN, JSON or ARRAY`,
  },
  {
    name: "SQL that leaves a transaction open, whose rows would be lost",
    file: "db.sqlite",
    write: [
      "db.sql",
      `CREATE TABLE posts (id INTEGER PRIMARY KEY, title TEXT);
       BEGIN;
       INSERT INTO posts (title) VALUES ('one');`,
    ],
    message: (_file, sqlFile) => `${sqlFile}: a transaction is still open at the end, add COMMIT;`,
  },
  {
    name: "SQL that creates no resource",
    file: "db.sqlite",
    write: ["db.sql", "CREATE TABLE posts (id INT PRIMARY KEY, title TEXT)"],
    message: (_file, sqlFile) =>
      `${sqlFile}: creates no resource, a resource is a table with an "id INTEGER PRIMARY KEY" ` +
      `column (not INT, and not a key under another name)`,
  },
  {
    name: "an empty SQL file",
    file: "db.sqlite",
    write: ["db.sql", "-- nothing yet\n"],
    message: (_file, sqlFile) =>
      `${sqlFile}: creates no resource, a resource is a table with an "id INTEGER PRIMARY KEY" ` +
      `column (not INT, and not a key under another name)`,
  },
  {
    name: "values that are not what their columns say, every column at once",
    file: "db.sqlite",
    write: [
      "db.sql",
      `CREATE TABLE posts (id INTEGER PRIMARY KEY, draft BOOLEAN, tags ARRAY, meta JSON);
       INSERT INTO posts (draft, tags, meta) VALUES
         (true, '["a"]', '{"a":1}'),
         (NULL, NULL, NULL),
         ('true', '[intro]', '["not an object"]');`,
    ],
    message: (_file, sqlFile) =>
      [
        `${sqlFile}: posts.draft: the row with id 3 is not a boolean, write true or false`,
        `${sqlFile}: posts.tags: the row with id 3 is not a JSON array, write it like '["a","b"]'`,
        `${sqlFile}: posts.meta: the row with id 3 is not a JSON object, write it like '{"a":1}'`,
      ].join("\n"),
  },
  {
    name: "a JSON file, which v0 and v1 took",
    file: "db.json",
    write: ["db.json", `{ "posts": [] }`],
    message: (file, sqlFile) =>
      `${file}: a JSON file is no longer served, write its tables and rows as SQL in ` +
      `${sqlFile} and pass ${path.join(path.dirname(file), "db.sqlite")}, which is created from it`,
  },
  {
    name: "the SQL file itself",
    file: "db.sql",
    write: ["db.sql", "CREATE TABLE posts (id INTEGER PRIMARY KEY)"],
    message: (file) =>
      `${file}: this is the SQL a database is created from, pass ${path.join(path.dirname(file), "db.sqlite")}`,
  },
  {
    name: "a file that is not a database",
    file: "db.yaml",
    write: ["db.yaml", "posts: []\n"],
    message: (file) => `${file}: not a SQLite database`,
  },
];
for (const { name, file: base, write, message } of unusableCases) {
  test(`SqliteSource refuses ${name}, and creates nothing`, () => {
    const dir = tempDir();
    const file = path.join(dir, base);
    if (write !== undefined) writeFileSync(path.join(dir, write[0]), write[1]);

    assert.throws(() => new SqliteSource(file), new DatabaseError(message(file, sqlFileOf(file))));
    // A failed creation leaves no database, so the next start runs the corrected SQL.
    assert.equal(existsSync(path.join(dir, "db.sqlite")), false);
    assert.equal(existsSync(path.join(dir, "missing.sqlite")), false);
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

test("reset creates the database again from its SQL at every start, or leaves it as it was", () => {
  const file = path.join(tempDir(), "db.sqlite");
  const sqlFile = sqlFileOf(file);
  writeFileSync(sqlFile, blog);
  const lines: string[] = [];
  const start = () => new Store(new SqliteSource(file, { reset: true, log: (l) => lines.push(l) }));

  const first = start();
  first.create("posts", { title: "Written" });
  first.db.close();

  // The SQL changed: the next start serves it, and what was written is gone.
  writeFileSync(sqlFile, `${blog} CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT);`);
  const second = start();
  assert.deepEqual(second.resources(), ["comments", "posts", "users"]);
  assert.equal(second.list("posts").length, 1);
  second.db.close();
  assert.deepEqual(lines, [`created ${file} from ${sqlFile}`, `recreated ${file} from ${sqlFile}`]);

  // SQL that fails leaves the database there, so does a SQL file that is gone.
  writeFileSync(sqlFile, "CREATE TABL posts");
  assert.throws(start, new DatabaseError(`${sqlFile}:1: near "TABL": syntax error`));
  assert.deepEqual(new Store(new SqliteSource(file)).resources(), ["comments", "posts", "users"]);
});

test(
  "a database that cannot be opened or written says so, naming it",
  { skip: process.getuid?.() === 0 },
  () => {
    const dir = tempDir();
    assert.throws(
      () => new SqliteSource(dir),
      new DatabaseError(`${dir}: unable to open database file`),
    );

    // The SQL is fine: it is the folder that takes no new file.
    const file = path.join(dir, "db.sqlite");
    writeFileSync(sqlFileOf(file), blog);
    chmodSync(dir, 0o500);
    try {
      assert.throws(
        () => new SqliteSource(file),
        new DatabaseError(`${file}: cannot be created: unable to open database file`),
      );
    } finally {
      chmodSync(dir, 0o700);
    }
  },
);

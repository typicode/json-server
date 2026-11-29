CREATE TABLE posts (
  id INTEGER PRIMARY KEY,
  title TEXT,
  draft BOOLEAN,
  tags ARRAY
);

CREATE TABLE comments (
  id INTEGER PRIMARY KEY,
  postId INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  body TEXT
);

INSERT INTO posts (title, draft, tags) VALUES ('Hello', false, '["intro"]');
INSERT INTO comments (postId, body) VALUES (1, 'Nice');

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

INSERT INTO posts (id, title, draft, tags) VALUES
  (1, 'Hello', FALSE, '["intro"]'),
  (2, 'World', TRUE, '["news"]');

INSERT INTO comments (id, postId, body) VALUES
  (1, 1, 'Nice'),
  (2, 1, 'Thanks'),
  (3, 2, 'Agreed');

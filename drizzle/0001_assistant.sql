CREATE TABLE IF NOT EXISTS assistant_limits (
  member_id TEXT NOT NULL,
  bucket INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (member_id,bucket)
);

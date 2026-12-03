CREATE TABLE _bak_source_chunks AS SELECT * FROM subscription_source_chunks;
CREATE TABLE _bak_artifacts AS SELECT * FROM compiled_artifacts;
CREATE TABLE _bak_artifact_chunks AS SELECT * FROM compiled_artifact_chunks;

CREATE TABLE subscriptions_next (
  id TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT NOT NULL,
  token_hint TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  source_type TEXT NOT NULL CHECK (source_type IN ('raw', 'remote', 'mixed')),
  default_target TEXT NOT NULL,
  processors_json TEXT,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  version INTEGER NOT NULL CHECK (version > 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_success_at TEXT,
  last_error TEXT
) STRICT;

INSERT INTO subscriptions_next (
  id, token_hash, token_hint, name, source_type, default_target, processors_json,
  enabled, version, created_at, updated_at, last_success_at, last_error
)
SELECT
  id, token_hash, token_hint, name, source_type, default_target, processors_json,
  enabled, version, created_at, updated_at, last_success_at, last_error
FROM subscriptions;

DROP TABLE subscriptions;

ALTER TABLE subscriptions_next RENAME TO subscriptions;

CREATE UNIQUE INDEX subscriptions_token_hash_idx ON subscriptions(token_hash);
CREATE INDEX subscriptions_updated_at_idx ON subscriptions(updated_at DESC);

CREATE TRIGGER IF NOT EXISTS subscriptions_version_guard
BEFORE UPDATE OF version ON subscriptions
WHEN NEW.version != OLD.version + 1
BEGIN
  SELECT RAISE(ABORT, 'subscription_version_conflict');
END;

INSERT OR REPLACE INTO subscription_source_chunks (subscription_id, chunk_index, content)
SELECT subscription_id, chunk_index, content FROM _bak_source_chunks;

INSERT OR REPLACE INTO compiled_artifacts (
  subscription_id, target, subscription_version, etag,
  node_count, total_node_count, failed_node_count, response_headers_json, created_at
)
SELECT
  subscription_id, target, subscription_version, etag,
  node_count, total_node_count, failed_node_count, response_headers_json, created_at
FROM _bak_artifacts;

INSERT OR REPLACE INTO compiled_artifact_chunks (subscription_id, target, chunk_index, content)
SELECT subscription_id, target, chunk_index, content FROM _bak_artifact_chunks;

DROP TABLE _bak_artifact_chunks;
DROP TABLE _bak_artifacts;
DROP TABLE _bak_source_chunks;

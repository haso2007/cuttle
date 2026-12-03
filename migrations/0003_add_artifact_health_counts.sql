ALTER TABLE compiled_artifacts ADD COLUMN total_node_count INTEGER;
ALTER TABLE compiled_artifacts ADD COLUMN failed_node_count INTEGER NOT NULL DEFAULT 0;

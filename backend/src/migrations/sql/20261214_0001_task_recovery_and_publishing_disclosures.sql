-- Clips-Cast-YT: Pipeline stage/checkpoint recovery, worker heartbeats,
-- per-user preferences, and official YouTube disclosure fields.
--
-- Incremental, idempotent, and safe on live databases.

ALTER TABLE tasks
    ADD COLUMN IF NOT EXISTS processing_stage VARCHAR(48),
    ADD COLUMN IF NOT EXISTS last_checkpoint VARCHAR(64),
    ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS error_classification VARCHAR(32),
    ADD COLUMN IF NOT EXISTS worker_heartbeat_at TIMESTAMP WITH TIME ZONE;

CREATE INDEX IF NOT EXISTS idx_tasks_status_heartbeat
    ON tasks(status, worker_heartbeat_at)
    WHERE status = 'processing';

ALTER TABLE youtube_channel_preferences
    ADD COLUMN IF NOT EXISTS default_paid_promotion BOOLEAN,
    ADD COLUMN IF NOT EXISTS default_contains_synthetic_media BOOLEAN,
    ADD COLUMN IF NOT EXISTS default_made_for_kids BOOLEAN;

ALTER TABLE youtube_publication_items
    ADD COLUMN IF NOT EXISTS paid_promotion BOOLEAN,
    ADD COLUMN IF NOT EXISTS contains_synthetic_media BOOLEAN,
    ADD COLUMN IF NOT EXISTS made_for_kids BOOLEAN,
    ADD COLUMN IF NOT EXISTS held BOOLEAN;

CREATE TABLE IF NOT EXISTS user_app_preferences (
    user_id VARCHAR(36) PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    preferences JSONB NOT NULL DEFAULT '{}'::jsonb,
    setup_completed BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT CURRENT_TIMESTAMP
);


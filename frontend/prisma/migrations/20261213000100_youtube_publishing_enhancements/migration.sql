-- Mirrors backend/src/migrations/sql/20261213_0001_youtube_publishing_enhancements.sql
ALTER TABLE youtube_channel_preferences
    ADD COLUMN IF NOT EXISTS default_language VARCHAR(16),
    ADD COLUMN IF NOT EXISTS default_subtitles_enabled BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE youtube_publication_items
    ADD COLUMN IF NOT EXISTS language VARCHAR(16),
    ADD COLUMN IF NOT EXISTS subtitle_content TEXT,
    ADD COLUMN IF NOT EXISTS subtitle_language VARCHAR(16),
    ADD COLUMN IF NOT EXISTS subtitle_name VARCHAR(100),
    ADD COLUMN IF NOT EXISTS subtitle_status VARCHAR(32),
    ADD COLUMN IF NOT EXISTS subtitle_error TEXT,
    ADD COLUMN IF NOT EXISTS source_title VARCHAR(255);

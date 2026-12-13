-- Clips-Cast-YT: YouTube Publishing enhancements for video language,
-- YouTube Data API v3 caption/subtitle track uploads, and direct video uploads.
--
-- Incremental and idempotent.
-- Undo:
--   ALTER TABLE youtube_publication_items
--       DROP COLUMN IF EXISTS source_title,
--       DROP COLUMN IF EXISTS subtitle_error,
--       DROP COLUMN IF EXISTS subtitle_status,
--       DROP COLUMN IF EXISTS subtitle_name,
--       DROP COLUMN IF EXISTS subtitle_language,
--       DROP COLUMN IF EXISTS subtitle_content,
--       DROP COLUMN IF EXISTS language;
--   ALTER TABLE youtube_channel_preferences
--       DROP COLUMN IF EXISTS default_subtitles_enabled,
--       DROP COLUMN IF EXISTS default_language;
--   DELETE FROM schema_migrations WHERE version = '20261213_0001_youtube_publishing_enhancements.sql';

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

-- Clips-Cast-YT: YouTube Publishing Center, multi-channel preferences,
-- category cache, batch scheduling, resumable upload state, and quota tracking.
--
-- Incremental, idempotent, and compatible with existing Clips-Cast-YT data.
-- Undo:
--   DROP TABLE IF EXISTS youtube_quota_daily;
--   DROP TABLE IF EXISTS youtube_upload_attempts;
--   DROP TABLE IF EXISTS youtube_publication_items;
--   DROP TABLE IF EXISTS youtube_publication_batches;
--   DROP TABLE IF EXISTS youtube_category_cache;
--   DROP TABLE IF EXISTS youtube_channel_preferences;
--   DROP TABLE IF EXISTS youtube_oauth_pending_selections;
--   ALTER TABLE social_oauth_states
--       DROP COLUMN IF EXISTS target_account_id,
--       DROP COLUMN IF EXISTS mode,
--       DROP COLUMN IF EXISTS return_to;
--   ALTER TABLE social_accounts
--       DROP COLUMN IF EXISTS token_key_version,
--       DROP COLUMN IF EXISTS last_verified_at,
--       DROP COLUMN IF EXISTS account_label;
--   DELETE FROM schema_migrations WHERE version = '20261212_0001_youtube_publishing_center.sql';

ALTER TABLE social_accounts
    ADD COLUMN IF NOT EXISTS account_label VARCHAR(255),
    ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMP WITH TIME ZONE,
    ADD COLUMN IF NOT EXISTS token_key_version VARCHAR(16);

ALTER TABLE social_oauth_states
    ADD COLUMN IF NOT EXISTS return_to VARCHAR(255),
    ADD COLUMN IF NOT EXISTS mode VARCHAR(32) DEFAULT 'connect',
    ADD COLUMN IF NOT EXISTS target_account_id VARCHAR(36);

CREATE TABLE IF NOT EXISTS youtube_oauth_pending_selections (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    team_id VARCHAR(36) REFERENCES teams(id) ON DELETE CASCADE,
    access_token_encrypted TEXT NOT NULL,
    refresh_token_encrypted TEXT,
    token_expires_at TIMESTAMP WITH TIME ZONE,
    scopes TEXT,
    token_key_version VARCHAR(16),
    channels JSONB NOT NULL DEFAULT '[]'::jsonb,
    return_to VARCHAR(255),
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP WITH TIME ZONE NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_youtube_oauth_pending_user_id
    ON youtube_oauth_pending_selections(user_id);
CREATE INDEX IF NOT EXISTS idx_youtube_oauth_pending_expires_at
    ON youtube_oauth_pending_selections(expires_at);

CREATE TABLE IF NOT EXISTS youtube_channel_preferences (
    social_account_id VARCHAR(36) PRIMARY KEY REFERENCES social_accounts(id) ON DELETE CASCADE,
    user_id VARCHAR(36) REFERENCES users(id) ON DELETE CASCADE,
    team_id VARCHAR(36) REFERENCES teams(id) ON DELETE CASCADE,
    default_category_id VARCHAR(32),
    default_category_name VARCHAR(120),
    default_region_code VARCHAR(8) NOT NULL DEFAULT 'IN',
    default_privacy_status VARCHAR(20) NOT NULL DEFAULT 'private',
    default_timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    default_scheduling_mode VARCHAR(32) NOT NULL DEFAULT 'daily_window',
    default_interval_minutes INTEGER NOT NULL DEFAULT 120,
    default_window_start VARCHAR(5) NOT NULL DEFAULT '08:00',
    default_window_end VARCHAR(5) NOT NULL DEFAULT '22:00',
    default_max_uploads_per_day INTEGER,
    notify_subscribers BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_yt_pref_privacy CHECK (default_privacy_status IN ('private', 'unlisted', 'public')),
    CONSTRAINT chk_yt_pref_mode CHECK (default_scheduling_mode IN ('daily_window', 'continuous')),
    CONSTRAINT chk_yt_pref_interval CHECK (default_interval_minutes >= 1 AND default_interval_minutes <= 10080)
);

CREATE INDEX IF NOT EXISTS idx_yt_channel_prefs_user_id
    ON youtube_channel_preferences(user_id);
CREATE INDEX IF NOT EXISTS idx_yt_channel_prefs_team_id
    ON youtube_channel_preferences(team_id);

CREATE TABLE IF NOT EXISTS youtube_category_cache (
    region_code VARCHAR(8) PRIMARY KEY,
    categories JSONB NOT NULL DEFAULT '[]'::jsonb,
    fetched_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS youtube_publication_batches (
    id VARCHAR(36) PRIMARY KEY,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    team_id VARCHAR(36) REFERENCES teams(id) ON DELETE CASCADE,
    name VARCHAR(255),
    status VARCHAR(32) NOT NULL DEFAULT 'draft',
    timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    channel_configs JSONB NOT NULL DEFAULT '{}'::jsonb,
    total_items INTEGER NOT NULL DEFAULT 0,
    confirmed_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_yt_batch_status CHECK (
        status IN ('draft', 'active', 'paused', 'completed', 'cancelled', 'partial_failure')
    )
);

CREATE INDEX IF NOT EXISTS idx_yt_pub_batches_user_created
    ON youtube_publication_batches(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_yt_pub_batches_team_created
    ON youtube_publication_batches(team_id, created_at DESC);

CREATE TABLE IF NOT EXISTS youtube_publication_items (
    id VARCHAR(36) PRIMARY KEY,
    batch_id VARCHAR(36) REFERENCES youtube_publication_batches(id) ON DELETE CASCADE,
    user_id VARCHAR(36) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    team_id VARCHAR(36) REFERENCES teams(id) ON DELETE CASCADE,
    task_id VARCHAR(36) REFERENCES tasks(id) ON DELETE SET NULL,
    clip_id VARCHAR(36),
    social_account_id VARCHAR(36) REFERENCES social_accounts(id) ON DELETE SET NULL,
    expected_channel_id VARCHAR(255) NOT NULL,
    idempotency_key VARCHAR(128) NOT NULL UNIQUE,
    status VARCHAR(32) NOT NULL DEFAULT 'draft',
    category_id VARCHAR(32),
    category_name VARCHAR(120),
    title VARCHAR(100) NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    tags TEXT[] NOT NULL DEFAULT '{}',
    privacy_status VARCHAR(20) NOT NULL DEFAULT 'private',
    notify_subscribers BOOLEAN NOT NULL DEFAULT TRUE,
    publish_mode VARCHAR(20) NOT NULL DEFAULT 'scheduled',
    scheduled_at TIMESTAMP WITH TIME ZONE,
    display_timezone VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
    slot_order INTEGER NOT NULL DEFAULT 0,
    source_file_path TEXT,
    resumable_session_url TEXT,
    bytes_uploaded BIGINT NOT NULL DEFAULT 0,
    total_bytes BIGINT,
    upload_progress INTEGER NOT NULL DEFAULT 0,
    youtube_video_id VARCHAR(64),
    youtube_video_url TEXT,
    youtube_processing_status VARCHAR(32),
    youtube_confirmed_publish_at TIMESTAMP WITH TIME ZONE,
    attempt_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at TIMESTAMP WITH TIME ZONE,
    claimed_at TIMESTAMP WITH TIME ZONE,
    last_error TEXT,
    published_at TIMESTAMP WITH TIME ZONE,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT chk_yt_item_status CHECK (
        status IN (
            'draft',
            'queued',
            'uploading',
            'uploaded',
            'processing',
            'scheduled',
            'publishing',
            'published',
            'failed',
            'paused',
            'cancelled',
            'connection_expired',
            'needs_attention'
        )
    ),
    CONSTRAINT chk_yt_item_privacy CHECK (privacy_status IN ('private', 'unlisted', 'public')),
    CONSTRAINT chk_yt_item_mode CHECK (publish_mode IN ('scheduled', 'immediate')),
    CONSTRAINT chk_yt_item_progress CHECK (upload_progress >= 0 AND upload_progress <= 100)
);

CREATE INDEX IF NOT EXISTS idx_yt_pub_items_batch_id
    ON youtube_publication_items(batch_id, slot_order ASC);
CREATE INDEX IF NOT EXISTS idx_yt_pub_items_user_status
    ON youtube_publication_items(user_id, status, scheduled_at ASC);
CREATE INDEX IF NOT EXISTS idx_yt_pub_items_team_status
    ON youtube_publication_items(team_id, status, scheduled_at ASC);
CREATE INDEX IF NOT EXISTS idx_yt_pub_items_account_status
    ON youtube_publication_items(social_account_id, status);
CREATE INDEX IF NOT EXISTS idx_yt_pub_items_clip_id
    ON youtube_publication_items(clip_id);
CREATE INDEX IF NOT EXISTS idx_yt_pub_items_status_retry
    ON youtube_publication_items(status, next_retry_at)
    WHERE status IN ('queued', 'processing', 'scheduled');

CREATE TABLE IF NOT EXISTS youtube_upload_attempts (
    id VARCHAR(36) PRIMARY KEY,
    item_id VARCHAR(36) NOT NULL REFERENCES youtube_publication_items(id) ON DELETE CASCADE,
    attempt_number INTEGER NOT NULL,
    status VARCHAR(32) NOT NULL,
    http_status INTEGER,
    error_code VARCHAR(64),
    error_message TEXT,
    bytes_uploaded BIGINT NOT NULL DEFAULT 0,
    started_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    finished_at TIMESTAMP WITH TIME ZONE
);

CREATE INDEX IF NOT EXISTS idx_yt_upload_attempts_item_id
    ON youtube_upload_attempts(item_id, attempt_number DESC);

CREATE TABLE IF NOT EXISTS youtube_quota_daily (
    quota_date DATE NOT NULL,
    scope_key VARCHAR(64) NOT NULL DEFAULT 'project',
    uploads_count INTEGER NOT NULL DEFAULT 0,
    estimated_units INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (quota_date, scope_key)
);

-- Row Level Security: protect stored OAuth credentials and user-owned
-- publishing records against direct PostgREST / anon / authenticated queries.
-- The trusted backend service role bypasses RLS; user-scoped policies guard
-- direct client queries when Supabase PostgREST JWT claims are present.
ALTER TABLE social_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE social_oauth_states ENABLE ROW LEVEL SECURITY;
ALTER TABLE youtube_oauth_pending_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE youtube_channel_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE youtube_publication_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE youtube_publication_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE youtube_upload_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE youtube_quota_daily ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
    -- Sensitive OAuth token/state tables: zero direct access for non-service roles.
    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'social_accounts' AND policyname = 'social_accounts_deny_direct'
    ) THEN
        CREATE POLICY social_accounts_deny_direct ON social_accounts FOR ALL USING (false) WITH CHECK (false);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'social_oauth_states' AND policyname = 'social_oauth_states_deny_direct'
    ) THEN
        CREATE POLICY social_oauth_states_deny_direct ON social_oauth_states FOR ALL USING (false) WITH CHECK (false);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'youtube_oauth_pending_selections' AND policyname = 'yt_oauth_pending_deny_direct'
    ) THEN
        CREATE POLICY yt_oauth_pending_deny_direct ON youtube_oauth_pending_selections FOR ALL USING (false) WITH CHECK (false);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'youtube_quota_daily' AND policyname = 'yt_quota_daily_deny_direct'
    ) THEN
        CREATE POLICY yt_quota_daily_deny_direct ON youtube_quota_daily FOR ALL USING (false) WITH CHECK (false);
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'youtube_channel_preferences' AND policyname = 'yt_channel_prefs_owner'
    ) THEN
        CREATE POLICY yt_channel_prefs_owner ON youtube_channel_preferences
            FOR ALL
            USING (
                user_id IS NOT NULL
                AND user_id = COALESCE(
                    NULLIF(current_setting('request.jwt.claim.sub', true), ''),
                    NULLIF(current_setting('app.current_user_id', true), '')
                )
            )
            WITH CHECK (
                user_id IS NOT NULL
                AND user_id = COALESCE(
                    NULLIF(current_setting('request.jwt.claim.sub', true), ''),
                    NULLIF(current_setting('app.current_user_id', true), '')
                )
            );
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'youtube_publication_batches' AND policyname = 'yt_pub_batches_owner'
    ) THEN
        CREATE POLICY yt_pub_batches_owner ON youtube_publication_batches
            FOR ALL
            USING (
                user_id = COALESCE(
                    NULLIF(current_setting('request.jwt.claim.sub', true), ''),
                    NULLIF(current_setting('app.current_user_id', true), '')
                )
            )
            WITH CHECK (
                user_id = COALESCE(
                    NULLIF(current_setting('request.jwt.claim.sub', true), ''),
                    NULLIF(current_setting('app.current_user_id', true), '')
                )
            );
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'youtube_publication_items' AND policyname = 'yt_pub_items_owner'
    ) THEN
        CREATE POLICY yt_pub_items_owner ON youtube_publication_items
            FOR ALL
            USING (
                user_id = COALESCE(
                    NULLIF(current_setting('request.jwt.claim.sub', true), ''),
                    NULLIF(current_setting('app.current_user_id', true), '')
                )
            )
            WITH CHECK (
                user_id = COALESCE(
                    NULLIF(current_setting('request.jwt.claim.sub', true), ''),
                    NULLIF(current_setting('app.current_user_id', true), '')
                )
            );
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_policies
        WHERE schemaname = 'public' AND tablename = 'youtube_upload_attempts' AND policyname = 'yt_upload_attempts_owner'
    ) THEN
        CREATE POLICY yt_upload_attempts_owner ON youtube_upload_attempts
            FOR SELECT
            USING (
                EXISTS (
                    SELECT 1 FROM youtube_publication_items i
                    WHERE i.id = youtube_upload_attempts.item_id
                      AND i.user_id = COALESCE(
                          NULLIF(current_setting('request.jwt.claim.sub', true), ''),
                          NULLIF(current_setting('app.current_user_id', true), '')
                      )
                )
            );
    END IF;
END $$;

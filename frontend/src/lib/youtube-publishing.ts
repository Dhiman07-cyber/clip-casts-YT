export type YoutubePublicationStatus =
  | "draft"
  | "queued"
  | "uploading"
  | "uploaded"
  | "processing"
  | "scheduled"
  | "publishing"
  | "published"
  | "failed"
  | "paused"
  | "cancelled"
  | "connection_expired"
  | "needs_attention";

export type YoutubeSchedulingMode = "daily_window" | "continuous";
export type YoutubePrivacyStatus = "private" | "unlisted" | "public";
export type YoutubePublishMode = "scheduled" | "immediate";

export interface YoutubeChannelPreferences {
  default_category_id: string | null;
  default_category_name: string | null;
  default_region_code: string;
  default_privacy_status: YoutubePrivacyStatus;
  default_timezone: string;
  default_scheduling_mode: YoutubeSchedulingMode;
  default_interval_minutes: number;
  default_window_start: string;
  default_window_end: string;
  default_max_uploads_per_day: number | null;
  notify_subscribers: boolean;
  default_language?: string | null;
  default_subtitles_enabled?: boolean;
  default_paid_promotion?: boolean | null;
  default_contains_synthetic_media?: boolean | null;
  default_made_for_kids?: boolean | null;
}

export interface YoutubeChannel {
  id: string;
  user_id: string | null;
  team_id: string | null;
  provider: "youtube";
  channel_id: string;
  channel_title: string | null;
  custom_url: string | null;
  thumbnail_url: string | null;
  account_label: string | null;
  token_expires_at: string | null;
  scopes: string | null;
  granted_scopes?: string[];
  has_caption_scope?: boolean;
  caption_status?: "ready" | "caption_permission_required";
  status: "active" | "reauth_required" | "revoked" | "error";
  last_error: string | null;
  created_at: string | null;
  updated_at: string | null;
  last_refreshed_at: string | null;
  last_verified_at: string | null;
  preferences: YoutubeChannelPreferences;
}

export interface YoutubeCategory {
  id: string;
  title: string;
  assignable: boolean;
  region_code: string;
}

export interface ReadyClip {
  id: string;
  task_id: string;
  filename: string;
  file_path: string;
  start_time: string;
  end_time: string;
  duration: number;
  text: string;
  relevance_score: number;
  clip_order: number;
  virality_score: number | null;
  hook_type: string | null;
  hook_title: string | null;
  created_at: string | null;
  task_status: string;
  source_title: string | null;
  source_type: string | null;
  youtube_category_id?: string | null;
  youtube_category_name?: string | null;
  youtube_language?: string | null;
  youtube_channel_ids?: string[];
  youtube_status_counts: {
    scheduled: number;
    published: number;
    in_progress: number;
    failed: number;
  };
}

export interface YoutubeQuotaStatus {
  quota_date_pacific: string;
  daily_upload_limit: number;
  uploads_today: number;
  pending_uploads: number;
  remaining_uploads: number;
  estimated_units_today: number;
  quota_source?: string;
  is_estimate?: boolean;
  quota_note?: string;
  updated_at: string | null;
}

export interface YoutubeIntegrationStatus {
  oauth_configured: boolean;
  encryption_configured: boolean;
  redirect_uri: string | null;
  default_region: string;
  default_timezone: string;
  daily_upload_quota: number;
  upload_concurrency: number;
}

export interface YoutubePublicationItem {
  id: string;
  batch_id: string | null;
  task_id: string | null;
  clip_id: string | null;
  social_account_id: string | null;
  expected_channel_id: string;
  idempotency_key: string;
  status: YoutubePublicationStatus;
  category_id: string | null;
  category_name: string | null;
  language?: string | null;
  subtitle_content?: string | null;
  subtitle_language?: string | null;
  subtitle_name?: string | null;
  subtitle_status?: string | null;
  subtitle_error?: string | null;
  has_subtitles?: boolean;
  source_title?: string | null;
  title: string;
  description: string;
  tags: string[];
  privacy_status: YoutubePrivacyStatus;
  notify_subscribers: boolean;
  paid_promotion?: boolean | null;
  contains_synthetic_media?: boolean | null;
  made_for_kids?: boolean | null;
  held?: boolean;
  publish_mode: YoutubePublishMode;
  scheduled_at: string | null;
  display_timezone: string;
  slot_order: number;
  has_resumable_session: boolean;
  bytes_uploaded: number;
  total_bytes: number | null;
  upload_progress: number;
  youtube_video_id: string | null;
  youtube_video_url: string | null;
  youtube_processing_status: string | null;
  youtube_confirmed_publish_at: string | null;
  attempt_count: number;
  next_retry_at: string | null;
  last_error: string | null;
  published_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  channel: {
    title: string | null;
    handle: string | null;
    avatar_url: string | null;
    status: string | null;
    has_caption_scope?: boolean;
  };
  clip: {
    filename: string | null;
    duration: number | null;
    hook_title: string | null;
    task_status: string | null;
  };
}

export interface YoutubePublicationBatch {
  id: string;
  name: string | null;
  status: string;
  timezone: string;
  total_items: number;
  confirmed_at: string | null;
  created_at: string | null;
  updated_at: string | null;
  counts?: {
    draft: number;
    active: number;
    scheduled: number;
    published: number;
    failed: number;
    paused: number;
  };
  items?: YoutubePublicationItem[];
  warnings?: string[];
  disclosure_summary?: {
    unanswered_paid_promotion: number;
    unanswered_contains_synthetic_media: number;
    unanswered_made_for_kids: number;
    caption_permission_needed_channels: string[];
  };
  quota_estimate?: {
    uploads_requested: number;
    uploads_today: number;
    pending_uploads: number;
    remaining_uploads: number;
    daily_upload_limit: number;
    quota_source?: string;
    is_estimate?: boolean;
    exceeds_daily_limit: boolean;
    warning: string | null;
  };
}

export interface BatchPreviewResponse {
  name: string | null;
  timezone: string;
  total_items: number;
  items: Array<{
    id: string;
    clip_id: string;
    clip_filename: string;
    clip_duration: number;
    clip_hook_title: string | null;
    social_account_id: string;
    expected_channel_id: string;
    channel_title: string;
    channel_handle: string | null;
    category_id: string | null;
    category_name: string | null;
    title: string;
    description: string;
    tags: string[];
    privacy_status: YoutubePrivacyStatus;
    notify_subscribers: boolean;
    publish_mode: YoutubePublishMode;
    scheduled_at_iso: string | null;
    scheduled_local_date: string | null;
    scheduled_local_time: string;
    display_timezone: string;
  }>;
  quota_estimate: NonNullable<YoutubePublicationBatch["quota_estimate"]>;
}

export interface PendingChannelSelection {
  id: string;
  channels: Array<{
    channel_id: string;
    title: string;
    custom_url?: string | null;
    thumbnail_url?: string | null;
  }>;
  return_to: string;
}

export const STATUS_META: Record<
  YoutubePublicationStatus,
  { label: string; tone: "neutral" | "active" | "success" | "warning" | "danger" }
> = {
  draft: { label: "Draft", tone: "neutral" },
  queued: { label: "Queued", tone: "active" },
  uploading: { label: "Uploading", tone: "active" },
  uploaded: { label: "Uploaded", tone: "active" },
  processing: { label: "Processing on YouTube", tone: "active" },
  scheduled: { label: "Scheduled", tone: "success" },
  publishing: { label: "Publishing", tone: "active" },
  published: { label: "Published", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  paused: { label: "Paused", tone: "warning" },
  cancelled: { label: "Cancelled", tone: "neutral" },
  connection_expired: { label: "Connection Expired", tone: "danger" },
  needs_attention: { label: "Needs Attention", tone: "warning" },
};

export const STANDARD_YOUTUBE_CATEGORIES: YoutubeCategory[] = [
  { id: "20", title: "Gaming", assignable: true, region_code: "IN" },
  { id: "22", title: "People & Blogs", assignable: true, region_code: "IN" },
  { id: "24", title: "Entertainment", assignable: true, region_code: "IN" },
  { id: "23", title: "Comedy", assignable: true, region_code: "IN" },
  { id: "27", title: "Education", assignable: true, region_code: "IN" },
  { id: "10", title: "Music", assignable: true, region_code: "IN" },
  { id: "1", title: "Film & Animation", assignable: true, region_code: "IN" },
  { id: "28", title: "Science & Technology", assignable: true, region_code: "IN" },
  { id: "17", title: "Sports", assignable: true, region_code: "IN" },
  { id: "26", title: "Howto & Style", assignable: true, region_code: "IN" },
  { id: "25", title: "News & Politics", assignable: true, region_code: "IN" },
  { id: "15", title: "Pets & Animals", assignable: true, region_code: "IN" },
  { id: "19", title: "Travel & Events", assignable: true, region_code: "IN" },
  { id: "2", title: "Autos & Vehicles", assignable: true, region_code: "IN" },
  { id: "29", title: "Nonprofits & Activism", assignable: true, region_code: "IN" },
];

export const YOUTUBE_LANGUAGES = [
  { code: "en", label: "English" },
  { code: "hi", label: "Hindi" },
  { code: "es", label: "Spanish" },
  { code: "fr", label: "French" },
  { code: "de", label: "German" },
  { code: "pt", label: "Portuguese" },
  { code: "ja", label: "Japanese" },
  { code: "ko", label: "Korean" },
  { code: "ar", label: "Arabic" },
  { code: "id", label: "Indonesian" },
  { code: "ru", label: "Russian" },
  { code: "it", label: "Italian" },
  { code: "tr", label: "Turkish" },
  { code: "ta", label: "Tamil" },
  { code: "te", label: "Telugu" },
  { code: "bn", label: "Bengali" },
  { code: "mr", label: "Marathi" },
  { code: "pa", label: "Punjabi" },
  { code: "zh", label: "Chinese" },
] as const;

export function buildSrtFromTranscript(text: string, durationSeconds: number): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const total = Math.max(1, durationSeconds || 15);
  const words = clean.split(" ");
  const chunks: string[] = [];
  for (let i = 0; i < words.length; i += 8) {
    chunks.push(words.slice(i, i + 8).join(" "));
  }
  const step = total / Math.max(1, chunks.length);
  const fmt = (sec: number) => {
    const msTotal = Math.max(0, Math.round(sec * 1000));
    const hrs = Math.floor(msTotal / 3_600_000);
    const mins = Math.floor((msTotal % 3_600_000) / 60_000);
    const secs = Math.floor((msTotal % 60_000) / 1000);
    const ms = msTotal % 1000;
    const p = (n: number, len = 2) => String(n).padStart(len, "0");
    return `${p(hrs)}:${p(mins)}:${p(secs)},${p(ms, 3)}`;
  };
  return chunks
    .map((chunk, idx) => {
      const start = idx * step;
      const end = Math.max(start + 0.5, Math.min(total, (idx + 1) * step));
      return `${idx + 1}\n${fmt(start)} --> ${fmt(end)}\n${chunk}`;
    })
    .join("\n\n")
    .concat("\n");
}

export const INTERVAL_PRESETS = [
  { label: "1 hour", minutes: 60 },
  { label: "2 hours", minutes: 120 },
  { label: "3 hours", minutes: 180 },
  { label: "4 hours", minutes: 240 },
  { label: "6 hours", minutes: 360 },
] as const;

export const COMMON_TIMEZONES = [
  "Asia/Kolkata",
  "UTC",
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Europe/London",
  "Europe/Berlin",
  "Asia/Dubai",
  "Asia/Singapore",
  "Asia/Tokyo",
  "Australia/Sydney",
] as const;

export function formatInTimezone(iso: string | null | undefined, tz: string): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: tz || "Asia/Kolkata",
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

export function defaultStartDateTimeLocal(tz: string): string {
  const future = new Date(Date.now() + 60 * 60 * 1000);
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz || "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(future);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
    const hh = get("hour") === "24" ? "00" : get("hour");
    return `${get("year")}-${get("month")}-${get("day")}T${hh}:${get("minute")}`;
  } catch {
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${future.getFullYear()}-${pad(future.getMonth() + 1)}-${pad(future.getDate())}T${pad(future.getHours())}:${pad(future.getMinutes())}`;
  }
}

export async function ytApi<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/api/integrations/youtube${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers ?? {}),
    },
    cache: "no-store",
  });
  const payload = (await response.json().catch(() => ({}))) as { detail?: string } & T;
  if (!response.ok) {
    throw new Error(
      typeof payload?.detail === "string"
        ? payload.detail
        : `YouTube Publishing request failed (${response.status})`,
    );
  }
  return payload;
}

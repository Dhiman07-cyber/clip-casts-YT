import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TooltipProvider } from "@/components/ui/tooltip";
import { PublishingCenter } from "./publishing-center";

const replace = vi.fn();
let currentSearch = "";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(currentSearch),
}));

vi.mock("@/lib/auth-client", () => ({
  useSession: () => ({
    data: { user: { id: "user-1", email: "creator@example.com", name: "Creator" } },
    isPending: false,
  }),
}));

vi.mock("@/components/app/clip-cover", () => ({
  ClipCover: () => <div data-testid="clip-cover" />,
}));

const MOCK_CHANNELS = [
  {
    id: "acc-gaming",
    user_id: "user-1",
    team_id: null,
    provider: "youtube" as const,
    channel_id: "UC_GAMING",
    channel_title: "Gaming Channel",
    custom_url: "@gaming",
    thumbnail_url: null,
    account_label: "gaming@example.com",
    token_expires_at: null,
    scopes: "https://www.googleapis.com/auth/youtube.upload",
    status: "active" as const,
    last_error: null,
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    last_refreshed_at: "2026-12-12T00:00:00Z",
    last_verified_at: "2026-12-12T00:00:00Z",
    preferences: {
      default_category_id: "20",
      default_category_name: "Gaming",
      default_region_code: "IN",
      default_privacy_status: "private" as const,
      default_timezone: "Asia/Kolkata",
      default_scheduling_mode: "daily_window" as const,
      default_interval_minutes: 120,
      default_window_start: "08:00",
      default_window_end: "22:00",
      default_max_uploads_per_day: null,
      notify_subscribers: true,
    },
  },
  {
    id: "acc-ent",
    user_id: "user-1",
    team_id: null,
    provider: "youtube" as const,
    channel_id: "UC_ENT",
    channel_title: "Entertainment Channel",
    custom_url: "@ent",
    thumbnail_url: null,
    account_label: null,
    token_expires_at: null,
    scopes: "https://www.googleapis.com/auth/youtube.upload",
    status: "active" as const,
    last_error: null,
    created_at: "2026-12-10T00:00:00Z",
    updated_at: "2026-12-10T00:00:00Z",
    last_refreshed_at: "2026-12-12T00:00:00Z",
    last_verified_at: "2026-12-12T00:00:00Z",
    preferences: {
      default_category_id: "24",
      default_category_name: "Entertainment",
      default_region_code: "IN",
      default_privacy_status: "private" as const,
      default_timezone: "Asia/Kolkata",
      default_scheduling_mode: "daily_window" as const,
      default_interval_minutes: 180,
      default_window_start: "08:00",
      default_window_end: "22:00",
      default_max_uploads_per_day: null,
      notify_subscribers: true,
    },
  },
];

const MOCK_CLIPS = [
  {
    id: "clip-1",
    task_id: "task-1",
    filename: "clip_1.mp4",
    file_path: "/app/clips/clip_1.mp4",
    start_time: "00:00:10",
    end_time: "00:00:45",
    duration: 35,
    text: "First clip transcript",
    relevance_score: 0.9,
    clip_order: 1,
    virality_score: 92,
    hook_type: "question",
    hook_title: "Clutch Finish",
    created_at: "2026-12-12T08:00:00Z",
    task_status: "completed",
    source_title: "Live Stream VOD",
    source_type: "youtube",
    youtube_status_counts: { scheduled: 0, published: 0, in_progress: 0, failed: 0 },
  },
  {
    id: "clip-2",
    task_id: "task-1",
    filename: "clip_2.mp4",
    file_path: "/app/clips/clip_2.mp4",
    start_time: "00:02:10",
    end_time: "00:02:40",
    duration: 30,
    text: "Second clip transcript",
    relevance_score: 0.85,
    clip_order: 2,
    virality_score: 88,
    hook_type: "story",
    hook_title: "Funny Reaction",
    created_at: "2026-12-12T08:05:00Z",
    task_status: "completed",
    source_title: "Live Stream VOD",
    source_type: "youtube",
    youtube_status_counts: { scheduled: 0, published: 0, in_progress: 0, failed: 0 },
  },
];

const MOCK_CATEGORIES = [
  { id: "24", title: "Entertainment", assignable: true, region_code: "IN" },
  { id: "20", title: "Gaming", assignable: true, region_code: "IN" },
  { id: "22", title: "People & Blogs", assignable: true, region_code: "IN" },
];

describe("PublishingCenter", () => {
  beforeEach(() => {
    currentSearch = "";
    replace.mockReset();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads channels, ready clips, categories, creates a draft batch preview, and confirms it", async () => {
    let confirmed = false;
    const draftBatch = {
      id: "batch-1",
      name: "Weekend Drop",
      status: "draft",
      timezone: "Asia/Kolkata",
      total_items: 4,
      confirmed_at: null,
      created_at: "2026-12-12T10:00:00Z",
      updated_at: "2026-12-12T10:00:00Z",
      quota_estimate: {
        uploads_requested: 4,
        uploads_today: 2,
        pending_uploads: 0,
        remaining_uploads: 98,
        daily_upload_limit: 100,
        exceeds_daily_limit: false,
        warning: null,
      },
      items: [
        {
          id: "item-1",
          batch_id: "batch-1",
          task_id: "task-1",
          clip_id: "clip-1",
          social_account_id: "acc-gaming",
          expected_channel_id: "UC_GAMING",
          idempotency_key: "ytpub:item-1",
          status: confirmed ? "queued" : "draft",
          category_id: "20",
          category_name: "Gaming",
          title: "Clutch Finish",
          description: "First clip transcript",
          tags: ["Shorts"],
          privacy_status: "private",
          notify_subscribers: true,
          publish_mode: "scheduled",
          scheduled_at: "2026-12-14T02:30:00Z",
          display_timezone: "Asia/Kolkata",
          slot_order: 0,
          has_resumable_session: false,
          bytes_uploaded: 0,
          total_bytes: null,
          upload_progress: 0,
          youtube_video_id: null,
          youtube_video_url: null,
          youtube_processing_status: null,
          youtube_confirmed_publish_at: null,
          attempt_count: 0,
          next_retry_at: null,
          last_error: null,
          published_at: null,
          created_at: "2026-12-12T10:00:00Z",
          updated_at: "2026-12-12T10:00:00Z",
          channel: { title: "Gaming Channel", handle: "@gaming", avatar_url: null, status: "active" },
          clip: { filename: "clip_1.mp4", duration: 35, hook_title: "Clutch Finish", task_status: "completed" },
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        return Response.json({
          oauth_configured: true,
          encryption_configured: true,
          redirect_uri: "http://localhost:8000/api/integrations/youtube/oauth/callback",
          default_region: "IN",
          default_timezone: "Asia/Kolkata",
          daily_upload_quota: 100,
          upload_concurrency: 2,
        });
      }
      if (url.endsWith("/channels")) return Response.json({ channels: MOCK_CHANNELS, total: 2 });
      if (url.endsWith("/ready-clips")) return Response.json({ clips: MOCK_CLIPS, total: 2 });
      if (url.includes("/categories")) {
        return Response.json({ region_code: "IN", categories: MOCK_CATEGORIES, source: "cache" });
      }
      if (url.endsWith("/quota")) {
        return Response.json({
          quota_date_pacific: "2026-12-12",
          daily_upload_limit: 100,
          uploads_today: 2,
          pending_uploads: 0,
          remaining_uploads: 98,
          estimated_units_today: 3200,
          updated_at: null,
        });
      }
      if (url.endsWith("/batches") && init?.method === "POST") {
        return Response.json({ batch: draftBatch });
      }
      if (url.endsWith("/batches/batch-1/confirm") && init?.method === "POST") {
        confirmed = true;
        return Response.json({ batch: { ...draftBatch, status: "active" } });
      }
      if (url.endsWith("/batches")) return Response.json({ batches: [] });
      if (url.endsWith("/items")) return Response.json({ items: [] });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<PublishingCenter />, { wrapper: TooltipProvider });

    expect(await screen.findByText("YouTube Publishing Center")).toBeInTheDocument();
    expect(await screen.findByText("Live Stream VOD")).toBeInTheDocument();
    expect(screen.getByText(/Daily Quota:/)).toBeInTheDocument();

    // Expand the folder to confirm individual clip visibility, then select all clips and channels
    fireEvent.click(screen.getByRole("button", { name: /^Clips$/ }));
    expect(await screen.findByText("Clutch Finish")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Select All \(2\)/ }));
    fireEvent.click(screen.getByRole("button", { name: /Select All Channels \(2\)/ }));

    // Preview schedule (2 clips x 2 channels = 4 individual uploads)
    fireEvent.click(screen.getByRole("button", { name: /Preview Schedule \(4\)/ }));
    expect(await screen.findByText(/Review & Confirm Batch/)).toBeInTheDocument();

    // Confirm batch
    fireEvent.click(screen.getByRole("button", { name: /Confirm Batch/ }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/integrations/youtube/batches/batch-1/confirm",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  }, 15000);

  it("shows failed uploads and lets the user retry", async () => {
    const failedItem = {
      id: "item-fail-1",
      batch_id: "batch-1",
      task_id: "task-1",
      clip_id: "clip-1",
      social_account_id: "acc-gaming",
      expected_channel_id: "UC_GAMING",
      idempotency_key: "ytpub:item-fail-1",
      status: "failed",
      category_id: "20",
      category_name: "Gaming",
      title: "Failed Short",
      description: "Desc",
      tags: ["Shorts"],
      privacy_status: "private",
      notify_subscribers: true,
      publish_mode: "scheduled",
      scheduled_at: "2026-12-14T02:30:00Z",
      display_timezone: "Asia/Kolkata",
      slot_order: 0,
      has_resumable_session: false,
      bytes_uploaded: 0,
      total_bytes: null,
      upload_progress: 0,
      youtube_video_id: null,
      youtube_video_url: null,
      youtube_processing_status: null,
      youtube_confirmed_publish_at: null,
      attempt_count: 5,
      next_retry_at: null,
      last_error: "Network timeout",
      published_at: null,
      created_at: "2026-12-12T10:00:00Z",
      updated_at: "2026-12-12T10:00:00Z",
      channel: { title: "Gaming Channel", handle: "@gaming", avatar_url: null, status: "active" },
      clip: { filename: "clip_1.mp4", duration: 35, hook_title: "Failed Short", task_status: "completed" },
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        return Response.json({
          oauth_configured: true,
          encryption_configured: true,
          redirect_uri: "http://localhost:8000/api/integrations/youtube/oauth/callback",
          default_region: "IN",
          default_timezone: "Asia/Kolkata",
          daily_upload_quota: 100,
          upload_concurrency: 2,
        });
      }
      if (url.endsWith("/channels")) return Response.json({ channels: MOCK_CHANNELS });
      if (url.endsWith("/ready-clips")) return Response.json({ clips: MOCK_CLIPS });
      if (url.includes("/categories")) return Response.json({ region_code: "IN", categories: MOCK_CATEGORIES });
      if (url.endsWith("/quota")) {
        return Response.json({
          quota_date_pacific: "2026-12-12",
          daily_upload_limit: 100,
          uploads_today: 0,
          pending_uploads: 0,
          remaining_uploads: 100,
          estimated_units_today: 0,
          updated_at: null,
        });
      }
      if (url.endsWith("/items/item-fail-1/retry") && init?.method === "POST") {
        return Response.json({ item: { ...failedItem, status: "queued", last_error: null } });
      }
      if (url.endsWith("/items")) return Response.json({ items: [failedItem] });
      if (url.endsWith("/batches")) return Response.json({ batches: [] });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    currentSearch = "tab=failed";
    render(<PublishingCenter />, { wrapper: TooltipProvider });

    expect(await screen.findByText("Failed Short")).toBeInTheDocument();
    expect(screen.getByText("Network timeout")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/integrations/youtube/items/item-fail-1/retry",
        expect.objectContaining({ method: "POST" }),
      ),
    );
  }, 15000);

  it("excludes published and scheduled items from Queue & Drafts and omits scheduled clips from Ready Folders", async () => {
    const publishedItem = {
      id: "item-history-1",
      batch_id: "batch-1",
      task_id: "task-1",
      clip_id: "clip-1",
      social_account_id: "acc-gaming",
      expected_channel_id: "UC_GAMING",
      idempotency_key: "ytpub:item-history-1",
      status: "published",
      category_id: "20",
      category_name: "Gaming",
      title: "Published History Short",
      description: "Desc",
      tags: ["Shorts"],
      privacy_status: "private",
      notify_subscribers: true,
      publish_mode: "scheduled",
      scheduled_at: "2026-12-14T02:30:00Z",
      display_timezone: "Asia/Kolkata",
      slot_order: 0,
      has_resumable_session: false,
      bytes_uploaded: 100,
      total_bytes: 100,
      upload_progress: 100,
      youtube_video_id: "vid-history-1",
      youtube_video_url: "https://www.youtube.com/shorts/vid-history-1",
      youtube_processing_status: "succeeded",
      youtube_confirmed_publish_at: "2026-12-14T02:30:00Z",
      attempt_count: 1,
      next_retry_at: null,
      last_error: null,
      published_at: "2026-12-14T02:30:00Z",
      created_at: "2026-12-12T10:00:00Z",
      updated_at: "2026-12-14T02:30:00Z",
      channel: { title: "Gaming Channel", handle: "@gaming", avatar_url: null, status: "active" },
      clip: { filename: "clip_1.mp4", duration: 35, hook_title: "Published History Short", task_status: "completed" },
    };
    const scheduledFutureItem = {
      ...publishedItem,
      id: "item-scheduled-future",
      title: "Future Scheduled Short",
      status: "scheduled",
      publish_mode: "scheduled",
      scheduled_at: "2026-12-20T02:30:00Z",
      youtube_video_id: "vid-scheduled-future",
      youtube_video_url: "https://www.youtube.com/shorts/vid-scheduled-future",
      published_at: null,
    };
    const queuedItem = {
      ...publishedItem,
      id: "item-queued-1",
      title: "Queued Short",
      status: "queued",
      youtube_video_id: null,
      youtube_video_url: null,
      published_at: null,
    };
    const clipsWithOneScheduled = [
      MOCK_CLIPS[0],
      { ...MOCK_CLIPS[1], youtube_status_counts: { scheduled: 1, published: 0, in_progress: 0, failed: 0 } },
    ];
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        return Response.json({
          oauth_configured: true,
          encryption_configured: true,
          redirect_uri: "http://localhost:8000/api/integrations/youtube/oauth/callback",
          default_region: "IN",
          default_timezone: "Asia/Kolkata",
          daily_upload_quota: 100,
          upload_concurrency: 2,
        });
      }
      if (url.endsWith("/channels")) return Response.json({ channels: MOCK_CHANNELS });
      if (url.endsWith("/ready-clips")) return Response.json({ clips: clipsWithOneScheduled });
      if (url.includes("/categories")) return Response.json({ region_code: "IN", categories: MOCK_CATEGORIES });
      if (url.endsWith("/quota")) {
        return Response.json({
          quota_date_pacific: "2026-12-15",
          daily_upload_limit: 100,
          uploads_today: 0,
          pending_uploads: 0,
          remaining_uploads: 100,
          estimated_units_today: 0,
          updated_at: null,
        });
      }
      if (url.endsWith("/items")) {
        return Response.json({ items: [publishedItem, scheduledFutureItem, queuedItem] });
      }
      if (url.endsWith("/batches")) return Response.json({ batches: [] });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<PublishingCenter />, { wrapper: TooltipProvider });
    expect(await screen.findByText(/Ready Clip Folders \(1\)/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Select All \(1\)/ })).toBeInTheDocument();

    const queueTab = screen.getByRole("tab", { name: /Queue & Drafts/ });
    fireEvent.mouseDown(queueTab);
    fireEvent.click(queueTab);
    expect(await screen.findByText("Queued Short")).toBeInTheDocument();
    expect(screen.queryByText("Published History Short")).not.toBeInTheDocument();
    expect(screen.queryByText("Future Scheduled Short")).not.toBeInTheDocument();
  }, 15000);

  it("supports inline title, description, category, language, subtitles, channel splitting, and 1-click scheduling", async () => {
    let postedBatchBody = null as Record<string, unknown> | null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/status")) {
        return Response.json({
          oauth_configured: true,
          encryption_configured: true,
          redirect_uri: "http://localhost:8000/api/integrations/youtube/oauth/callback",
          default_region: "IN",
          default_timezone: "Asia/Kolkata",
          daily_upload_quota: 100,
          upload_concurrency: 2,
        });
      }
      if (url.endsWith("/channels")) return Response.json({ channels: MOCK_CHANNELS, total: 2 });
      if (url.endsWith("/ready-clips")) return Response.json({ clips: MOCK_CLIPS, total: 2 });
      if (url.includes("/categories")) {
        return Response.json({ region_code: "IN", categories: MOCK_CATEGORIES, source: "cache" });
      }
      if (url.endsWith("/quota")) {
        return Response.json({
          quota_date_pacific: "2026-12-12",
          daily_upload_limit: 100,
          uploads_today: 0,
          pending_uploads: 0,
          remaining_uploads: 100,
          estimated_units_today: 0,
          updated_at: null,
        });
      }
      if (url.endsWith("/batches") && init?.method === "POST") {
        postedBatchBody = JSON.parse(String(init.body));
        return Response.json({
          batch: { id: "batch-fast", status: "active", items: [] },
        });
      }
      if (url.endsWith("/batches")) return Response.json({ batches: [] });
      if (url.endsWith("/items")) return Response.json({ items: [] });
      return Response.json({});
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<PublishingCenter />, { wrapper: TooltipProvider });
    expect(await screen.findByText("Live Stream VOD")).toBeInTheDocument();

    // Select both clips and split evenly across the 2 channels
    fireEvent.click(screen.getByRole("button", { name: /Select All \(2\)/ }));
    fireEvent.click(screen.getByRole("button", { name: /Split Evenly/ }));

    // Edit first video title, description, category, language, and enable subtitles
    const titleInput = screen.getByDisplayValue("Clutch Finish");
    fireEvent.change(titleInput, { target: { value: "Edited Gaming Clutch" } });

    const descInput = screen.getByDisplayValue(/First clip transcript/);
    fireEvent.change(descInput, { target: { value: "Custom edited description #Shorts" } });

    const batchCatSelect = screen.getByLabelText("Default Category (Apply to All)");
    fireEvent.change(batchCatSelect, { target: { value: "20" } });

    const batchLangSelect = screen.getByLabelText("Default Video Language");
    fireEvent.change(batchLangSelect, { target: { value: "hi" } });

    const subtitleToggles = screen.getAllByRole("switch", { name: /Subtitles \(CC\)/ });
    fireEvent.click(subtitleToggles[0]);

    // 1-click schedule button
    fireEvent.click(screen.getByRole("button", { name: /Schedule 2 Uploads/ }));
    await waitFor(() => expect(postedBatchBody).not.toBeNull());

    expect(postedBatchBody?.confirm).toBe(true);
    const assignments = postedBatchBody?.assignments as Array<Record<string, unknown>>;
    expect(assignments).toHaveLength(2);
    expect(assignments[0].social_account_id).toBe("acc-gaming");
    expect(assignments[1].social_account_id).toBe("acc-ent");
    expect(assignments[0].title).toBe("Edited Gaming Clutch");
    expect(assignments[0].description).toBe("Custom edited description #Shorts");
    expect(assignments[0].category_id).toBe("20");
    expect(assignments[0].language).toBe("hi");
    expect(String(assignments[0].subtitle_content)).toContain("First clip transcript");
  }, 15000);
});

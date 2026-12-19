"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Loader2,
  Plus,
  RefreshCw,
  Send,
  Youtube,
} from "lucide-react";

import { DataFetchingLoader } from "@/components/app/page-state";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSession } from "@/lib/auth-client";
import { cn } from "@/lib/utils";
import {
  STANDARD_YOUTUBE_CATEGORIES,
  type ReadyClip,
  type YoutubeCategory,
  type YoutubeChannel,
  type YoutubeIntegrationStatus,
  type YoutubePublicationBatch,
  type YoutubePublicationItem,
  type YoutubeQuotaStatus,
  ytApi,
} from "@/lib/youtube-publishing";
import { BatchBuilder } from "./batch-builder";
import { ChannelsManager } from "./channels-manager";
import { PublicationsBoard } from "./publications-board";

type PublishingTab = "channels" | "batch" | "activity";
type ActivityFilter = "draft" | "queue" | "failed";

const TAB_STORAGE_KEY = "clipscast:publishing-tab";

interface PublishingDashboardData {
  status: YoutubeIntegrationStatus;
  channels: YoutubeChannel[];
  clips: ReadyClip[];
  items: YoutubePublicationItem[];
  batches: YoutubePublicationBatch[];
  quota: YoutubeQuotaStatus;
}

interface ConnectionConfirmation {
  channelTitle: string;
  channelId: string;
  captionScope?: string | null;
}

function resolveTabFromParam(value: string | null): {
  tab: PublishingTab;
  activityFilter?: ActivityFilter;
} | null {
  if (value === "channels") return { tab: "channels" };
  if (value === "batch") return { tab: "batch" };
  if (value === "activity") return { tab: "activity" };
  if (value === "draft" || value === "queue" || value === "failed") {
    return { tab: "activity", activityFilter: value };
  }
  return null;
}

function PublishingCenterInner() {
  const { data: session, isPending: sessionPending } = useSession();
  const router = useRouter();
  const searchParams = useSearchParams();
  const queryClient = useQueryClient();

  const [tab, setTab] = useState<PublishingTab>(() => {
    const resolved = resolveTabFromParam(searchParams.get("tab"));
    if (resolved) return resolved.tab;
    if (typeof window !== "undefined") {
      try {
        const stored = resolveTabFromParam(window.localStorage.getItem(TAB_STORAGE_KEY));
        if (stored) return stored.tab;
      } catch {
        // Ignore storage errors.
      }
    }
    return "batch";
  });
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>(() => {
    const resolved = resolveTabFromParam(searchParams.get("tab"));
    return resolved?.activityFilter ?? "queue";
  });

  const [manualError, setManualError] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<ConnectionConfirmation | null>(null);
  const [pendingSelectionId, setPendingSelectionId] = useState<string | null>(null);
  const [categories, setCategories] = useState<YoutubeCategory[]>(STANDARD_YOUTUBE_CATEGORIES);
  const [categoriesRegion, setCategoriesRegion] = useState("IN");
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isConnectingChannel, setIsConnectingChannel] = useState(false);

  const selectTab = useCallback((next: PublishingTab, nextFilter?: ActivityFilter) => {
    setTab(next);
    if (nextFilter) setActivityFilter(nextFilter);
    try {
      window.localStorage.setItem(TAB_STORAGE_KEY, next);
    } catch {
      // Ignore storage errors.
    }
  }, []);

  useEffect(() => {
    const resolved = resolveTabFromParam(searchParams.get("tab"));
    if (resolved) {
      selectTab(resolved.tab, resolved.activityFilter);
    }
    const connected = searchParams.get("connected");
    const channelTitle = searchParams.get("channel_title") || "";
    const channelId = searchParams.get("channel_id") || "";
    const captionScope = searchParams.get("caption_scope");
    const oauthError = searchParams.get("oauth_error");
    const selectChannel = searchParams.get("select_channel");
    if (connected === "youtube") {
      setManualError(null);
      setConfirmation({ channelTitle, channelId, captionScope });
      selectTab("channels");
      router.replace("/publishing?tab=channels");
    } else if (oauthError) {
      setConfirmation(null);
      setManualError(oauthError);
      selectTab("channels");
      router.replace("/publishing?tab=channels");
    } else if (selectChannel) {
      setPendingSelectionId(selectChannel);
      selectTab("channels");
      router.replace("/publishing?tab=channels");
    }
  }, [searchParams, router, selectTab]);

  const userId = session?.user?.id;
  const queryKey = useMemo(() => ["youtube-publishing", userId ?? ""] as const, [userId]);

  const dashboardQuery = useQuery<PublishingDashboardData>({
    queryKey,
    enabled: Boolean(userId),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
    queryFn: async () => {
      const [status, channelsRes, clipsRes, itemsRes, batchesRes, quota] = await Promise.all([
        ytApi<YoutubeIntegrationStatus>("/status"),
        ytApi<{ channels: YoutubeChannel[] }>("/channels"),
        ytApi<{ clips: ReadyClip[] }>("/ready-clips"),
        ytApi<{ items: YoutubePublicationItem[] }>("/items"),
        ytApi<{ batches: YoutubePublicationBatch[] }>("/batches"),
        ytApi<YoutubeQuotaStatus>("/quota"),
      ]);
      return {
        status,
        channels: channelsRes.channels ?? [],
        clips: clipsRes.clips ?? [],
        items: itemsRes.items ?? [],
        batches: batchesRes.batches ?? [],
        quota,
      };
    },
    refetchInterval: (query) => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return false;
      const active = query.state.data?.items.some((i) =>
        ["queued", "uploading", "processing", "publishing"].includes(i.status),
      );
      return active ? 5000 : false;
    },
  });

  const data = dashboardQuery.data;
  const integrationStatus = data?.status ?? null;
  const channels = useMemo(() => data?.channels ?? [], [data?.channels]);
  const allClips = useMemo(() => data?.clips ?? [], [data?.clips]);
  // Exclude clips that are already published or scheduled on YouTube.
  const readyUnscheduledClips = useMemo(
    () =>
      allClips.filter(
        (c) =>
          (c.youtube_status_counts?.published ?? 0) === 0 &&
          (c.youtube_status_counts?.scheduled ?? 0) === 0,
      ),
    [allClips],
  );
  const items = useMemo(() => data?.items ?? [], [data?.items]);
  const quota = data?.quota ?? null;

  const loadCategories = useCallback(async (regionCode = "IN", refresh = false) => {
    try {
      const res = await ytApi<{ region_code: string; categories: YoutubeCategory[] }>(
        `/categories?regionCode=${encodeURIComponent(regionCode)}&refresh=${refresh ? "true" : "false"}`,
      );
      if (res.categories?.length) {
        setCategories(res.categories);
      }
      setCategoriesRegion(res.region_code || regionCode);
    } catch {
      // Keep standard YouTube categories fallback.
    }
  }, []);

  const defaultRegion = integrationStatus?.default_region || "IN";
  useEffect(() => {
    if (!userId || !integrationStatus) return;
    void loadCategories(defaultRegion, false);
  }, [userId, integrationStatus, defaultRegion, loadCategories]);

  const refreshAll = useCallback(async () => {
    if (!userId) return;
    setManualError(null);
    setIsRefreshing(true);
    try {
      await queryClient.invalidateQueries({ queryKey });
      await dashboardQuery.refetch();
      await loadCategories(defaultRegion, false);
    } finally {
      setIsRefreshing(false);
    }
  }, [userId, queryClient, queryKey, dashboardQuery, loadCategories, defaultRegion]);

  const startQuickConnect = useCallback(async () => {
    setManualError(null);
    setIsConnectingChannel(true);
    try {
      const data = await ytApi<{ authorize_url: string }>("/oauth/start", {
        method: "POST",
        body: JSON.stringify({
          mode: "connect",
          return_to: "/publishing?tab=channels",
        }),
      });
      window.location.href = data.authorize_url;
    } catch (err) {
      setManualError(
        err instanceof Error ? err.message : "Failed to start YouTube OAuth flow",
      );
      setIsConnectingChannel(false);
    }
  }, []);

  // Only expose Drafts, Active Queue, and Failed/Needs Attention in Publishing Center (published & scheduled live in Analytics).
  const draftItems = useMemo(
    () => items.filter((i) => i.status === "draft"),
    [items],
  );
  const queueItems = useMemo(
    () =>
      items.filter((i) =>
        ["queued", "uploading", "uploaded", "processing", "publishing", "paused"].includes(i.status),
      ),
    [items],
  );
  const failedItems = useMemo(
    () =>
      items.filter((i) =>
        ["failed", "needs_attention", "connection_expired"].includes(i.status),
      ),
    [items],
  );

  const effectiveActivityFilter: ActivityFilter =
    activityFilter === "queue" && queueItems.length === 0 && !searchParams.get("tab")
      ? draftItems.length > 0
        ? "draft"
        : failedItems.length > 0
          ? "failed"
          : "queue"
      : activityFilter;

  const queryError =
    !data && dashboardQuery.error instanceof Error ? dashboardQuery.error.message : null;
  const error = manualError ?? queryError;
  const isInitialLoading = sessionPending || (Boolean(userId) && dashboardQuery.isPending && !data);
  const initialTaskId = searchParams.get("taskId");

  if (!sessionPending && !session?.user) {
    return (
      <main className="mx-auto max-w-md px-4 py-24 text-center">
        <h1 className="font-display text-2xl font-bold leading-snug">YouTube Publishing Center</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Sign in to connect your YouTube channels and schedule videos.
        </p>
        <Button asChild className="mt-5 bg-brand text-brand-foreground hover:bg-brand/90">
          <Link href="/sign-in?next=%2Fpublishing">Sign In</Link>
        </Button>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-7xl space-y-6 px-4 pb-20 pt-8 sm:px-8 md:pt-10 animate-rise">
      {/* Studio Header */}
      <header className="flex flex-wrap items-end justify-between gap-4 border-b border-border/60 pb-6">
        <div className="space-y-1.5">
          <div className="inline-flex items-center gap-1.5 rounded-full border border-brand/25 bg-brand/8 px-2.5 py-0.5 text-[11px] font-semibold text-brand">
            <Youtube className="size-3.5" aria-hidden />
            Distribution Studio
          </div>
          <h1 className="font-display text-2xl font-bold leading-snug tracking-tight sm:text-3xl py-0.5">
            YouTube Publishing Center
          </h1>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Batch schedule ready clip folders or upload videos across your channels in {integrationStatus?.default_timezone || "Asia/Kolkata"}.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2" aria-live="polite">
          {quota && (
            <Badge
              variant="outline"
              className="rounded-lg border-border/70 bg-background/80 px-3 py-1.5 text-xs font-normal tabular-nums"
              title={
                quota.quota_note ||
                "App-tracked estimate against the configured Google Cloud project upload allowance."
              }
            >
              Daily Quota: <strong className="mx-1 text-foreground">{quota.uploads_today}</strong> /{" "}
              {quota.daily_upload_limit} · {quota.remaining_uploads} left
            </Badge>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-9 rounded-lg"
            onClick={() => void refreshAll()}
            disabled={isRefreshing || isInitialLoading}
          >
            <RefreshCw className={cn("size-3.5", isRefreshing && "animate-spin")} />
            Refresh
          </Button>
        </div>
      </header>

      {/* Quick Connected Channels Strip */}
      {!isInitialLoading && (
        <section
          aria-label="Connected publishing channels"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/70 bg-card/80 px-4 py-3 shadow-2xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Channels</span>
            {channels.length === 0 ? (
              <span className="text-xs text-muted-foreground">No channels connected yet</span>
            ) : (
              channels.map((ch) => (
                <button
                  key={ch.id}
                  type="button"
                  onClick={() => selectTab("channels")}
                  className="inline-flex items-center gap-2 rounded-full border border-border/70 bg-background px-3 py-1 text-xs font-medium transition-colors hover:border-brand/40 hover:bg-brand/5"
                >
                  <span
                    aria-hidden
                    className={cn(
                      "size-2 rounded-full",
                      ch.status === "active" ? "bg-emerald-500" : "bg-amber-500",
                    )}
                  />
                  <Avatar className="size-4">
                    <AvatarImage src={ch.thumbnail_url ?? undefined} alt="" />
                    <AvatarFallback className="text-[9px]">
                      {(ch.channel_title || "YT").slice(0, 2).toUpperCase()}
                    </AvatarFallback>
                  </Avatar>
                  <span>{ch.channel_title || ch.channel_id}</span>
                  {ch.preferences.default_category_name && (
                    <span className="text-muted-foreground">
                      · {ch.preferences.default_category_name}
                    </span>
                  )}
                </button>
              ))
            )}
          </div>
          <Button
            type="button"
            size="sm"
            className="bg-brand text-brand-foreground hover:bg-brand/90"
            disabled={isConnectingChannel || (integrationStatus !== null && (!integrationStatus.oauth_configured || !integrationStatus.encryption_configured))}
            onClick={() => void startQuickConnect()}
          >
            {isConnectingChannel ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Plus className="size-3.5" />
            )}
            {channels.length === 0 ? "Connect Channel" : "Connect Another Channel"}
          </Button>
        </section>
      )}

      {/* Connection confirmation banner */}
      {confirmation && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3.5 animate-rise">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-emerald-600 dark:text-emerald-400" />
            <div>
              <p className="text-sm font-semibold">
                {confirmation.channelTitle
                  ? `Connected YouTube channel "${confirmation.channelTitle}"`
                  : "Connected YouTube channel"}
              </p>
              <p className="text-xs text-muted-foreground">
                Verified via Google OAuth 2.0 and saved securely
                {confirmation.channelId ? ` · Channel ID: ${confirmation.channelId}` : ""}
                {confirmation.captionScope === "granted"
                  ? " · YouTube CC subtitle upload permission granted"
                  : confirmation.captionScope === "missing"
                    ? " · Video uploads ready; CC subtitle scope was not granted by Google"
                    : ""}
                .
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              className="bg-brand text-brand-foreground hover:bg-brand/90"
              onClick={() => selectTab("batch")}
            >
              <Send className="size-3.5" />
              Schedule Videos
              <ArrowRight className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setConfirmation(null)}
            >
              Dismiss
            </Button>
          </div>
        </div>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{error}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                setManualError(null);
                selectTab("channels");
              }}
            >
              Review Channel Setup
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {/* Main 3-Tab Workspace */}
      <Tabs value={tab} onValueChange={(v) => selectTab(v as PublishingTab)} className="space-y-6">
        <TabsList className="flex h-auto w-full flex-wrap justify-start gap-1 rounded-xl border border-border/60 bg-muted/40 p-1">
          <TabsTrigger value="batch" className="rounded-lg data-[state=active]:bg-brand data-[state=active]:text-brand-foreground">
            Schedule &amp; Publish
          </TabsTrigger>
          <TabsTrigger value="activity" className="rounded-lg data-[state=active]:bg-brand data-[state=active]:text-brand-foreground">
            Queue &amp; Drafts ({draftItems.length + queueItems.length + failedItems.length})
          </TabsTrigger>
          <TabsTrigger value="channels" className="rounded-lg data-[state=active]:bg-brand data-[state=active]:text-brand-foreground">
            Channels ({channels.length})
          </TabsTrigger>
        </TabsList>

        {isInitialLoading ? (
          <DataFetchingLoader compact label="Fetching publishing studio…" sublabel="Syncing channels, folders, and queue…" />
        ) : (
          <>
            <TabsContent value="batch">
              <BatchBuilder
                clips={readyUnscheduledClips}
                channels={channels}
                categories={categories}
                initialTaskId={initialTaskId}
                onBatchConfirmed={async () => {
                  await refreshAll();
                  selectTab("activity", "queue");
                }}
                onGoToChannels={() => selectTab("channels")}
              />
            </TabsContent>

            <TabsContent value="activity" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {(
                    [
                      { id: "draft", label: `Drafts (${draftItems.length})` },
                      { id: "queue", label: `Uploading & Queue (${queueItems.length})` },
                      { id: "failed", label: `Needs Attention (${failedItems.length})` },
                    ] as const
                  ).map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={effectiveActivityFilter === item.id}
                      onClick={() => setActivityFilter(item.id)}
                      className={cn(
                        "rounded-full border px-3.5 py-1.5 text-xs font-medium transition-colors",
                        effectiveActivityFilter === item.id
                          ? "border-brand bg-brand text-brand-foreground shadow-xs"
                          : item.id === "failed" && failedItems.length > 0
                            ? "border-destructive/40 text-destructive hover:bg-destructive/10"
                            : "bg-card hover:border-brand/40 hover:bg-brand/5",
                      )}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <Button asChild size="sm" variant="ghost" className="text-xs text-muted-foreground">
                  <Link href="/analytics">
                    View Published History in Channel Analytics
                    <ArrowRight className="ml-1 size-3.5" />
                  </Link>
                </Button>
              </div>

              <PublicationsBoard
                mode={effectiveActivityFilter}
                items={
                  effectiveActivityFilter === "draft"
                    ? draftItems
                    : effectiveActivityFilter === "queue"
                      ? queueItems
                      : failedItems
                }
                categories={categories}
                onChanged={refreshAll}
                onGoToChannels={() => selectTab("channels")}
              />
            </TabsContent>

            <TabsContent value="channels">
              <ChannelsManager
                channels={channels}
                categories={categories}
                categoriesRegion={categoriesRegion}
                integrationStatus={integrationStatus}
                pendingSelectionId={pendingSelectionId}
                onClearPendingSelection={() => setPendingSelectionId(null)}
                onRefreshAll={refreshAll}
                onRefreshCategories={async (region) => {
                  await loadCategories(region || categoriesRegion, true);
                }}
              />
            </TabsContent>
          </>
        )}
      </Tabs>
    </main>
  );
}

export function PublishingCenter() {
  return (
    <Suspense
      fallback={
        <main className="mx-auto w-full max-w-7xl px-4 py-8 sm:px-8 md:py-10">
          <DataFetchingLoader label="Fetching publishing studio…" sublabel="Preparing YouTube channels and folders…" />
        </main>
      }
    >
      <PublishingCenterInner />
    </Suspense>
  );
}

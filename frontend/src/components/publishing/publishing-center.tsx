"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Plus,
  RefreshCw,
  Settings2,
  Sparkles,
  Youtube,
} from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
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

type PublishingTab = "batch" | "activity" | "history" | "channels";
type ActivityFilter = "draft" | "queue" | "scheduled" | "failed";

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
}

function resolveTabFromParam(value: string | null): {
  tab: PublishingTab;
  activityFilter?: ActivityFilter;
} | null {
  if (value === "batch") return { tab: "batch" };
  if (value === "channels") return { tab: "channels" };
  if (value === "history") return { tab: "history" };
  if (value === "activity") return { tab: "activity" };
  if (value === "draft" || value === "queue" || value === "scheduled" || value === "failed") {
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
    const oauthError = searchParams.get("oauth_error");
    const selectChannel = searchParams.get("select_channel");
    if (connected === "youtube") {
      setManualError(null);
      setConfirmation({ channelTitle, channelId });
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
      const active = query.state.data?.items.some((i) =>
        ["queued", "uploading", "uploaded", "processing", "publishing"].includes(i.status),
      );
      return active ? 5000 : false;
    },
  });

  const data = dashboardQuery.data;
  const integrationStatus = data?.status ?? null;
  const channels = useMemo(() => data?.channels ?? [], [data?.channels]);
  const clips = useMemo(() => data?.clips ?? [], [data?.clips]);
  const items = useMemo(() => data?.items ?? [], [data?.items]);
  const batches = useMemo(() => data?.batches ?? [], [data?.batches]);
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
  const scheduledItems = useMemo(
    () => items.filter((i) => i.status === "scheduled"),
    [items],
  );
  const historyItems = useMemo(
    () => items.filter((i) => ["published", "cancelled"].includes(i.status)),
    [items],
  );
  const failedItems = useMemo(
    () =>
      items.filter((i) =>
        ["failed", "needs_attention", "connection_expired"].includes(i.status),
      ),
    [items],
  );

  // If user arrives on activity with empty queue, surface drafts first (then scheduled) unless explicitly set.
  const effectiveActivityFilter: ActivityFilter =
    activityFilter === "queue" && queueItems.length === 0 && !searchParams.get("tab")
      ? draftItems.length > 0
        ? "draft"
        : scheduledItems.length > 0
          ? "scheduled"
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
        <h1 className="font-display text-2xl font-bold">YouTube Publishing Center</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Sign in to connect your YouTube channels and schedule videos.
        </p>
        <Button asChild className="mt-5">
          <Link href="/sign-in?next=%2Fpublishing">Sign In</Link>
        </Button>
      </main>
    );
  }

  return (
    <main className="mx-auto w-full max-w-6xl space-y-5 px-4 pb-20 pt-8 sm:px-6 md:pt-10 animate-rise">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2.5">
            <span className="flex size-8 items-center justify-center rounded-lg border bg-card shadow-xs">
              <Youtube className="size-4 text-red-500" aria-hidden />
            </span>
            <h1 className="font-display text-2xl font-bold tracking-tight sm:text-3xl">
              YouTube Publishing Center
            </h1>
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            Upload videos, pick a YouTube category & language, attach subtitles, and schedule across channels in {integrationStatus?.default_timezone || "Asia/Kolkata"}.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2" aria-live="polite">
          {quota && (
            <Badge variant="outline" className="px-3 py-1.5 text-xs font-normal tabular-nums">
              Daily Quota: <strong className="mx-1">{quota.uploads_today}</strong> /{" "}
              {quota.daily_upload_limit} · {quota.remaining_uploads} left
            </Badge>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void refreshAll()}
            disabled={isRefreshing || isInitialLoading}
          >
            <RefreshCw className={cn("size-3.5", isRefreshing && "animate-spin")} />
            Refresh
          </Button>
        </div>
      </div>

      {/* Quick Connected Channels Strip */}
      {!isInitialLoading && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">Channels:</span>
            {channels.length === 0 ? (
              <span className="text-xs text-muted-foreground">No channels connected yet</span>
            ) : (
              channels.map((ch) => (
                <button
                  key={ch.id}
                  type="button"
                  onClick={() => selectTab("channels")}
                  className="inline-flex items-center gap-2 rounded-full border bg-background px-2.5 py-1 text-xs font-medium transition-colors hover:bg-accent"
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
            variant={channels.length === 0 ? "default" : "outline"}
            onClick={() => selectTab("channels")}
          >
            {channels.length === 0 ? (
              <>
                <Plus className="size-3.5" />
                Connect Channel
              </>
            ) : (
              <>
                <Settings2 className="size-3.5" />
                Manage Channels ({channels.length})
              </>
            )}
          </Button>
        </div>
      )}

      {/* Connection confirmation banner */}
      {confirmation && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-4 py-3.5 animate-rise">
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
                {confirmation.channelId ? ` · Channel ID: ${confirmation.channelId}` : ""}.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" onClick={() => selectTab("batch")}>
              <Sparkles className="size-3.5" />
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

      {/* Main 4-Tab Navigation */}
      <Tabs value={tab} onValueChange={(v) => selectTab(v as PublishingTab)} className="space-y-5">
        <TabsList className="flex h-auto w-full flex-wrap justify-start gap-1 bg-muted/60 p-1">
          <TabsTrigger value="batch">Schedule & Upload</TabsTrigger>
          <TabsTrigger value="activity">
            Drafts & Queue ({draftItems.length + queueItems.length + scheduledItems.length + failedItems.length})
          </TabsTrigger>
          <TabsTrigger value="history">History ({historyItems.length})</TabsTrigger>
          <TabsTrigger value="channels">Channels ({channels.length})</TabsTrigger>
        </TabsList>

        {isInitialLoading ? (
          <div className="space-y-4">
            <Skeleton className="h-32 w-full rounded-xl" />
            <Skeleton className="h-64 w-full rounded-xl" />
          </div>
        ) : (
          <>
            <TabsContent value="batch">
              <BatchBuilder
                clips={clips}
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
              <div className="flex flex-wrap items-center gap-2">
                {(
                  [
                    { id: "draft", label: `Drafts (${draftItems.length})` },
                    { id: "queue", label: `Uploading & Queue (${queueItems.length})` },
                    { id: "scheduled", label: `Scheduled (${scheduledItems.length})` },
                    { id: "failed", label: `Needs Attention (${failedItems.length})` },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={effectiveActivityFilter === item.id}
                    onClick={() => setActivityFilter(item.id)}
                    className={cn(
                      "rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
                      effectiveActivityFilter === item.id
                        ? "border-foreground bg-foreground text-background"
                        : item.id === "failed" && failedItems.length > 0
                          ? "border-destructive/40 text-destructive hover:bg-destructive/10"
                          : "bg-card hover:bg-accent",
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>

              <PublicationsBoard
                mode={effectiveActivityFilter}
                items={
                  effectiveActivityFilter === "draft"
                    ? draftItems
                    : effectiveActivityFilter === "queue"
                      ? queueItems
                      : effectiveActivityFilter === "scheduled"
                        ? scheduledItems
                        : failedItems
                }
                batches={batches}
                categories={categories}
                onChanged={refreshAll}
                onGoToChannels={() => selectTab("channels")}
              />
            </TabsContent>

            <TabsContent value="history">
              <PublicationsBoard
                mode="history"
                items={historyItems}
                batches={batches}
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
        <main className="mx-auto w-full max-w-6xl space-y-6 px-4 py-8 sm:px-6 md:py-10">
          <Skeleton className="h-10 w-72" />
          <Skeleton className="h-14 w-full rounded-xl" />
          <Skeleton className="h-72 w-full rounded-xl" />
        </main>
      }
    >
      <PublishingCenterInner />
    </Suspense>
  );
}

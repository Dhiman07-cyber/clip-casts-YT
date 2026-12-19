"use client";

import { useMemo, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import {
  AlertTriangle,
  BarChart3,
  Clock,
  ExternalLink,
  Eye,
  Film,
  Flame,
  Globe,
  Loader2,
  MonitorSmartphone,
  Percent,
  Radio,
  RefreshCw,
  Share2,
  Sparkles,
  ThumbsUp,
  Trash2,
  TrendingUp,
  Users,
} from "lucide-react";

import { DataFetchingLoader } from "@/components/app/page-state";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { SocialProviderIcon } from "@/components/social-provider-icon";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ViewsChart, type DailyViews } from "@/components/views-chart";
import { useSocialAccess } from "@/hooks/use-social-access";
import { useSession } from "@/lib/auth-client";
import { timeAgo } from "@/lib/generations";
import { cn } from "@/lib/utils";
import {
  PROVIDER_LABELS,
  formatDateTime,
  formatMetric,
  formatPercent,
  type PerformanceSummary,
} from "@/lib/social";

const SECTION_HEADING = "text-xs font-semibold uppercase tracking-wider text-muted-foreground";
const TABLE_HEAD = "bg-muted/50 text-left text-xs text-muted-foreground";
const PAGE = "mx-auto w-full max-w-7xl px-4 py-8 sm:px-8 md:py-10";

function sum(values: (number | null)[]): number {
  return values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

function formatSeconds(sec: number | null | undefined): string {
  if (!sec || sec <= 0) return "0:00";
  const whole = Math.round(sec);
  const m = Math.floor(whole / 60);
  const s = whole % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function formatWatchDuration(minutes: number): string {
  if (minutes >= 60) {
    const hrs = minutes / 60;
    return `${hrs.toFixed(1)}h`;
  }
  return `${formatMetric(Math.round(minutes))}m`;
}

function prettyTrafficLabel(raw: string): string {
  const map: Record<string, string> = {
    SHORTS: "Shorts Feed",
    SHORTS_CONTENT_LINKS: "Shorts Related Links",
    YT_SEARCH: "YouTube Search",
    SUGGESTED: "Suggested Videos",
    BROWSE: "Browse Features",
    SUBSCRIBER: "Subscriptions Feed",
    YT_CHANNEL: "Channel Page",
    EXT_URL: "External Links",
    NOTIFICATION: "Notifications",
    NO_LINK_OTHER: "Direct / Other",
    PLAYLIST: "Playlists",
    END_SCREEN: "End Screens",
    SHORTS_FEED: "Shorts Feed",
    WATCH: "Watch Page",
    EMBEDDED: "Embedded Player",
    MOBILE: "Mobile",
    DESKTOP: "Desktop",
    TV: "TV / Connected Screen",
    TABLET: "Tablet",
    GAME_CONSOLE: "Game Console",
  };
  return map[raw] ?? raw.replaceAll("_", " ").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

function prettyAgeGroup(raw: string): string {
  return raw.replace(/^AGE_/, "").replace("_", "–").replace("65–", "65+");
}

const REGION_NAMES =
  typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function"
    ? new Intl.DisplayNames(["en"], { type: "region" })
    : null;

function formatCountryName(code: string): string {
  const clean = (code || "").trim().toUpperCase();
  if (!clean || clean === "UNKNOWN") return "Unknown Region";
  try {
    return REGION_NAMES?.of(clean) ?? clean;
  } catch {
    return clean;
  }
}

function StatTile({
  label,
  value,
  subtitle,
  icon: Icon,
  accent,
}: {
  label: string;
  value: string;
  subtitle?: string;
  icon: React.ElementType;
  accent?: boolean;
}) {
  return (
    <div
      className={cn(
        "rounded-xl border p-4 shadow-2xs transition-shadow hover:shadow-xs",
        accent ? "border-brand/30 bg-brand/6" : "bg-background",
      )}
    >
      <div className={cn("flex items-center justify-between text-xs", accent ? "font-medium text-brand" : "text-muted-foreground")}>
        <span>{label}</span>
        <Icon className="size-3.5 text-brand" aria-hidden />
      </div>
      <p className="mt-1.5 text-2xl font-bold tabular-nums text-foreground">{value}</p>
      {subtitle && <p className="mt-0.5 text-[11px] text-muted-foreground">{subtitle}</p>}
    </div>
  );
}

interface ViewsTimeseries {
  days: DailyViews[];
  measured_days: number;
  min_days: number;
}

const RANGES = [7, 30, 90] as const;

const analyticsKeys = {
  performance: (userId: string) => ["social-performance", userId] as const,
  timeseries: (userId: string, days: number) => ["social-performance", userId, "timeseries", days] as const,
};

function ViewsSection({ userId }: { userId: string }) {
  const t = useTranslations("analytics");
  const [range, setRange] = useState<(typeof RANGES)[number]>(30);
  const { data } = useQuery({
    queryKey: analyticsKeys.timeseries(userId, range),
    queryFn: async () => {
      const response = await fetch(`/api/social/performance/timeseries?days=${range}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`Timeseries request failed (${response.status})`);
      return (await response.json()) as ViewsTimeseries;
    },
    placeholderData: keepPreviousData,
  });
  const [lastSeries, setLastSeries] = useState<ViewsTimeseries | null>(null);
  if (data && data !== lastSeries) setLastSeries(data);
  const series = data ?? lastSeries;

  return (
    <section>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 className="text-sm font-medium uppercase tracking-wide text-muted-foreground">{t("dailyViews")}</h2>
        <ToggleGroup
          type="single"
          size="sm"
          variant="outline"
          value={String(range)}
          onValueChange={(value) => value && setRange(Number(value) as (typeof RANGES)[number])}
          aria-label={t("timeRange")}
        >
          {RANGES.map((option) => (
            <ToggleGroupItem key={option} value={String(option)} className="px-2.5 text-xs">
              {t("range", { count: option })}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <div className="rounded-xl border bg-background p-4">
        {!series ? (
          <DataFetchingLoader compact label="Fetching chart data…" sublabel="Syncing channel trend metrics…" />
        ) : series.measured_days < series.min_days ? (
          <p className="py-10 text-center text-sm text-muted-foreground">
            {t("chartWaiting", { min: series.min_days, measured: series.measured_days })}
          </p>
        ) : (
          <ViewsChart days={series.days} />
        )}
      </div>
    </section>
  );
}

interface ChannelSummaryStat {
  id: string;
  channel_id: string;
  channel_title: string | null;
  custom_url: string | null;
  thumbnail_url: string | null;
  status: string;
  has_analytics_scope?: boolean;
  analytics_available?: boolean;
  analytics_error?: string | null;
  subscriber_count?: number | null;
  channel_total_views?: number | null;
  channel_total_videos?: number | null;
  videos: number;
  views: number;
  engaged_views?: number | null;
  engaged_view_rate?: number | null;
  swipe_away_proxy_rate?: number | null;
  watch_minutes: number;
  avg_duration_seconds?: number;
  avg_view_percentage?: number | null;
  likes: number;
  comments: number;
  shares?: number;
  subscribers_gained: number;
  subscribers_lost?: number;
  net_subscribers?: number;
  engagement_rate: number;
}

interface UploadedVideoStat {
  id: string;
  youtube_video_id: string;
  youtube_video_url: string;
  social_account_id?: string | null;
  channel_id?: string | null;
  title: string;
  description?: string | null;
  channel_title?: string | null;
  published_at?: string | null;
  language?: string | null;
  category_name?: string | null;
  views: number;
  engaged_views?: number | null;
  engaged_view_rate?: number | null;
  swipe_away_proxy_rate?: number | null;
  watch_minutes?: number;
  avg_duration_seconds?: number | null;
  avg_view_percentage?: number | null;
  likes: number;
  comments: number;
  shares?: number;
  engagement_rate?: number;
  deleted_on_youtube?: boolean;
}

interface CategoryStat {
  category: string;
  videos: number;
  views: number;
  likes: number;
  comments: number;
  avg_views: number;
  engagement_rate: number;
}

interface DailyYouTubePoint {
  date: string;
  views: number;
  engaged_views?: number | null;
  engaged_view_rate?: number | null;
  swipe_away_proxy_rate?: number | null;
  avg_view_percentage?: number | null;
  watch_minutes: number;
  likes: number;
  comments: number;
  shares?: number;
  subscribers_gained?: number;
  subscribers_lost?: number;
}

interface AnalyticsBreakdowns {
  devices: Array<{ device: string; views: number; watch_minutes: number }>;
  demographics: Array<{ age_group: string; gender: string; viewer_percentage: number }>;
  traffic_sources: Array<{ source: string; views: number; watch_minutes: number }>;
  playback_locations: Array<{ location: string; views: number; watch_minutes: number }>;
  countries?: Array<{ country: string; views: number; watch_minutes: number; avg_view_percentage?: number | null }>;
}

interface YouTubeAnalyticsResponse {
  channels?: ChannelSummaryStat[];
  videos: UploadedVideoStat[];
  by_category: CategoryStat[];
  daily: DailyYouTubePoint[];
  breakdowns?: AnalyticsBreakdowns;
  analytics_api_available: boolean;
  analytics_errors?: string[];
  totals: {
    channels_count?: number;
    channel_subscribers?: number | null;
    videos: number;
    views: number;
    engaged_views?: number | null;
    engaged_view_rate?: number | null;
    swipe_away_proxy_rate?: number | null;
    likes: number;
    comments: number;
    shares?: number;
    watch_minutes: number;
    avg_duration_seconds?: number;
    avg_view_percentage?: number | null;
    subscribers_gained: number;
    subscribers_lost?: number;
    net_subscribers?: number;
    engagement_rate: number;
    winning_category?: string | null;
  };
}

type ChartMetric =
  | "views"
  | "watch_minutes"
  | "engaged_views"
  | "engaged_view_rate"
  | "swipe_away_proxy_rate"
  | "avg_view_percentage"
  | "interactions"
  | "subscribers_gained";

function BigPerformanceChart({ daily }: { daily: DailyYouTubePoint[] }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [metric, setMetric] = useState<ChartMetric>("views");

  const hasEngaged = daily.some((d) => d.engaged_views !== null && d.engaged_views !== undefined);
  const hasRetention = daily.some((d) => d.avg_view_percentage !== null && d.avg_view_percentage !== undefined);
  const hasSwipeRate = daily.some((d) => d.swipe_away_proxy_rate !== null && d.swipe_away_proxy_rate !== undefined);
  const isPercentMetric =
    metric === "avg_view_percentage" || metric === "engaged_view_rate" || metric === "swipe_away_proxy_rate";

  const getValue = (d: DailyYouTubePoint) => {
    if (metric === "watch_minutes") return d.watch_minutes;
    if (metric === "engaged_views") return d.engaged_views ?? 0;
    if (metric === "engaged_view_rate") return d.engaged_view_rate ?? 0;
    if (metric === "swipe_away_proxy_rate") return d.swipe_away_proxy_rate ?? 0;
    if (metric === "avg_view_percentage") return d.avg_view_percentage ?? 0;
    if (metric === "interactions") return d.likes + d.comments + (d.shares ?? 0);
    if (metric === "subscribers_gained") return d.subscribers_gained ?? 0;
    return d.views;
  };

  const values = daily.map(getValue);
  const maxVal = isPercentMetric ? 100 : Math.max(1, ...values);
  const width = 920;
  const height = 270;
  const padX = 28;
  const padY = 24;
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;

  const points = values.map((val, i) => {
    const x = values.length <= 1 ? width / 2 : padX + (i / (values.length - 1)) * innerW;
    const y = padY + innerH - (val / maxVal) * innerH;
    return { x, y, val, item: daily[i] };
  });

  const linePath = points
    .map((p, i) => `${i === 0 ? "M" : "L"} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(" ");
  const areaPath =
    points.length > 0
      ? `${linePath} L ${points[points.length - 1].x.toFixed(1)} ${(height - padY).toFixed(1)} L ${points[0].x.toFixed(1)} ${(height - padY).toFixed(1)} Z`
      : "";

  const active = hoverIdx !== null && points[hoverIdx] ? points[hoverIdx] : points[points.length - 1];

  const metricTabs: Array<{ id: ChartMetric; label: string; disabled?: boolean }> = [
    { id: "views", label: "Views" },
    { id: "watch_minutes", label: "Watch Time" },
    ...(hasEngaged ? [{ id: "engaged_views" as const, label: "Engaged Views" }] : []),
    ...(hasRetention ? [{ id: "avg_view_percentage" as const, label: "Retention %" }] : []),
    ...(hasSwipeRate ? [{ id: "engaged_view_rate" as const, label: "Engaged %" }, { id: "swipe_away_proxy_rate" as const, label: "Swipe-Away %" }] : []),
    { id: "interactions", label: "Engagement" },
    { id: "subscribers_gained", label: "Subscribers" },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3 text-xs tabular-nums">
          {active && (
            <>
              <span className="rounded-md bg-muted px-2 py-0.5 font-semibold text-foreground">{active.item.date}</span>
              <span className="font-semibold text-brand">{formatMetric(active.item.views)} views</span>
              {active.item.engaged_views !== null && active.item.engaged_views !== undefined && (
                <span className="text-muted-foreground">{formatMetric(active.item.engaged_views)} engaged</span>
              )}
              {active.item.avg_view_percentage !== null && active.item.avg_view_percentage !== undefined && (
                <span className="text-muted-foreground">{active.item.avg_view_percentage.toFixed(1)}% retention</span>
              )}
              {active.item.swipe_away_proxy_rate !== null && active.item.swipe_away_proxy_rate !== undefined && (
                <span className="text-muted-foreground">{active.item.swipe_away_proxy_rate.toFixed(1)}% swipe</span>
              )}
              <span className="text-muted-foreground">{formatWatchDuration(active.item.watch_minutes)} watch</span>
              <span className="text-muted-foreground">{formatMetric(active.item.likes)} likes</span>
              <span className="text-muted-foreground">+{formatMetric(active.item.subscribers_gained ?? 0)} subs</span>
            </>
          )}
        </div>
        <div className="inline-flex flex-wrap rounded-lg border bg-muted/40 p-0.5 text-xs">
          {metricTabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setMetric(tab.id)}
              className={cn(
                "cursor-pointer rounded-md px-2.5 py-1 font-medium transition-colors",
                metric === tab.id ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
              )}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-64 w-full overflow-visible sm:h-72"
        role="img"
        aria-label="YouTube channel performance trend chart"
      >
        <defs>
          <linearGradient id="yt-big-area-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.34" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0.01" />
          </linearGradient>
        </defs>
        {[0, 0.25, 0.5, 0.75, 1].map((step) => {
          const y = padY + innerH * (1 - step);
          const labelVal = Math.round(maxVal * step);
          return (
            <g key={step}>
              <line
                x1={padX}
                x2={width - padX}
                y1={y}
                y2={y}
                stroke="currentColor"
                strokeOpacity="0.08"
                strokeDasharray="3 4"
              />
              {step > 0 && (
                <text
                  x={padX - 4}
                  y={y + 3}
                  textAnchor="end"
                  className="fill-muted-foreground text-[10px] tabular-nums"
                >
                  {formatMetric(labelVal)}
                </text>
              )}
            </g>
          );
        })}
        {areaPath && <path d={areaPath} fill="url(#yt-big-area-grad)" />}
        {linePath && (
          <path
            d={linePath}
            fill="none"
            stroke="var(--brand)"
            strokeWidth="2.75"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        )}
        {points.map((pt, i) => {
          const isActive = hoverIdx === i;
          return (
            <g key={pt.item.date}>
              <circle
                cx={pt.x}
                cy={pt.y}
                r={isActive ? 5.5 : 2.5}
                fill={isActive ? "var(--brand)" : "var(--background)"}
                stroke="var(--brand)"
                strokeWidth="2"
              />
              <rect
                x={pt.x - Math.max(8, innerW / Math.max(points.length, 1) / 2)}
                y={0}
                width={Math.max(16, innerW / Math.max(points.length, 1))}
                height={height}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(i)}
                onFocus={() => setHoverIdx(i)}
                tabIndex={0}
                aria-label={`${pt.item.date}: ${pt.item.views} views, ${pt.item.watch_minutes.toFixed(1)} minutes`}
                className="cursor-crosshair outline-none"
              />
            </g>
          );
        })}
      </svg>

      {daily.length > 1 && (
        <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
          <span>{daily[0]?.date}</span>
          <span>{daily[Math.floor(daily.length / 2)]?.date}</span>
          <span>{daily[daily.length - 1]?.date}</span>
        </div>
      )}
    </div>
  );
}

export default function AnalyticsPage() {
  const t = useTranslations("analytics");
  const locale = useLocale();
  const { data: session, isPending } = useSession();
  const queryClient = useQueryClient();
  const socialAccess = useSocialAccess(Boolean(session?.user?.id));
  const userId = session?.user?.id;

  const [days, setDays] = useState<(typeof RANGES)[number]>(30);
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [isRefreshingAll, setIsRefreshingAll] = useState(false);

  // Combined net summary across all channels (always fetched for top cards + channel summary grid)
  const combinedQuery = useQuery({
    queryKey: ["youtube-uploaded-analytics", userId ?? "", days, "all"],
    enabled: Boolean(userId),
    placeholderData: keepPreviousData,
    queryFn: async (): Promise<YouTubeAnalyticsResponse> => {
      const res = await fetch(`/api/integrations/youtube/analytics?days=${days}`, { cache: "no-store" });
      if (!res.ok) {
        throw new Error(`Analytics request failed (${res.status})`);
      }
      return (await res.json()) as YouTubeAnalyticsResponse;
    },
  });

  const combinedData = combinedQuery.data;
  const channels = useMemo(() => combinedData?.channels ?? [], [combinedData?.channels]);
  const effectiveChannelId =
    selectedChannelId && channels.some((c) => c.id === selectedChannelId || c.channel_id === selectedChannelId)
      ? selectedChannelId
      : (channels[0]?.id ?? null);

  // Filtered channel query for the active channel
  const filteredQuery = useQuery({
    queryKey: ["youtube-uploaded-analytics", userId ?? "", days, effectiveChannelId ?? "none"],
    enabled: Boolean(userId && effectiveChannelId),
    queryFn: async (): Promise<YouTubeAnalyticsResponse> => {
      const params = new URLSearchParams({ days: String(days) });
      if (effectiveChannelId) params.set("channel_id", effectiveChannelId);
      const res = await fetch(`/api/integrations/youtube/analytics?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) {
        throw new Error(`Channel analytics request failed (${res.status})`);
      }
      return (await res.json()) as YouTubeAnalyticsResponse;
    },
  });

  const performanceQuery = useQuery({
    queryKey: analyticsKeys.performance(userId ?? ""),
    queryFn: async () => {
      const response = await fetch("/api/social/performance", { cache: "no-store" });
      if (!response.ok) throw new Error(t("loadError"));
      return (await response.json()) as PerformanceSummary;
    },
    enabled: Boolean(userId && socialAccess),
  });
  const performance = performanceQuery.data ?? null;
  const error = performanceQuery.error && !performance
    ? performanceQuery.error.message || t("loadError")
    : null;

  const handleRefreshAll = async () => {
    if (!userId) return;
    setIsRefreshingAll(true);
    try {
      // Refresh channel names, @handles, and avatars directly from YouTube Data API
      await fetch("/api/integrations/youtube/channels/refresh", { method: "POST", cache: "no-store" });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["youtube-uploaded-analytics", userId] }),
        queryClient.invalidateQueries({ queryKey: ["youtube-channels", userId] }),
        queryClient.invalidateQueries({ queryKey: ["social-performance", userId] }),
      ]);
    } finally {
      setIsRefreshingAll(false);
    }
  };

  if (isPending) {
    return (
      <main className={PAGE}>
        <DataFetchingLoader label="Fetching channel analytics…" sublabel="Loading YouTube Data & Analytics…" />
      </main>
    );
  }

  if (!session?.user) {
    return (
      <main className="mx-auto max-w-md px-4 py-24 text-center">
        <p className="mb-4 text-muted-foreground">{t("signInBody")}</p>
        <Link href="/sign-in">
          <Button>{t("signIn")}</Button>
        </Link>
      </main>
    );
  }

  const activeData = effectiveChannelId ? filteredQuery.data : combinedData;

  return (
    <main className={PAGE}>
      {/* Header */}
      <div data-tour="analytics-header" className="mb-8 flex flex-col gap-3 border-b border-border/60 pb-6 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="mb-1.5 inline-flex items-center gap-1.5 rounded-full border border-brand/25 bg-brand/8 px-2.5 py-0.5 text-[11px] font-semibold text-brand">
            <BarChart3 className="size-3" aria-hidden />
            YouTube Data &amp; Analytics
          </div>
          <h1 className="font-display text-3xl font-bold leading-snug tracking-tight">Channel Analytics</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Channel-specific performance, interactive trend charts, audience demographics, geographies, and retention insights.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={String(days)}
            onValueChange={(value) => value && setDays(Number(value) as (typeof RANGES)[number])}
            aria-label="Analytics range"
          >
            {RANGES.map((option) => (
              <ToggleGroupItem key={option} value={String(option)} className="cursor-pointer px-2.5 text-xs">
                {option}d
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="cursor-pointer"
            disabled={isRefreshingAll || combinedQuery.isFetching || filteredQuery.isFetching}
            onClick={() => void handleRefreshAll()}
          >
            <RefreshCw className={cn("size-3.5", (isRefreshingAll || combinedQuery.isFetching || filteredQuery.isFetching) && "animate-spin")} />
            Refresh
          </Button>
        </div>
      </div>

      {/* Single Channel Filter + KPI Cards + Trend & Retention Graphs */}
      <CombinedOverviewSection
        days={days}
        combinedData={combinedData}
        activeData={activeData}
        channels={channels}
        selectedChannelId={effectiveChannelId}
        onSelectChannel={(id) => {
          if (id) setSelectedChannelId(id);
        }}
        isLoading={(combinedQuery.isPending && !combinedData) || (Boolean(effectiveChannelId) && filteredQuery.isPending && !filteredQuery.data)}
      />

      {/* Selected Channel Breakdowns, Geographies & Published Videos */}
      <div className="mt-8">
        <YouTubeStudioAnalytics
          userId={session.user.id}
          days={days}
          selectedChannelId={effectiveChannelId}
          data={activeData}
          isLoading={(combinedQuery.isPending && !combinedData) || (Boolean(effectiveChannelId) && filteredQuery.isPending && !filteredQuery.data)}
        />
      </div>

      {/* Channel Performance Summary Cards (at the end) */}
      {channels.length > 0 && (
        <section className="mt-12 space-y-4 border-t border-border/60 pt-8">
          <div>
            <h2 className="font-display text-lg font-bold tracking-tight">Channel Performance Summary</h2>
            <p className="text-xs text-muted-foreground">
              Click any channel card to switch the entire analytics view above ({days}d window).
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {channels.map((ch) => {
              const isSelected = effectiveChannelId === ch.id;
              return (
                <button
                  key={ch.id}
                  type="button"
                  onClick={() => setSelectedChannelId(ch.id)}
                  aria-pressed={isSelected}
                  className={cn(
                    "w-full cursor-pointer rounded-2xl border p-4 text-left transition-all hover:shadow-sm",
                    isSelected
                      ? "border-brand bg-brand/6 ring-1 ring-brand/40 shadow-xs"
                      : "border-border/70 bg-background hover:border-brand/35",
                  )}
                >
                  <div className="mb-3 flex items-center justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-2.5">
                      {ch.thumbnail_url ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img
                          src={ch.thumbnail_url}
                          alt=""
                          className="size-9 shrink-0 rounded-full border bg-muted object-cover"
                        />
                      ) : (
                        <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted">
                          <Users className="size-4 text-muted-foreground" />
                        </div>
                      )}
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-foreground">
                          {ch.channel_title || ch.custom_url || "YouTube Channel"}
                        </p>
                        <p className="truncate text-xs text-muted-foreground">
                          {ch.custom_url ? `${ch.custom_url} · ` : ""}
                          {ch.subscriber_count !== null && ch.subscriber_count !== undefined
                            ? `${formatMetric(ch.subscriber_count)} subscribers`
                            : ch.status}
                        </p>
                      </div>
                    </div>
                    <span
                      className={cn(
                        "shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium",
                        ch.analytics_available
                          ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                          : "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-300",
                      )}
                    >
                      {ch.analytics_available ? "Analytics Live" : ch.has_analytics_scope ? "Limited" : "Reconnect"}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-2">
                    <div className="rounded-lg border bg-muted/20 p-2.5">
                      <p className="text-[11px] text-muted-foreground">Views ({days}d)</p>
                      <p className="mt-0.5 text-lg font-bold tabular-nums">{formatMetric(ch.views)}</p>
                    </div>
                    <div className="rounded-lg border bg-muted/20 p-2.5">
                      <p className="text-[11px] text-muted-foreground">Watch Time</p>
                      <p className="mt-0.5 text-lg font-bold tabular-nums">{formatWatchDuration(ch.watch_minutes)}</p>
                    </div>
                    <div className="rounded-lg border bg-muted/20 p-2.5">
                      <p className="text-[11px] text-muted-foreground">Engagement</p>
                      <p className="mt-0.5 text-base font-semibold tabular-nums">{ch.engagement_rate.toFixed(1)}%</p>
                    </div>
                    <div className="rounded-lg border bg-muted/20 p-2.5">
                      <p className="text-[11px] text-muted-foreground">
                        {ch.avg_view_percentage != null ? "Avg Retention" : "Net Subscribers"}
                      </p>
                      <p className="mt-0.5 text-base font-semibold tabular-nums">
                        {ch.avg_view_percentage != null
                          ? `${ch.avg_view_percentage.toFixed(1)}%`
                          : `${(ch.net_subscribers ?? ch.subscribers_gained) >= 0 ? "+" : ""}${formatMetric(ch.net_subscribers ?? ch.subscribers_gained)}`}
                      </p>
                    </div>
                  </div>
                  {ch.analytics_error && (
                    <p className="mt-2.5 line-clamp-2 text-[11px] text-amber-700 dark:text-amber-300">
                      {ch.analytics_error}
                    </p>
                  )}
                </button>
              );
            })}
          </div>
        </section>
      )}

      {socialAccess === true && performance && performance.total_published > 0 && (
        <div className="mt-12 space-y-10 border-t pt-10">
          <div>
            <h2 className="font-display text-xl font-bold tracking-tight">Multi-Platform Distribution</h2>
            <p className="mt-1 text-xs text-muted-foreground">Cross-channel social post telemetry connected via your social accounts.</p>
          </div>
          <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <StatTile label={t("publishedClips")} value={formatMetric(performance.total_published)} subtitle="posts" icon={Flame} />
            <StatTile label={t("views")} value={formatMetric(sum(performance.by_provider.map((row) => row.total_views)))} subtitle="total views" icon={Eye} />
            <StatTile label={t("likes")} value={formatMetric(sum(performance.by_provider.map((row) => row.total_likes)))} subtitle="total likes" icon={ThumbsUp} />
            <StatTile label={t("comments")} value={formatMetric(sum(performance.by_provider.map((row) => row.total_comments)))} subtitle="total comments" icon={Users} />
          </section>

          <ViewsSection key={session.user.id} userId={session.user.id} />

          <section className="rounded-xl border bg-muted/50 p-4 text-sm">
            {performance.personalization_active ? (
              <p>
                {t.rich("personalOn", {
                  count: performance.measured_posts,
                  strong: (chunks) => <span className="font-medium">{chunks}</span>,
                })}
              </p>
            ) : (
              <p className="text-muted-foreground">
                {t("personalOff", { min: performance.min_posts_for_personalization, count: performance.measured_posts })}
              </p>
            )}
          </section>

          {performance.top_posts.length > 0 && (
            <section>
              <h2 className={SECTION_HEADING}>{t("topClips")}</h2>
              <div className="divide-y rounded-xl border bg-background">
                {performance.top_posts.map((post) => (
                  <div key={post.id} className="flex items-center gap-3 px-4 py-3 text-sm">
                    <SocialProviderIcon provider={post.provider} href={post.external_url ?? undefined} className="text-muted-foreground" />
                    <div className="min-w-0 flex-1">
                      {post.task_id ? (
                        <Link href={`/tasks/${post.task_id}`} className="block truncate font-medium hover:underline underline-offset-4">
                          {post.hook_title || post.title || t("untitled")}
                        </Link>
                      ) : (
                        <p className="truncate font-medium">{post.hook_title || post.title || t("untitled")}</p>
                      )}
                      <p className="truncate text-xs text-muted-foreground">
                        {post.hook_type ? t("hookMeta", { hook: post.hook_type }) : ""}
                        {formatDateTime(post.published_at)}
                        {post.last_metrics_at && ` · ${t("updated", { ago: timeAgo(post.last_metrics_at, locale) })}`}
                      </p>
                    </div>
                    <span className="shrink-0 tabular-nums font-semibold">
                      {t("viewCount", { count: post.metrics?.views ?? 0, formatted: formatMetric(post.metrics?.views) })}
                    </span>
                    {post.external_url && (
                      <Button asChild size="icon" variant="ghost" className="size-8 text-muted-foreground">
                        <a href={post.external_url} target="_blank" rel="noreferrer" aria-label={t("openPost")}>
                          <ExternalLink className="size-4" />
                        </a>
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {performance.by_provider.length > 0 && (
            <section>
              <h2 className={SECTION_HEADING}>{t("byPlatform")}</h2>
              <div className="overflow-x-auto rounded-xl border bg-background">
                <table className="w-full text-sm">
                  <thead className={TABLE_HEAD}>
                    <tr>
                      <th className="px-3 py-2 font-medium">{t("platform")}</th>
                      <th className="px-3 py-2 font-medium text-right">{t("posts")}</th>
                      <th className="px-3 py-2 font-medium text-right">{t("views")}</th>
                      <th className="px-3 py-2 font-medium text-right">{t("avgViews")}</th>
                      <th className="px-3 py-2 font-medium text-right">{t("likes")}</th>
                      <th className="px-3 py-2 font-medium text-right">{t("comments")}</th>
                    </tr>
                  </thead>
                  <tbody className="tabular-nums">
                    {performance.by_provider.map((row) => (
                      <tr key={row.provider} className="border-t">
                        <td className="px-3 py-2">
                          <span className="flex items-center gap-2">
                            <SocialProviderIcon provider={row.provider} className="size-3.5" labelled />
                            {PROVIDER_LABELS[row.provider] ?? row.provider}
                          </span>
                          {row.last_refreshed_at && (
                            <span className="block pl-5.5 text-xs text-muted-foreground" data-testid={`stats-updated-${row.provider}`}>
                              {t("updated", { ago: timeAgo(row.last_refreshed_at, locale) })}
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right">{row.posts}</td>
                        <td className="px-3 py-2 text-right">{formatMetric(row.total_views)}</td>
                        <td className="px-3 py-2 text-right">{formatMetric(row.avg_views)}</td>
                        <td className="px-3 py-2 text-right">{formatMetric(row.total_likes)}</td>
                        <td className="px-3 py-2 text-right">{formatMetric(row.total_comments)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {performance.by_hook_type.length > 0 && (
            <section>
              <h2 className={SECTION_HEADING}>{t("byHook")}</h2>
              <div className="overflow-x-auto rounded-xl border bg-background">
                <table className="w-full text-sm">
                  <thead className={TABLE_HEAD}>
                    <tr>
                      <th className="px-3 py-2 font-medium">{t("hook")}</th>
                      <th className="px-3 py-2 font-medium text-right">{t("posts")}</th>
                      <th className="px-3 py-2 font-medium text-right">{t("medianViews")}</th>
                      <th className="px-3 py-2 font-medium text-right">{t("engagement")}</th>
                      <th className="px-3 py-2 font-medium text-right">{t("predicted")}</th>
                    </tr>
                  </thead>
                  <tbody className="tabular-nums">
                    {performance.by_hook_type.map((row) => (
                      <tr key={row.hook_type} className="border-t">
                        <td className="px-3 py-2 capitalize">{row.hook_type}</td>
                        <td className="px-3 py-2 text-right">{row.posts}</td>
                        <td className="px-3 py-2 text-right">{formatMetric(row.median_views)}</td>
                        <td className="px-3 py-2 text-right">{formatPercent(row.avg_engagement_rate)}</td>
                        <td className="px-3 py-2 text-right">
                          {row.avg_predicted_score === null ? "—" : Math.round(row.avg_predicted_score)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {performance.by_duration.length > 0 && (
            <section>
              <h2 className={SECTION_HEADING}>{t("byLength")}</h2>
              <div className={cn("grid gap-3", performance.by_duration.length > 2 ? "sm:grid-cols-4" : "sm:grid-cols-2")}>
                {performance.by_duration.map((row) => (
                  <div key={row.bucket} className="rounded-xl border bg-background p-4">
                    <p className="text-xs text-muted-foreground">
                      {row.bucket === "under_20s" || row.bucket === "20_to_35s" || row.bucket === "35_to_50s" || row.bucket === "over_50s"
                        ? t(`duration.${row.bucket}`)
                        : row.bucket}
                    </p>
                    <p className="mt-1 text-2xl font-semibold tabular-nums">{formatMetric(row.avg_views)}</p>
                    <p className="text-xs text-muted-foreground">
                      {t("avgViewsPosts", { count: row.posts })}
                    </p>
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {socialAccess === true && error && (
        <p className="mt-6 text-xs text-muted-foreground">{error}</p>
      )}
    </main>
  );
}

function CombinedOverviewSection({
  days,
  combinedData,
  activeData,
  channels,
  selectedChannelId,
  onSelectChannel,
  isLoading,
}: {
  days: number;
  combinedData?: YouTubeAnalyticsResponse;
  activeData?: YouTubeAnalyticsResponse;
  channels: ChannelSummaryStat[];
  selectedChannelId: string | null;
  onSelectChannel: (id: string | null) => void;
  isLoading: boolean;
}) {
  const totals = activeData?.totals ?? combinedData?.totals;
  const chartDaily = activeData?.daily ?? [];
  const diagnostics = activeData?.analytics_errors ?? [];
  const selectedChannel = selectedChannelId
    ? channels.find((c) => c.id === selectedChannelId || c.channel_id === selectedChannelId) ?? null
    : null;
  const hasDailyRateCharts = chartDaily.some(
    (d) => d.avg_view_percentage != null || d.swipe_away_proxy_rate != null,
  );

  return (
    <section aria-label="Combined network performance" className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-display text-lg font-bold tracking-tight">
            {selectedChannel
              ? `${selectedChannel.channel_title || selectedChannel.custom_url || "Selected Channel"} — Performance (${days}d)`
              : `Net Performance Across ${channels.length > 0 ? `${channels.length} Channel${channels.length === 1 ? "" : "s"}` : "Channels"}`}
          </h2>
          <p className="text-xs text-muted-foreground">
            {selectedChannel
              ? `Channel-specific metrics fetched from YouTube Data API v3 & YouTube Analytics API v2 (${days}d window)`
              : `Aggregated net metrics across all connected channels (${days}d window)`}
          </p>
        </div>
        {channels.length > 0 && (
          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={selectedChannelId ?? ""}
            onValueChange={(value) => {
              if (value) onSelectChannel(value);
            }}
            aria-label="Select YouTube channel"
          >
            {channels.map((ch) => (
              <ToggleGroupItem key={ch.id} value={ch.id} className="cursor-pointer px-3 text-xs">
                {ch.channel_title || ch.custom_url || ch.id}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        )}
      </div>

      {isLoading ? (
        <DataFetchingLoader compact label="Fetching net channel KPIs…" sublabel="Aggregating watch time, views, and retention…" />
      ) : (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <StatTile
            label="Total Views"
            value={formatMetric(totals?.views ?? 0)}
            subtitle={`${totals?.videos ?? 0} Studio uploads`}
            icon={Eye}
          />
          <StatTile
            label="Watch Time"
            value={formatWatchDuration(totals?.watch_minutes ?? 0)}
            subtitle={`Avg ${formatSeconds(totals?.avg_duration_seconds)}`}
            icon={Clock}
          />
          <StatTile
            label="Avg Retention"
            value={totals?.avg_view_percentage != null ? `${totals.avg_view_percentage.toFixed(1)}%` : "—"}
            subtitle="Average view %"
            icon={Percent}
          />
          <StatTile
            label="Engaged vs Swipe"
            value={totals?.engaged_view_rate != null ? `${totals.engaged_view_rate.toFixed(1)}%` : "—"}
            subtitle={
              totals?.swipe_away_proxy_rate != null
                ? `~${totals.swipe_away_proxy_rate.toFixed(1)}% quick swipe-away`
                : "Needs Shorts engagedViews"
            }
            icon={Radio}
          />
          <StatTile
            label="Engagement"
            value={`${(totals?.engagement_rate ?? 0).toFixed(2)}%`}
            subtitle={`${formatMetric(totals?.likes ?? 0)} likes · ${formatMetric(totals?.shares ?? 0)} shares`}
            icon={ThumbsUp}
          />
          <StatTile
            label="Subscribers"
            value={
              totals?.channel_subscribers != null
                ? formatMetric(totals.channel_subscribers)
                : `+${formatMetric(totals?.subscribers_gained ?? 0)}`
            }
            subtitle={`${(totals?.net_subscribers ?? 0) >= 0 ? "+" : ""}${formatMetric(totals?.net_subscribers ?? 0)} net (${days}d)`}
            icon={Users}
            accent
          />
        </div>
      )}

      {/* Big Main Chart */}
      <div className="rounded-2xl border bg-background p-5 shadow-2xs">
        <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h3 className="text-sm font-semibold">
              {selectedChannelId
                ? `Channel Trend — ${channels.find((c) => c.id === selectedChannelId)?.channel_title || "Selected Channel"}`
                : "Combined Channels Trend"}
            </h3>
            <p className="text-xs text-muted-foreground">
              Daily views, watch time, engaged views, interactions, and subscriber growth over {days} days
            </p>
          </div>
          {activeData && !activeData.analytics_api_available && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded-full border border-amber-300/60 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                {diagnostics[0] || "YouTube Analytics API returned no report — verify API access or reconnect channel"}
              </span>
              <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                <Link href="/publishing?tab=channels">Check Channels</Link>
              </Button>
            </div>
          )}
        </div>

        {chartDaily.length > 0 ? (
          <BigPerformanceChart daily={chartDaily} />
        ) : (
          <div className="flex h-56 flex-col items-center justify-center rounded-xl border border-dashed px-4 text-center text-xs text-muted-foreground">
            <TrendingUp className="mb-2 size-5 opacity-50" aria-hidden />
            <p className="font-medium text-foreground">No daily YouTube Analytics data for this range yet</p>
            <p className="mt-1 max-w-md">
              {diagnostics[0]
                ? diagnostics[0]
                : "Once your connected channels receive views in the selected window, daily watch-time and view graphs appear here automatically."}
            </p>
          </div>
        )}
      </div>

      {/* Retention & Swipe-Away Rate Snapshot Bars */}
      {hasDailyRateCharts && (
        <div className="grid gap-4 md:grid-cols-2">
          <div className="rounded-2xl border bg-background p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold">Average Retention Trend</h3>
                <p className="text-xs text-muted-foreground">Daily average view percentage ({selectedChannel ? selectedChannel.channel_title || "Channel" : "Net All Channels"})</p>
              </div>
              <span className="text-sm font-bold tabular-nums text-brand">
                {totals?.avg_view_percentage != null ? `${totals.avg_view_percentage.toFixed(1)}%` : "—"}
              </span>
            </div>
            <div className="flex h-24 items-end gap-1 pt-2">
              {chartDaily.map((d) => {
                const val = d.avg_view_percentage ?? 0;
                return (
                  <div
                    key={d.date}
                    title={`${d.date}: ${d.avg_view_percentage != null ? `${d.avg_view_percentage.toFixed(1)}%` : "—"}`}
                    className="flex-1 cursor-pointer rounded-t bg-brand/80 transition-all hover:bg-brand"
                    style={{ height: `${Math.max(4, Math.min(100, val))}%` }}
                  />
                );
              })}
            </div>
            <div className="flex justify-between text-[10px] text-muted-foreground tabular-nums">
              <span>{chartDaily[0]?.date}</span>
              <span>{chartDaily[chartDaily.length - 1]?.date}</span>
            </div>
          </div>

          <div className="rounded-2xl border bg-background p-5 space-y-3">
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-sm font-semibold">Engaged vs. Swipe-Away Rate</h3>
                <p className="text-xs text-muted-foreground">Daily swipe-away proxy ({selectedChannel ? selectedChannel.channel_title || "Channel" : "Net All Channels"})</p>
              </div>
              <span className="text-sm font-bold tabular-nums text-foreground">
                {totals?.engaged_view_rate != null ? `${totals.engaged_view_rate.toFixed(1)}% eng` : "—"}
                {totals?.swipe_away_proxy_rate != null ? ` · ${totals.swipe_away_proxy_rate.toFixed(1)}% swipe` : ""}
              </span>
            </div>
            <div className="flex h-24 items-end gap-1 pt-2">
              {chartDaily.map((d) => {
                const val = d.swipe_away_proxy_rate ?? 0;
                return (
                  <div
                    key={d.date}
                    title={`${d.date}: ${d.engaged_view_rate != null ? `${d.engaged_view_rate.toFixed(1)}% engaged` : "—"} / ${d.swipe_away_proxy_rate != null ? `${d.swipe_away_proxy_rate.toFixed(1)}% swipe` : "—"}`}
                    className="flex-1 cursor-pointer rounded-t bg-amber-500/75 transition-all hover:bg-amber-500"
                    style={{ height: `${Math.max(4, Math.min(100, val))}%` }}
                  />
                );
              })}
            </div>
            <div className="flex justify-between text-[10px] text-muted-foreground tabular-nums">
              <span>{chartDaily[0]?.date}</span>
              <span>{chartDaily[chartDaily.length - 1]?.date}</span>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function YouTubeStudioAnalytics({
  userId,
  days,
  selectedChannelId,
  data,
  isLoading,
}: {
  userId: string;
  days: (typeof RANGES)[number];
  selectedChannelId: string | null;
  data?: YouTubeAnalyticsResponse;
  isLoading: boolean;
}) {
  const queryClient = useQueryClient();
  const [deleteTarget, setDeleteTarget] = useState<UploadedVideoStat | null>(null);
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null);

  const deleteMutation = useMutation({
    mutationFn: async ({ itemId, deleteYouTube }: { itemId: string; deleteYouTube: boolean }) => {
      const res = await fetch(`/api/integrations/youtube/items/${encodeURIComponent(itemId)}?delete_youtube=${deleteYouTube}`, {
        method: "DELETE",
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error((body as { detail?: string }).detail || "Delete failed");
      }
      return (await res.json()) as { deleted: boolean; deleted_on_youtube: boolean };
    },
    onSuccess: (result) => {
      setDeleteNotice(
        result.deleted_on_youtube
          ? "Removed video from both YouTube and Clips-Cast-YT."
          : "Removed item from Clips-Cast-YT history.",
      );
      setDeleteTarget(null);
      void queryClient.invalidateQueries({ queryKey: ["youtube-uploaded-analytics", userId] });
    },
  });

  const videos = data?.videos ?? [];
  const byCategory = data?.by_category ?? [];
  const breakdowns = data?.breakdowns ?? {
    devices: [],
    demographics: [],
    traffic_sources: [],
    playback_locations: [],
    countries: [],
  };
  const totals = data?.totals ?? {
    videos: 0,
    views: 0,
    likes: 0,
    comments: 0,
    shares: 0,
    watch_minutes: 0,
    subscribers_gained: 0,
    engagement_rate: 0,
    winning_category: null,
  };

  // Group demographics by age group (summing across genders for clean bar display + gender split)
  const ageGroupSummary = useMemo(() => {
    const map = new Map<string, { age: string; totalPct: number; femalePct: number; malePct: number }>();
    for (const d of breakdowns.demographics) {
      const existing = map.get(d.age_group) ?? { age: d.age_group, totalPct: 0, femalePct: 0, malePct: 0 };
      existing.totalPct += d.viewer_percentage;
      if (d.gender.toLowerCase() === "female") existing.femalePct += d.viewer_percentage;
      if (d.gender.toLowerCase() === "male") existing.malePct += d.viewer_percentage;
      map.set(d.age_group, existing);
    }
    return Array.from(map.values());
  }, [breakdowns.demographics]);

  const videosByChannel = useMemo(() => {
    const grouped = new Map<string, { label: string; items: UploadedVideoStat[] }>();
    for (const v of videos) {
      const key = v.social_account_id || v.channel_title || "unknown";
      const cur = grouped.get(key);
      if (cur) cur.items.push(v);
      else grouped.set(key, { label: v.channel_title || "YouTube Channel", items: [v] });
    }
    return grouped;
  }, [videos]);

  if (isLoading) {
    return <DataFetchingLoader compact label="Fetching detailed breakdowns…" sublabel="Loading traffic, devices, and audience…" />;
  }

  return (
    <div className="space-y-8">
      {/* Reach, Devices, Geographies, Audience & Category Breakdown Grid */}
      <div className="grid gap-6 md:grid-cols-2">
        {/* Traffic Sources (Reach) & Playback Locations */}
        <section className="rounded-2xl border bg-background p-5 space-y-4">
          <div>
            <h3 className="text-sm font-semibold">Reach &amp; Traffic Sources</h3>
            <p className="text-xs text-muted-foreground">Where viewers discover your videos (Shorts feed, Search, Browse, Suggested).</p>
          </div>
          {breakdowns.traffic_sources.length > 0 ? (
            <div className="space-y-2.5">
              {breakdowns.traffic_sources.slice(0, 7).map((src) => {
                const maxViews = Math.max(1, ...breakdowns.traffic_sources.map((s) => s.views));
                const pct = Math.min(100, Math.round((src.views / maxViews) * 100));
                return (
                  <div key={src.source} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-foreground">{prettyTrafficLabel(src.source)}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {formatMetric(src.views)} views · {formatWatchDuration(src.watch_minutes)}
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                      <div className="h-full rounded-full bg-brand transition-[width] duration-500" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="rounded-xl border border-dashed py-8 text-center text-xs text-muted-foreground">
              Traffic source breakdown appears once YouTube Analytics reports views in this window.
            </p>
          )}
          {breakdowns.playback_locations.length > 0 && (
            <div className="border-t pt-3">
              <p className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Playback Locations</p>
              <div className="flex flex-wrap gap-2">
                {breakdowns.playback_locations.slice(0, 5).map((loc) => (
                  <span key={loc.location} className="inline-flex items-center gap-1.5 rounded-full border bg-muted/30 px-2.5 py-1 text-xs tabular-nums">
                    <span className="font-medium">{prettyTrafficLabel(loc.location)}</span>
                    <span className="text-muted-foreground">{formatMetric(loc.views)}</span>
                  </span>
                ))}
              </div>
            </div>
          )}
        </section>

        {/* Device Breakdown */}
        <section className="rounded-2xl border bg-background p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold">Devices &amp; Screens</h3>
              <p className="text-xs text-muted-foreground">Views and watch time by viewer device type.</p>
            </div>
            <MonitorSmartphone className="size-4 text-brand" aria-hidden />
          </div>
          {breakdowns.devices.length > 0 ? (
            <div className="space-y-2.5">
              {breakdowns.devices.map((dev) => {
                const totalDevViews = Math.max(1, breakdowns.devices.reduce((a, b) => a + b.views, 0));
                const share = Math.round((dev.views / totalDevViews) * 100);
                return (
                  <div key={dev.device} className="space-y-1">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-foreground">{prettyTrafficLabel(dev.device)}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {share}% · {formatMetric(dev.views)} views · {formatWatchDuration(dev.watch_minutes)}
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                      <div className="h-full rounded-full bg-brand transition-[width] duration-500" style={{ width: `${share}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="rounded-xl border border-dashed py-8 text-center text-xs text-muted-foreground">
              Device breakdown appears once YouTube Analytics reports device telemetry.
            </p>
          )}
        </section>

        {/* Audience Age Group & Gender */}
        <section className="rounded-2xl border bg-background p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold">Audience Age Group &amp; Demographics</h3>
              <p className="text-xs text-muted-foreground">Logged-in viewer distribution across age brackets.</p>
            </div>
            <Users className="size-4 text-brand" aria-hidden />
          </div>
          {ageGroupSummary.length > 0 ? (
            <div className="space-y-2.5">
              {ageGroupSummary.map((row) => (
                <div key={row.age} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-foreground">{prettyAgeGroup(row.age)} yrs</span>
                    <span className="tabular-nums text-muted-foreground">
                      {row.totalPct.toFixed(1)}%
                      {(row.femalePct > 0 || row.malePct > 0) && ` (${row.malePct.toFixed(0)}% M · ${row.femalePct.toFixed(0)}% F)`}
                    </span>
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                    <div className="h-full rounded-full bg-brand transition-[width] duration-500" style={{ width: `${Math.min(100, row.totalPct)}%` }} />
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="rounded-xl border border-dashed py-8 text-center text-xs text-muted-foreground">
              YouTube requires sufficient demographic sample size before exposing age &amp; gender percentages.
            </p>
          )}
        </section>

        {/* Category Breakdown */}
        <section className="rounded-2xl border bg-background p-5 space-y-4">
          <div>
            <h3 className="text-sm font-semibold">Category Performance</h3>
            <p className="text-xs text-muted-foreground">
              Published uploads grouped by YouTube category{selectedChannelId ? " for this channel" : " across channels"}.
            </p>
          </div>
          {byCategory.length > 0 ? (
            <div className="space-y-2.5">
              {byCategory.map((cat) => {
                const maxCatViews = Math.max(1, ...byCategory.map((c) => c.views));
                const pct = Math.min(100, Math.round((cat.views / maxCatViews) * 100));
                return (
                  <div key={cat.category} className="space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-foreground">{cat.category}</span>
                      <span className="text-muted-foreground tabular-nums">
                        {formatMetric(cat.views)} views · {cat.videos} uploads · {cat.engagement_rate.toFixed(1)}% eng
                      </span>
                    </div>
                    <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                      <div className="h-full rounded-full bg-brand transition-[width] duration-500 ease-out" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex h-36 flex-col items-center justify-center rounded-xl border border-dashed px-4 text-center text-xs text-muted-foreground">
              <Flame className="mb-2 size-5 opacity-50" aria-hidden />
              <p className="font-medium text-foreground">Category insights appear after first upload</p>
            </div>
          )}
        </section>

        {/* Top Geographies (Countries) */}
        <section className="rounded-2xl border bg-background p-5 space-y-4 md:col-span-2">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold">Top Geographies</h3>
              <p className="text-xs text-muted-foreground">
                Countries &amp; territories watching your videos{selectedChannelId ? " on this channel" : " across all channels"}.
              </p>
            </div>
            <Globe className="size-4 text-brand" aria-hidden />
          </div>
          {(breakdowns.countries ?? []).length > 0 ? (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {(breakdowns.countries ?? []).slice(0, 9).map((geo) => {
                const maxGeoViews = Math.max(1, ...(breakdowns.countries ?? []).map((g) => g.views));
                const pct = Math.min(100, Math.round((geo.views / maxGeoViews) * 100));
                return (
                  <div key={geo.country} className="cursor-pointer space-y-1 rounded-xl border bg-muted/20 p-3 transition-colors hover:border-brand/40">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate font-semibold text-foreground">{formatCountryName(geo.country)}</span>
                      <span className="shrink-0 tabular-nums text-muted-foreground">
                        {formatMetric(geo.views)} views · {formatWatchDuration(geo.watch_minutes)}
                        {geo.avg_view_percentage != null ? ` · ${geo.avg_view_percentage.toFixed(1)}%` : ""}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div className="h-full rounded-full bg-brand transition-[width] duration-500" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <p className="rounded-xl border border-dashed py-8 text-center text-xs text-muted-foreground">
              Geography breakdown appears once YouTube Analytics reports regional viewership.
            </p>
          )}
        </section>
      </div>

      {/* Publishing History — grouped by channel */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-base font-semibold">Published Videos &amp; Retention</h3>
            <p className="text-xs text-muted-foreground">
              Per-video views, engaged view vs. swipe-away proxy rate, average retention %, watch time, and live status.
            </p>
          </div>
          {totals.videos > 0 && (
            <p className="text-xs text-muted-foreground tabular-nums">
              {totals.videos} videos · {formatMetric(totals.views)} views · {formatMetric(totals.likes)} likes · {formatMetric(totals.comments)} comments
            </p>
          )}
        </div>

        {deleteNotice && (
          <div role="status" className="rounded-xl border border-emerald-300/60 bg-emerald-50/70 px-4 py-2.5 text-xs text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200">
            {deleteNotice}
          </div>
        )}

        {videos.length === 0 ? (
          <div className="rounded-2xl border border-dashed bg-background p-8 text-center text-sm text-muted-foreground">
            <div className="mx-auto mb-4 flex size-14 items-center justify-center rounded-full bg-muted/50">
              <Film className="size-6 text-muted-foreground" />
            </div>
            <h4 className="text-sm font-semibold text-foreground">No published YouTube videos yet</h4>
            <p className="mt-1 text-sm text-muted-foreground">
              Publish clips from your Publishing Center to track per-video retention and engagement here.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-2xl border bg-background">
            <table className="w-full text-sm">
              <thead className={TABLE_HEAD}>
                <tr>
                  <th scope="col" className="px-3.5 py-2.5 font-medium">Video</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium">Channel &amp; Genre</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium text-right">Published</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium text-center">Status</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium text-right">Views</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium text-right">Engaged / Retention</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium text-right">Likes</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium text-right">Eng.</th>
                  <th scope="col" className="px-3.5 py-2.5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y tabular-nums">
                {videosByChannel.size > 1
                  ? Array.from(videosByChannel.entries()).flatMap(([channelKey, group]) => [
                      <tr key={`channel-header-${channelKey}`} className="bg-muted/30">
                        <td colSpan={9} className="px-3.5 py-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                          {group.label} ({group.items.length})
                        </td>
                      </tr>,
                      ...group.items.map((v) => renderVideoRow(v)),
                    ])
                  : videos.map((v) => renderVideoRow(v))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Dialog open={deleteTarget !== null} onOpenChange={(open) => { if (!open && !deleteMutation.isPending) setDeleteTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove Published Video</DialogTitle>
            <DialogDescription>
              Choose whether to remove &ldquo;{deleteTarget?.title}&rdquo; only from your Clips-Cast-YT history or permanently delete it from YouTube as well.
            </DialogDescription>
          </DialogHeader>
          {deleteMutation.isError && (
            <p className="text-xs text-destructive">
              {deleteMutation.error instanceof Error ? deleteMutation.error.message : "Failed to delete video."}
            </p>
          )}
          <DialogFooter className="flex-col gap-2 sm:flex-row">
            <Button
              type="button"
              variant="outline"
              disabled={deleteMutation.isPending || !deleteTarget}
              onClick={() => deleteTarget && deleteMutation.mutate({ itemId: deleteTarget.id, deleteYouTube: false })}
            >
              Remove from Studio Only
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={deleteMutation.isPending || !deleteTarget}
              onClick={() => deleteTarget && deleteMutation.mutate({ itemId: deleteTarget.id, deleteYouTube: true })}
            >
              {deleteMutation.isPending ? <Loader2 className="mr-1.5 size-3.5 animate-spin" /> : null}
              Delete from YouTube &amp; Studio
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );

  function renderVideoRow(v: UploadedVideoStat) {
    return (
      <tr key={v.id} className="transition-colors hover:bg-muted/25">
        <td className="max-w-md px-3.5 py-3">
          <p className="truncate font-medium text-foreground">{v.title}</p>
          {v.description && (
            <p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{v.description}</p>
          )}
        </td>
        <td className="px-3.5 py-3 text-xs">
          <p className="font-medium text-foreground">{v.channel_title || "YouTube"}</p>
          {v.category_name && <p className="text-muted-foreground">{v.category_name}</p>}
        </td>
        <td className="px-3.5 py-3 text-right text-xs text-muted-foreground">
          {v.published_at ? (
            <time dateTime={v.published_at}>
              {new Date(v.published_at).toLocaleString(undefined, {
                year: "numeric", month: "short", day: "numeric",
                hour: "2-digit", minute: "2-digit",
              })}
            </time>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
        </td>
        <td className="px-3.5 py-3 text-center text-xs">
          {v.deleted_on_youtube ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-300">
              <AlertTriangle className="size-3" aria-hidden />
              Removed on YT
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 font-medium text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300">
              Live
            </span>
          )}
        </td>
        <td className="px-3.5 py-3 text-right font-medium">{formatMetric(v.views)}</td>
        <td className="px-3.5 py-3 text-right text-xs">
          {v.engaged_view_rate != null ? (
            <span>{v.engaged_view_rate.toFixed(1)}% eng</span>
          ) : v.avg_view_percentage != null ? (
            <span>{v.avg_view_percentage.toFixed(1)}% ret</span>
          ) : (
            <span className="text-muted-foreground">—</span>
          )}
          {v.avg_view_percentage != null && v.engaged_view_rate != null && (
            <span className="block text-[11px] text-muted-foreground">{v.avg_view_percentage.toFixed(1)}% ret</span>
          )}
        </td>
        <td className="px-3.5 py-3 text-right">{formatMetric(v.likes)}</td>
        <td className="px-3.5 py-3 text-right text-xs text-muted-foreground">
          {(v.engagement_rate ?? 0).toFixed(1)}%
        </td>
        <td className="px-3.5 py-3 text-right">
          <div className="inline-flex items-center gap-1">
            <Button asChild size="sm" variant="ghost" className="h-7 px-2 text-xs">
              <a href={v.youtube_video_url} target="_blank" rel="noopener noreferrer">
                Watch <ExternalLink className="ml-1 size-3" />
              </a>
            </Button>
            <Button
              type="button"
              size="icon"
              variant="ghost"
              onClick={() => {
                setDeleteNotice(null);
                setDeleteTarget(v);
              }}
              aria-label={`Remove ${v.title}`}
              className="size-7 text-muted-foreground hover:text-destructive"
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
        </td>
      </tr>
    );
  }
}

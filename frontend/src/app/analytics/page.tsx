"use client";

import { useMemo, useState } from "react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import {
  AlertTriangle,
  Award,
  BarChart3,
  Check,
  Clock,
  Copy,
  ExternalLink,
  Eye,
  Flame,
  Loader2,
  Scissors,
  Search,
  Sparkles,
  ThumbsUp,
  Trash2,
  TrendingUp,
  Users,
  Youtube,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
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

const SECTION_HEADING = "mb-3 text-xs font-semibold uppercase tracking-wider text-muted-foreground";
const TABLE_HEAD = "bg-muted/50 text-left text-xs text-muted-foreground";
const PAGE = "mx-auto w-full max-w-6xl px-4 py-8 sm:px-8 md:py-10";

function sum(values: (number | null)[]): number {
  return values.reduce<number>((total, value) => total + (value ?? 0), 0);
}

function StatTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border bg-background p-4">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-semibold tabular-nums">{value}</p>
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
  // The last chart stays up while another range loads, and when that range fails to load.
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
          <Skeleton className="h-[200px] w-full" />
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

export default function AnalyticsPage() {
  const t = useTranslations("analytics");
  const locale = useLocale();
  const { data: session, isPending } = useSession();
  const socialAccess = useSocialAccess(Boolean(session?.user?.id));
  const userId = session?.user?.id;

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
  // A failed background refresh keeps the figures already on screen.
  const error = performanceQuery.error && !performance
    ? performanceQuery.error.message || t("loadError")
    : null;

  if (isPending) {
    return (
      <main className={PAGE}>
        <Skeleton className="h-64 w-full" />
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

  return (
    <main className={PAGE}>
      <div data-tour="analytics-header" className="mb-8 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="mb-1.5 inline-flex items-center gap-1.5 rounded-full border border-brand/25 bg-brand/8 px-2.5 py-0.5 text-[11px] font-semibold text-brand">
            <BarChart3 className="size-3" aria-hidden />
            Studio Intelligence
          </div>
          <h1 className="font-display text-3xl font-bold tracking-tight">Niche &amp; Channel Analytics</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Track watch time, spotlight winning YouTube genres, discover trending source videos, and manage live uploads.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button asChild variant="outline" size="sm">
            <Link href="/publishing">Publishing Center</Link>
          </Button>
          <Button asChild size="sm" className="bg-brand text-brand-foreground hover:bg-brand/90">
            <Link href="/">
              <Scissors className="mr-1.5 size-3.5" aria-hidden />
              Create Clips
            </Link>
          </Button>
        </div>
      </div>

      {session?.user?.id && <YouTubeStudioAnalytics userId={session.user.id} />}

      {socialAccess === true && performance && performance.total_published > 0 && (
        <div className="mt-12 space-y-10 border-t pt-10">
          <div>
            <h2 className="font-display text-xl font-bold tracking-tight">Multi-Platform Distribution</h2>
            <p className="mt-1 text-xs text-muted-foreground">Cross-channel social post telemetry connected via your social accounts.</p>
          </div>
          <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <StatTile label={t("publishedClips")} value={formatMetric(performance.total_published)} />
            <StatTile label={t("views")} value={formatMetric(sum(performance.by_provider.map((row) => row.total_views)))} />
            <StatTile label={t("likes")} value={formatMetric(sum(performance.by_provider.map((row) => row.total_likes)))} />
            <StatTile label={t("comments")} value={formatMetric(sum(performance.by_provider.map((row) => row.total_comments)))} />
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
                    <p className="text-xs text-muted-foreground">{
                      row.bucket === "under_20s" || row.bucket === "20_to_35s" || row.bucket === "35_to_50s" || row.bucket === "over_50s"
                        ? t(`duration.${row.bucket}`)
                        : row.bucket
                    }</p>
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

interface UploadedVideoStat {
  id: string;
  youtube_video_id: string;
  youtube_video_url: string;
  title: string;
  description?: string | null;
  channel_title?: string | null;
  published_at?: string | null;
  language?: string | null;
  category_name?: string | null;
  views: number;
  likes: number;
  comments: number;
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
  watch_minutes: number;
  likes: number;
  comments: number;
}

interface YouTubeAnalyticsResponse {
  videos: UploadedVideoStat[];
  by_category: CategoryStat[];
  daily: DailyYouTubePoint[];
  analytics_api_available: boolean;
  totals: {
    videos: number;
    views: number;
    likes: number;
    comments: number;
    watch_minutes: number;
    subscribers_gained: number;
    engagement_rate: number;
    winning_category?: string | null;
  };
}

interface TrendingVideo {
  video_id: string;
  url: string;
  title: string;
  channel_title?: string | null;
  category_id?: string | null;
  published_at?: string | null;
  thumbnail_url?: string | null;
  views: number;
  likes: number;
  comments: number;
  engagement_rate: number;
}

const DISCOVER_CATEGORIES = [
  { id: "", label: "All Categories" },
  { id: "20", label: "Gaming" },
  { id: "28", label: "Science & Technology" },
  { id: "27", label: "Education" },
  { id: "24", label: "Entertainment" },
  { id: "22", label: "People & Blogs" },
  { id: "17", label: "Sports" },
  { id: "10", label: "Music" },
  { id: "23", label: "Comedy" },
  { id: "25", label: "News & Politics" },
  { id: "26", label: "Howto & Style" },
  { id: "1", label: "Film & Animation" },
  { id: "19", label: "Travel & Events" },
] as const;

const DISCOVER_REGIONS = [
  { code: "IN", label: "India (IN)" },
  { code: "US", label: "United States (US)" },
  { code: "GB", label: "United Kingdom (GB)" },
  { code: "CA", label: "Canada (CA)" },
  { code: "AU", label: "Australia (AU)" },
] as const;

const CATEGORY_NAME_TO_ID: Record<string, string> = {
  gaming: "20",
  "science & technology": "28",
  "science & tech": "28",
  education: "27",
  entertainment: "24",
  "people & blogs": "22",
  sports: "17",
  music: "10",
  comedy: "23",
  "news & politics": "25",
  "howto & style": "26",
  "film & animation": "1",
  "travel & events": "19",
};

function DailyTrendSvgChart({ daily }: { daily: DailyYouTubePoint[] }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [metric, setMetric] = useState<"views" | "watch_minutes">("views");

  const values = daily.map((d) => (metric === "views" ? d.views : d.watch_minutes));
  const maxVal = Math.max(1, ...values);
  const width = 760;
  const height = 210;
  const padX = 20;
  const padY = 20;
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

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-4 text-xs">
          {active && (
            <div className="flex flex-wrap items-center gap-3 tabular-nums">
              <span className="font-semibold text-foreground">{active.item.date}</span>
              <span className="font-medium text-brand">
                {formatMetric(active.item.views)} views
              </span>
              <span className="text-muted-foreground">
                {active.item.watch_minutes.toFixed(1)} watch min
              </span>
              <span className="text-muted-foreground">
                {formatMetric(active.item.likes)} likes
              </span>
            </div>
          )}
        </div>
        <div className="inline-flex rounded-lg border bg-muted/40 p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setMetric("views")}
            className={cn(
              "rounded-md px-2.5 py-1 font-medium transition-colors",
              metric === "views" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            Views
          </button>
          <button
            type="button"
            onClick={() => setMetric("watch_minutes")}
            className={cn(
              "rounded-md px-2.5 py-1 font-medium transition-colors",
              metric === "watch_minutes" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            Watch Time (min)
          </button>
        </div>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="h-52 w-full overflow-visible"
        role="img"
        aria-label="Daily YouTube performance trend chart"
      >
        <defs>
          <linearGradient id="yt-area-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--brand)" stopOpacity="0.32" />
            <stop offset="100%" stopColor="var(--brand)" stopOpacity="0.02" />
          </linearGradient>
        </defs>
        {[0, 0.25, 0.5, 0.75, 1].map((step) => {
          const y = padY + innerH * (1 - step);
          return (
            <line
              key={step}
              x1={padX}
              x2={width - padX}
              y1={y}
              y2={y}
              stroke="currentColor"
              strokeOpacity="0.09"
              strokeDasharray="3 4"
            />
          );
        })}
        {areaPath && <path d={areaPath} fill="url(#yt-area-grad)" />}
        {linePath && (
          <path
            d={linePath}
            fill="none"
            stroke="var(--brand)"
            strokeWidth="2.5"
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
                r={isActive ? 5 : 2.5}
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
    </div>
  );
}

function CategoryShineBarChart({
  categories,
  onExploreCategory,
}: {
  categories: CategoryStat[];
  onExploreCategory: (categoryName: string) => void;
}) {
  const maxViews = Math.max(1, ...categories.map((c) => c.views));
  const leader = categories[0];

  return (
    <div className="space-y-4">
      {leader && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-brand/25 bg-brand/6 px-4 py-3 text-xs">
          <div className="flex items-center gap-2.5">
            <span className="flex size-8 items-center justify-center rounded-lg bg-brand/15 text-brand">
              <Award className="size-4" aria-hidden />
            </span>
            <div>
              <p className="font-semibold text-foreground">
                Shining Niche: <span className="text-brand">{leader.category}</span>
              </p>
              <p className="text-muted-foreground">
                {formatMetric(leader.avg_views)} avg views/clip · {leader.engagement_rate.toFixed(2)}% engagement across {leader.videos} uploads — double down here for higher channel velocity.
              </p>
            </div>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onExploreCategory(leader.category)}
            className="h-8 border-brand/30 text-xs hover:border-brand"
          >
            <Flame className="mr-1.5 size-3.5 text-brand" aria-hidden />
            Find Trending in {leader.category}
          </Button>
        </div>
      )}

      <div className="space-y-3">
        {categories.map((cat, idx) => {
          const widthPct = Math.max(6, Math.round((cat.views / maxViews) * 100));
          return (
            <div key={cat.category} className="group space-y-1.5 rounded-lg p-2 transition-colors hover:bg-muted/40">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2">
                  <span className="inline-flex size-5 items-center justify-center rounded-md bg-muted text-[11px] font-semibold tabular-nums">
                    {idx + 1}
                  </span>
                  <span className="font-semibold text-foreground">{cat.category}</span>
                  <span className="rounded-full border px-2 py-0.5 text-[10px] text-muted-foreground tabular-nums">
                    {cat.videos} {cat.videos === 1 ? "video" : "videos"}
                  </span>
                </div>
                <div className="flex items-center gap-3 text-muted-foreground tabular-nums">
                  <span>{formatMetric(cat.views)} views</span>
                  <span>{formatMetric(cat.avg_views)} avg</span>
                  <span className="font-medium text-foreground">{cat.engagement_rate.toFixed(2)}% eng</span>
                  <button
                    type="button"
                    onClick={() => onExploreCategory(cat.category)}
                    className="text-[11px] font-medium text-brand opacity-80 hover:underline group-hover:opacity-100"
                  >
                    Explore →
                  </button>
                </div>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full bg-brand transition-[width] duration-500 ease-out motion-reduce:transition-none"
                  style={{ width: `${widthPct}%`, opacity: Math.max(0.45, 1 - idx * 0.1) }}
                />
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function YouTubeStudioAnalytics({ userId }: { userId: string }) {
  const queryClient = useQueryClient();
  const [days, setDays] = useState<(typeof RANGES)[number]>(30);
  const [regionCode, setRegionCode] = useState("IN");
  const [discoverCategory, setDiscoverCategory] = useState("");
  const [searchInput, setSearchInput] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<UploadedVideoStat | null>(null);
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null);

  const analyticsQuery = useQuery({
    queryKey: ["youtube-uploaded-analytics", userId, days],
    queryFn: async (): Promise<YouTubeAnalyticsResponse> => {
      const res = await fetch(`/api/integrations/youtube/analytics?days=${days}`, { cache: "no-store" });
      if (!res.ok) {
        return {
          videos: [],
          by_category: [],
          daily: [],
          analytics_api_available: false,
          totals: {
            videos: 0,
            views: 0,
            likes: 0,
            comments: 0,
            watch_minutes: 0,
            subscribers_gained: 0,
            engagement_rate: 0,
            winning_category: null,
          },
        };
      }
      return (await res.json()) as YouTubeAnalyticsResponse;
    },
    placeholderData: keepPreviousData,
  });

  const discoverQuery = useQuery({
    queryKey: ["youtube-discover-trends", regionCode, discoverCategory, appliedQuery],
    queryFn: async () => {
      const params = new URLSearchParams({
        regionCode,
        limit: "9",
      });
      if (discoverCategory) params.set("categoryId", discoverCategory);
      if (appliedQuery.trim()) params.set("query", appliedQuery.trim());
      const res = await fetch(`/api/integrations/youtube/discover?${params.toString()}`, { cache: "no-store" });
      if (!res.ok) return { configured: false, videos: [] as TrendingVideo[] };
      return (await res.json()) as { configured: boolean; videos: TrendingVideo[] };
    },
    placeholderData: keepPreviousData,
  });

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

  const data = analyticsQuery.data;
  const videos = data?.videos ?? [];
  const byCategory = data?.by_category ?? [];
  const daily = data?.daily ?? [];
  const totals = data?.totals ?? {
    videos: 0,
    views: 0,
    likes: 0,
    comments: 0,
    watch_minutes: 0,
    subscribers_gained: 0,
    engagement_rate: 0,
    winning_category: null,
  };

  const trendingVideos = useMemo(() => discoverQuery.data?.videos ?? [], [discoverQuery.data]);

  const handleExploreCategory = (categoryName: string) => {
    const mappedId = CATEGORY_NAME_TO_ID[categoryName.trim().toLowerCase()] ?? "";
    setDiscoverCategory(mappedId);
    if (!mappedId && categoryName.trim()) {
      setSearchInput(categoryName);
      setAppliedQuery(categoryName);
    } else {
      setSearchInput("");
      setAppliedQuery("");
    }
    document.getElementById("trending-niche-finder")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleCopyUrl = async (video: TrendingVideo) => {
    try {
      await navigator.clipboard.writeText(video.url);
      setCopiedId(video.video_id);
      setTimeout(() => setCopiedId((prev) => (prev === video.video_id ? null : prev)), 1800);
    } catch {
      // clipboard blocked
    }
  };

  return (
    <div className="space-y-8">
      {/* KPI Strip */}
      <section aria-label="YouTube key performance indicators">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <h2 className={SECTION_HEADING}>YouTube Channel Performance</h2>
          <ToggleGroup
            type="single"
            size="sm"
            variant="outline"
            value={String(days)}
            onValueChange={(value) => value && setDays(Number(value) as (typeof RANGES)[number])}
            aria-label="Analytics range"
          >
            {RANGES.map((option) => (
              <ToggleGroupItem key={option} value={String(option)} className="px-2.5 text-xs">
                {option}d
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>

        {analyticsQuery.isPending && !data ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} className="h-24 rounded-xl" />)}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            <div className="rounded-xl border bg-background p-4 shadow-2xs transition-shadow hover:shadow-xs">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Total Views</span>
                <Eye className="size-3.5 text-brand" aria-hidden />
              </div>
              <p className="mt-1.5 text-2xl font-bold tabular-nums">{formatMetric(totals.views)}</p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">{totals.videos} uploaded videos</p>
            </div>

            <div className="rounded-xl border bg-background p-4 shadow-2xs transition-shadow hover:shadow-xs">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Watch Time</span>
                <Clock className="size-3.5 text-brand" aria-hidden />
              </div>
              <p className="mt-1.5 text-2xl font-bold tabular-nums">{formatMetric(Math.round(totals.watch_minutes))}m</p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">Last {days} days</p>
            </div>

            <div className="rounded-xl border bg-background p-4 shadow-2xs transition-shadow hover:shadow-xs">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Engagement Rate</span>
                <ThumbsUp className="size-3.5 text-brand" aria-hidden />
              </div>
              <p className="mt-1.5 text-2xl font-bold tabular-nums">{totals.engagement_rate.toFixed(2)}%</p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">
                {formatMetric(totals.likes)} likes · {formatMetric(totals.comments)} comments
              </p>
            </div>

            <div className="rounded-xl border bg-background p-4 shadow-2xs transition-shadow hover:shadow-xs">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>Subscribers</span>
                <Users className="size-3.5 text-brand" aria-hidden />
              </div>
              <p className="mt-1.5 text-2xl font-bold tabular-nums">+{formatMetric(totals.subscribers_gained)}</p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">Net gained ({days}d)</p>
            </div>

            <div className="col-span-2 rounded-xl border border-brand/25 bg-brand/5 p-4 shadow-2xs sm:col-span-1">
              <div className="flex items-center justify-between text-xs font-medium text-brand">
                <span>Top Genre</span>
                <Sparkles className="size-3.5" aria-hidden />
              </div>
              <p className="mt-1.5 truncate text-xl font-bold text-foreground">
                {totals.winning_category || "Collecting data"}
              </p>
              <p className="mt-0.5 text-[11px] text-muted-foreground">Highest total views</p>
            </div>
          </div>
        )}
      </section>

      {/* Daily Chart + Category Breakdown Grid */}
      <div className="grid gap-6 lg:grid-cols-12">
        <section className="rounded-2xl border bg-background p-5 lg:col-span-7">
          <div className="mb-4 flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold">Views &amp; Watch Time Velocity</h3>
              <p className="text-xs text-muted-foreground">
                Daily YouTube Analytics time-series over the past {days} days
              </p>
            </div>
            {data && !data.analytics_api_available && (
              <span className="rounded-full border border-amber-300/60 bg-amber-50 px-2.5 py-0.5 text-[11px] font-medium text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                Reconnect YT for Watch Time
              </span>
            )}
          </div>
          {daily.length > 0 ? (
            <DailyTrendSvgChart daily={daily} />
          ) : (
            <div className="flex h-48 flex-col items-center justify-center rounded-xl border border-dashed px-4 text-center text-xs text-muted-foreground">
              <TrendingUp className="mb-2 size-5 opacity-50" aria-hidden />
              <p className="font-medium text-foreground">No daily watch-time points yet</p>
              <p className="mt-1 max-w-sm">
                Enable YouTube Analytics API in Google Cloud Console and reconnect your channel under Publishing Center to unlock daily watch minutes and subscriber gains.
              </p>
            </div>
          )}
        </section>

        <section className="rounded-2xl border bg-background p-5 lg:col-span-5">
          <div className="mb-4">
            <h3 className="text-sm font-semibold">Shining Genres &amp; Topic Focus</h3>
            <p className="text-xs text-muted-foreground">
              Categories ranked by total views &amp; engagement across your scheduled batches
            </p>
          </div>
          {byCategory.length > 0 ? (
            <CategoryShineBarChart categories={byCategory} onExploreCategory={handleExploreCategory} />
          ) : (
            <div className="flex h-48 flex-col items-center justify-center rounded-xl border border-dashed px-4 text-center text-xs text-muted-foreground">
              <Flame className="mb-2 size-5 opacity-50" aria-hidden />
              <p className="font-medium text-foreground">Genre insights appear after first upload</p>
              <p className="mt-1">Schedule batch clips with a YouTube category to compare Gaming, Tech, Blogs, and Education velocity.</p>
            </div>
          )}
        </section>
      </div>

      {/* Trending / Shining Niche Videos Finder */}
      <section id="trending-niche-finder" className="rounded-2xl border bg-background p-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <div className="flex items-center gap-2">
              <Flame className="size-4 text-brand" aria-hidden />
              <h2 className="text-base font-semibold">Trending &amp; Shining Niche Finder</h2>
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Spot high-engagement YouTube videos in any niche and send them directly to your clipping pipeline or agent.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Trending region"
              value={regionCode}
              onChange={(e) => setRegionCode(e.target.value)}
              className="h-9 rounded-lg border border-border bg-background px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {DISCOVER_REGIONS.map((r) => (
                <option key={r.code} value={r.code}>{r.label}</option>
              ))}
            </select>
            <select
              aria-label="Trending category"
              value={discoverCategory}
              onChange={(e) => setDiscoverCategory(e.target.value)}
              className="h-9 rounded-lg border border-border bg-background px-2.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {DISCOVER_CATEGORIES.map((c) => (
                <option key={c.id} value={c.id}>{c.label}</option>
              ))}
            </select>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setAppliedQuery(searchInput.trim());
              }}
              className="flex items-center gap-1.5"
            >
              <div className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder="Keyword (optional)..."
                  aria-label="Niche search keyword"
                  className="h-9 w-44 pl-8 text-xs sm:w-52"
                />
              </div>
              <Button type="submit" size="sm" variant="secondary" className="h-9 text-xs">
                Find
              </Button>
            </form>
          </div>
        </div>

        <div className="mt-5">
          {discoverQuery.isPending ? (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {[0, 1, 2].map((i) => <Skeleton key={i} className="h-60 rounded-xl" />)}
            </div>
          ) : discoverQuery.data && !discoverQuery.data.configured ? (
            <div className="rounded-xl border border-dashed p-6 text-center text-xs text-muted-foreground">
              Connect a YouTube channel or set <code className="font-mono">GOOGLE_API_KEY</code> to discover live trending videos in this workspace.
            </div>
          ) : trendingVideos.length === 0 ? (
            <div className="rounded-xl border border-dashed p-6 text-center text-xs text-muted-foreground">
              No trending results returned for this filter. Try switching region or clearing the keyword filter.
            </div>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {trendingVideos.map((v) => {
                const clipHref = `/?url=${encodeURIComponent(v.url)}${v.category_id ? `&category=${encodeURIComponent(v.category_id)}` : ""}`;
                return (
                  <div
                    key={v.video_id}
                    className="group flex flex-col overflow-hidden rounded-xl border bg-card transition-[transform,box-shadow] duration-200 hover:-translate-y-0.5 hover:shadow-md motion-reduce:transform-none"
                  >
                    <div className="relative aspect-video bg-muted">
                      {v.thumbnail_url ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={v.thumbnail_url} alt="" className="size-full object-cover" />
                      ) : (
                        <div className="flex size-full items-center justify-center text-muted-foreground">
                          <Youtube className="size-8 opacity-40" />
                        </div>
                      )}
                      <span className="absolute right-2 top-2 rounded-full bg-black/75 px-2 py-0.5 text-[10px] font-semibold text-white tabular-nums">
                        {v.engagement_rate.toFixed(1)}% eng
                      </span>
                    </div>
                    <div className="flex flex-1 flex-col p-3.5">
                      <h3 className="line-clamp-2 text-sm font-semibold leading-snug text-foreground">
                        {v.title}
                      </h3>
                      <p className="mt-1 truncate text-xs text-muted-foreground">
                        {v.channel_title || "YouTube Creator"}
                      </p>
                      <div className="mt-2.5 flex items-center gap-3 text-[11px] text-muted-foreground tabular-nums">
                        <span>{formatMetric(v.views)} views</span>
                        <span>{formatMetric(v.likes)} likes</span>
                        <span>{formatMetric(v.comments)} comments</span>
                      </div>
                      <div className="mt-3 flex items-center gap-2 border-t pt-3">
                        <Button asChild size="sm" className="h-8 flex-1 bg-brand text-xs text-brand-foreground hover:bg-brand/90">
                          <Link href={clipHref}>
                            <Scissors className="mr-1.5 size-3.5" aria-hidden />
                            Clip Now
                          </Link>
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => void handleCopyUrl(v)}
                          aria-label={`Copy URL for ${v.title}`}
                          className="h-8 px-2.5 text-xs"
                        >
                          {copiedId === v.video_id ? <Check className="size-3.5 text-emerald-600" /> : <Copy className="size-3.5" />}
                        </Button>
                        <Button asChild size="icon" variant="ghost" className="size-8">
                          <a href={v.url} target="_blank" rel="noopener noreferrer" aria-label={`Watch ${v.title} on YouTube`}>
                            <ExternalLink className="size-3.5" />
                          </a>
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Uploaded Videos Table + Two-Way Delete */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">Uploaded YouTube Videos</h2>
            <p className="text-xs text-muted-foreground">
              Two-way sync checks if a video was removed directly inside YouTube Studio, or lets you delete from both platforms.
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
            No published YouTube batch videos yet. Schedule uploads from{" "}
            <Link href="/publishing" className="font-medium text-foreground underline underline-offset-4">
              Publishing Center
            </Link>{" "}
            to inspect live stats and two-way sync status here.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-2xl border bg-background">
            <table className="w-full text-sm">
              <thead className={TABLE_HEAD}>
                <tr>
                  <th className="px-3.5 py-2.5 font-medium">Video &amp; Description</th>
                  <th className="px-3.5 py-2.5 font-medium">Channel &amp; Genre</th>
                  <th className="px-3.5 py-2.5 font-medium">Status</th>
                  <th className="px-3.5 py-2.5 font-medium text-right">Views</th>
                  <th className="px-3.5 py-2.5 font-medium text-right">Likes</th>
                  <th className="px-3.5 py-2.5 font-medium text-right">Eng.</th>
                  <th className="px-3.5 py-2.5 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y tabular-nums">
                {videos.map((v) => (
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
                    <td className="px-3.5 py-3 text-xs">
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
                ))}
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
}

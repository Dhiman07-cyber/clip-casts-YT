"use client";

import { useMemo, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import Link from "next/link";
import Image from "next/image";
import {
  Check,
  Copy,
  Flame,
  Search,
  Scissors,
  TrendingUp,
  Youtube,
} from "lucide-react";

import { DataFetchingLoader } from "@/components/app/page-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useSession } from "@/lib/auth-client";
import { formatMetric } from "@/lib/social";

const PAGE = "mx-auto w-full max-w-7xl px-4 py-8 sm:px-8 md:py-10";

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

export default function DiscoverPage() {
  const { data: session } = useSession();
  const [regionCode, setRegionCode] = useState("US");
  const [categoryId, setCategoryId] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const [appliedQuery, setAppliedQuery] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [failedThumbnails, setFailedThumbnails] = useState<Set<string>>(new Set());

  // Search happens only when Find is clicked or the form is explicitly submitted — never on every keystroke.
  const handleFind = (event: React.FormEvent) => {
    event.preventDefault();
    setAppliedQuery(searchQuery.trim());
    void refetch();
  };

  const handleThumbnailError = (videoId: string) => {
    setFailedThumbnails((prev) => {
      const next = new Set(prev);
      next.add(videoId);
      return next;
    });
  };

  const {
    data: discoverData,
    isPending,
    isFetching,
    isError,
    refetch,
  } = useQuery<{ configured: boolean; videos: TrendingVideo[] }>({
    queryKey: ["youtube-discover-trends", regionCode, categoryId, appliedQuery],
    queryFn: async () => {
      const params = new URLSearchParams({
        regionCode,
        limit: "30",
      });
      if (categoryId) params.set("categoryId", categoryId);
      if (appliedQuery.trim()) params.set("query", appliedQuery.trim());
      const res = await fetch(`/api/integrations/youtube/discover?${params.toString()}`, {
        cache: "no-store",
      });
      if (!res.ok) {
        throw new Error(`Discover request failed (${res.status})`);
      }
      return (await res.json()) as { configured: boolean; videos: TrendingVideo[] };
    },
    placeholderData: keepPreviousData,
    refetchInterval: false,
    retry: 1,
  });

  const videos = useMemo(() => discoverData?.videos ?? [], [discoverData]);
  const showNotConfigured = !isPending && !isFetching && !isError && discoverData?.configured === false;

  const handleCopyUrl = async (video: TrendingVideo) => {
    try {
      await navigator.clipboard.writeText(video.url);
      setCopiedId(video.video_id);
      setTimeout(() => setCopiedId((prev) => (prev === video.video_id ? null : prev)), 1500);
      void refetch();
    } catch {
      // clipboard blocked
    }
  };

  const clipHref = (video: TrendingVideo) =>
    `/?url=${encodeURIComponent(video.url)}${video.category_id ? `&category=${encodeURIComponent(video.category_id)}` : ""}`;

  if (!session?.user) {
    return (
      <div className={PAGE}>
        <div className="max-w-2xl mx-auto text-center py-12">
          <Flame className="mb-4 size-8 text-muted-foreground" aria-hidden />
          <h1 className="text-2xl font-bold text-foreground mb-2">Discover YouTube Videos</h1>
          <p className="text-muted-foreground mb-6">Sign in to browse trending videos and send them to your clipping pipeline.</p>
        </div>
      </div>
    );
  }

  return (
    <div className={PAGE}>
      <div className="flex flex-col gap-6">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              <TrendingUp className="mr-2 size-5 text-brand" aria-hidden /> Discover Videos
            </h1>
            <p className="text-sm text-muted-foreground mt-1">
              Browse trending YouTube videos by region and category, then send any video straight to your clipping pipeline.
            </p>
          </div>
          {showNotConfigured && (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
              Set <code className="font-mono">GOOGLE_API_KEY</code> or connect a YouTube channel to enable live trending discovery.
            </div>
          )}
        </div>

        {/* Filters + search: one horizontal row at desktop — Country | Category | Keyword | Find */}
        <form onSubmit={handleFind} className="flex flex-wrap items-center gap-3 sm:flex-row sm:flex-nowrap">
          <div className="flex items-center gap-2">
            <select
              aria-label="Region"
              value={regionCode}
              onChange={(e) => setRegionCode(e.target.value)}
              className="h-10 rounded-lg border border-border bg-background px-3 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {DISCOVER_REGIONS.map((r) => (
                <option key={r.code} value={r.code}>
                  {r.label}
                </option>
              ))}
            </select>
            <select
              aria-label="Category"
              value={categoryId}
              onChange={(e) => setCategoryId(e.target.value)}
              className="h-10 rounded-lg border border-border bg-background px-3 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {DISCOVER_CATEGORIES.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>

          <div className="relative flex-1 sm:w-96 min-w-[180px]">
            <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Keyword (optional)..."
              aria-label="Discover search"
              className="h-10 pl-10 text-sm"
            />
          </div>

          <Button type="submit" size="sm" className="h-10 px-4 text-sm shrink-0">
            <Search className="mr-2 size-4" aria-hidden /> Find
          </Button>

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void refetch()}
            className="h-10 px-3 text-sm shrink-0"
          >
            Refresh
          </Button>
        </form>

        {/* Results grid */}
        <div className="mt-2">
          {isPending && !discoverData ? (
            <DataFetchingLoader compact label="Discovering trending videos…" sublabel="Fetching live YouTube insights…" />
          ) : isError && !discoverData ? (
            <div className="rounded-2xl border border-dashed bg-background p-12 text-center text-sm text-muted-foreground">
              <Youtube className="mx-auto mb-3 size-8 opacity-40" aria-hidden />
              <h3 className="font-medium text-foreground mb-1">Could not load trending videos</h3>
              <p className="text-muted-foreground mb-4">
                Please try refreshing in a moment.
              </p>
              <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>
                Retry
              </Button>
            </div>
          ) : showNotConfigured ? (
            <div className="rounded-2xl border border-dashed bg-background p-12 text-center text-sm text-muted-foreground">
              <Youtube className="mx-auto mb-3 size-8 opacity-40" aria-hidden />
              <h3 className="font-medium text-foreground mb-1">YouTube discovery not configured</h3>
              <p className="text-muted-foreground">
                Add a <code className="font-mono">GOOGLE_API_KEY</code> or connect a YouTube channel to browse live trending videos.
              </p>
            </div>
          ) : videos.length === 0 ? (
            <div className="rounded-2xl border border-dashed bg-background p-12 text-center text-sm text-muted-foreground">
              <Flame className="mb-3 size-8 opacity-40" aria-hidden />
              <h3 className="font-medium text-foreground mb-1">No videos found</h3>
              <p className="text-muted-foreground">
                Try a different region, category, or clear the keyword filter.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
              {videos.map((v) => {
                const copied = copiedId === v.video_id;
                return (
                  <div
                    key={v.video_id}
                    className="group flex flex-col overflow-hidden rounded-xl border border-border bg-card hover:border-brand/30 transition-[transform,box-shadow,border-color] duration-200 motion-reduce:transform-none"
                  >
                    <div className="relative aspect-video bg-muted">
                      {failedThumbnails.has(v.video_id) ? (
                        <div className="flex size-full items-center justify-center rounded-lg bg-muted text-muted-foreground">
                          <Youtube className="size-8 opacity-40" aria-hidden />
                          <span className="text-[10px] font-medium mt-1">Thumbnail unavailable</span>
                        </div>
                      ) : v.thumbnail_url ? (
                        <Image
                          src={v.thumbnail_url}
                          alt=""
                          fill
                          className="object-cover"
                          sizes="(max-width: 768px) 100vw, (max-width: 1200px) 50vw, 33vw"
                          onError={() => void handleThumbnailError(v.video_id)}
                        />
                      ) : (
                        <div className="flex size-full items-center justify-center text-muted-foreground">
                          <Youtube className="size-8 opacity-40" aria-hidden />
                        </div>
                      )}
                      <span className="absolute right-2 top-2 rounded-full bg-black/75 px-2 py-0.5 text-[10px] font-semibold text-white tabular-nums">
                        {v.engagement_rate.toFixed(1)}% eng
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopyUrl(v)}
                        aria-label={copied ? "Copied" : "Copy URL"}
                        className="absolute left-2 top-2 rounded-full bg-black/75 p-1.5 text-white opacity-0 group-hover:opacity-100 transition-opacity hover:bg-black/90"
                      >
                        {copied ? <Check className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />}
                      </button>
                    </div>
                    <div className="flex flex-1 flex-col p-3.5">
                      <h3 className="line-clamp-2 text-sm font-semibold leading-snug text-foreground">
                        {v.title}
                      </h3>
                      <p className="mt-1 truncate text-xs text-muted-foreground">
                        {v.channel_title || "YouTube Creator"}
                      </p>
                      <div className="mt-2 flex items-center justify-between">
                        <div className="flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                          <span>{formatMetric(v.views)} views</span>
                          <span>{formatMetric(v.likes)} likes</span>
                        </div>
                        <Button
                          asChild
                          size="sm"
                          className="h-8 bg-brand text-xs text-brand-foreground hover:bg-brand/90"
                        >
                          <Link href={clipHref(v)}>
                            <Scissors className="mr-1.5 size-3.5" aria-hidden />
                            Clip Now
                          </Link>
                        </Button>
                      </div>
                      <div className="mt-3 flex items-center gap-2 border-t pt-3">
                        <Button asChild size="icon" variant="ghost" className="size-9">
                          <a href={v.url} target="_blank" rel="noopener noreferrer" aria-label={`Watch ${v.title} on YouTube`}>
                            <Youtube className="size-4" />
                          </a>
                        </Button>
                        <Button
                          asChild
                          size="icon"
                          variant="outline"
                          className="size-9 ml-auto"
                        >
                          <Link href={clipHref(v)}>
                            <Scissors className="size-4" />
                          </Link>
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

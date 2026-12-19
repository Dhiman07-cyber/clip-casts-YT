"use client";

import Link from "next/link";
import { memo, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import {
  Check, ChevronLeft, ChevronRight, Download, Flame, Loader2, MessageSquare,
  PauseCircle, Play, Scissors, Share2, Star, Trash2, TrendingUp,
} from "lucide-react";
import { ClipCover, ScoreRing } from "@/components/app/clip-cover";
import DynamicVideoPlayer from "@/components/dynamic-video-player";
import { TranscriptPreview } from "@/components/transcript-preview";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getClipUrl } from "@/lib/clip-actions";
import { formatClipDuration } from "@/lib/generations";
import { DELAY_MESSAGE_KEYS, isDownloadRecovery } from "@/lib/download-recovery";
import { estimateRemainingSeconds, isDownloadOverdue, seriesEtaRange, type EtaPhase } from "@/lib/processing-eta";
import { cn } from "@/lib/utils";
import { SINGLE_OUTPUT, type SourceRange, type Workflow, type WorkflowClipFields } from "@/lib/workflows";

export interface WallClip extends WorkflowClipFields {
  id: string;
  filename: string;
  start_time: string;
  end_time: string;
  duration: number;
  text: string;
  relevance_score: number;
  clip_order: number;
  video_url: string;
  thumbnail_url?: string | null;
  virality_score: number;
  hook_score: number;
  engagement_score: number;
  value_score: number;
  shareability_score: number;
  hook_type: string | null;
  hook_title: string | null;
}

type TaskT = ReturnType<typeof useTranslations<"task">>;

/** Parts, recaps and trailers are planned pieces, not scored picks. */
const UNSCORED_ROLES = new Set(["part", "recap", "trailer"]);

export function isPart(clip: WorkflowClipFields): clip is WorkflowClipFields & { part_number: number } {
  return clip.workflow_role === "part" && typeof clip.part_number === "number";
}

export function showsScore(clip: Pick<WallClip, "virality_score" | "workflow_role">) {
  return clip.virality_score > 0 && !UNSCORED_ROLES.has(clip.workflow_role ?? "");
}

// "Part 2: ", "Teil 2 – ", "第2部分：", "Parte 2 · " in front of a burned-in hook title.
const PART_PREFIX = /^\s*\S{0,12}?\s*(\d+)\s*\S{0,3}?\s*[:：–—\-·|]\s*/u;

/** A part's own title: the planned title, else its hook title without the "Part n:" label. */
export function partTitle(clip: { hook_title?: string | null } & Pick<WallClip, "part_number" | "workflow_meta">): string | null {
  const planned = clip.workflow_meta?.title?.trim();
  if (planned) return planned;
  const hook = clip.hook_title?.trim();
  if (!hook) return null;
  const match = PART_PREFIX.exec(hook);
  if (match && Number(match[1]) === clip.part_number) return hook.slice(match[0].length).trim() || null;
  return hook;
}

/**
 * The clip's title. Parts show their own title (their number is badged next
 * to it), else "Part n"; other clips their hook title, else "Clip n".
 */
export function clipTitle(clip: WallClip, t: TaskT) {
  if (isPart(clip)) return partTitle(clip) ?? t("partLabel", { n: clip.part_number });
  return clip.hook_title || t("clipNumber", { order: clip.clip_order });
}

/** Seconds as M:SS, or H:MM:SS past an hour, for pointing into the source video. */
export function sourceTimestamp(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = (whole % 60).toString().padStart(2, "0");
  return hours ? `${hours}:${mins.toString().padStart(2, "0")}:${secs}` : `${mins}:${secs}`;
}

/** The planned source ranges of a clip stitched from several moments, else null. */
function sourceMoments(clip: WallClip): SourceRange[] | null {
  const ranges = clip.workflow_meta?.ranges;
  return Array.isArray(ranges) && ranges.length > 1 ? ranges : null;
}

export const ClipTile = memo(function ClipTile({ clip, taskId, busy, best, editable, partTotal, onOpen, onDownload, onDelete }: {
  clip: WallClip;
  taskId: string;
  busy: boolean;
  best: boolean;
  editable: boolean;
  /** Parts in the series, for the "Part n of N" badge. */
  partTotal?: number;
  onOpen: () => void;
  onDownload: () => void;
  onDelete?: () => void;
}) {
  const t = useTranslations("task");
  const title = clipTitle(clip, t);
  const why = clip.workflow_meta?.why;
  return (
    <article className="group @container animate-rise">
      <button
        type="button"
        onClick={onOpen}
        aria-label={t("preview", { title })}
        className="block w-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
      >
        <ClipCover
          src={getClipUrl(clip.video_url, clip.filename)}
          poster={clip.thumbnail_url ? getClipUrl(clip.thumbnail_url) : null}
          className="aspect-[9/16] rounded-xl ring-1 ring-black/5 transition-shadow duration-200 group-hover:shadow-xl"
        >
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/75 via-transparent to-black/25" />
          {isPart(clip) ? (
            <span className="absolute left-2 top-2 rounded-full bg-black/60 px-2 py-0.5 text-[10px] font-semibold tabular-nums text-white">
              {partTotal ? t("partOf", { n: clip.part_number, total: partTotal }) : t("partLabel", { n: clip.part_number })}
            </span>
          ) : best && (
            <span className="absolute left-2 top-2 inline-flex items-center gap-1 rounded-full bg-brand px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-brand-foreground shadow">
              <Flame className="size-3" />{t("topPick")}
            </span>
          )}
          {showsScore(clip) && (
            <span className="absolute right-2 top-2 rounded-full bg-black/55 text-white">
              <ScoreRing score={clip.virality_score} size={36} />
            </span>
          )}
          <span className="absolute inset-0 flex items-center justify-center opacity-0 transition-opacity group-hover:opacity-100">
            <span className="flex size-12 items-center justify-center rounded-full bg-white/90 text-black shadow-lg"><Play className="ml-0.5 size-5 fill-current" /></span>
          </span>
          <span className="absolute bottom-2 right-2 rounded bg-black/60 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-white">{formatClipDuration(clip.duration)}</span>
        </ClipCover>
      </button>
      <div className="mt-2.5 px-0.5">
        {why ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <h3 tabIndex={0} className="line-clamp-2 cursor-default text-sm font-semibold leading-snug focus-visible:outline-none focus-visible:underline">{title}</h3>
            </TooltipTrigger>
            <TooltipContent className="max-w-64">{why}</TooltipContent>
          </Tooltip>
        ) : (
          <h3 className="line-clamp-2 text-sm font-semibold leading-snug">{title}</h3>
        )}
        <p className="mt-0.5 text-xs tabular-nums text-muted-foreground">{clip.start_time} – {clip.end_time}</p>
        <div className="mt-2 flex items-center gap-1">
          <Button size="sm" variant="outline" className="h-7 flex-1 px-2 text-xs" onClick={onDownload} disabled={busy} aria-label={t("downloadNamed", { title })}>
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Download className="size-3.5" />}<span className="hidden @min-[190px]:inline">{t("download")}</span>
          </Button>
          {editable && (
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" asChild>
              <Link href={`/tasks/${taskId}/edit?clip=${clip.id}`}><Scissors className="size-3.5" />{t("edit")}</Link>
            </Button>
          )}
          {onDelete && (
            <Button size="icon-sm" variant="ghost" className="size-7 text-muted-foreground hover:bg-destructive/10 hover:text-destructive" onClick={onDelete} aria-label={t("deleteClip")}>
              <Trash2 className="size-3.5" />
            </Button>
          )}
        </div>
      </div>
    </article>
  );
});

const BREAKDOWN = [
  { key: "hook_score", labelKey: "hook", icon: MessageSquare },
  { key: "engagement_score", labelKey: "engagement", icon: TrendingUp },
  { key: "value_score", labelKey: "value", icon: Star },
  { key: "shareability_score", labelKey: "shareability", icon: Share2 },
] as const;

export function ClipFocus({ clip, taskId, index, total, busy, editable, onNavigate, onClose, onDownload, onDelete, hookTypeLabel, actions, children }: {
  clip: WallClip | null;
  taskId: string;
  index: number;
  total: number;
  busy: boolean;
  editable: boolean;
  onNavigate: (delta: number) => void;
  onClose: () => void;
  onDownload: () => void;
  onDelete?: () => void;
  hookTypeLabel: (hookType: string | null) => string;
  /** Extra footer actions for the focused clip (e.g. publishing). */
  actions?: React.ReactNode;
  /** Extra detail content rendered below the transcript. */
  children?: React.ReactNode;
}) {
  const t = useTranslations("task");
  const moments = clip ? sourceMoments(clip) : null;
  const meta = clip?.workflow_meta;
  useEffect(() => {
    if (!clip) return;
    const onKey = (event: KeyboardEvent) => {
      if (document.querySelector("[data-slot=sheet-content]")) return;
      if (
        (event.target as HTMLElement | null)?.closest(
          "input, textarea, select, [contenteditable=true], [role=listbox], [role=combobox], [role=checkbox], [role=switch], [role=slider]",
        )
      )
        return;
      if (event.key === "ArrowRight" || event.key === "j") { event.preventDefault(); onNavigate(1); }
      if (event.key === "ArrowLeft" || event.key === "k") { event.preventDefault(); onNavigate(-1); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [clip, onNavigate]);

  return (
    <Dialog open={clip !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-h-[92dvh] max-w-5xl gap-0 overflow-hidden p-0 md:grid-cols-[auto_1fr]">
        {clip && (
          <>
            <div className="relative flex items-center justify-center bg-stone-950 p-3 md:p-4">
              <DynamicVideoPlayer
                key={clip.id}
                src={getClipUrl(clip.video_url, clip.filename)}
                poster={clip.thumbnail_url ? getClipUrl(clip.thumbnail_url) : undefined}
                autoPlay
                className="h-[min(58dvh,560px)]! md:h-[min(80dvh,640px)]!"
              />
            </div>
            <div className="flex min-h-0 flex-col overflow-y-auto">
              <div className="flex items-center justify-between gap-2 border-b px-5 py-3 pr-12 text-xs text-muted-foreground">
                <span className="tabular-nums">{t("position", { current: index + 1, total })}</span>
                <div className="flex items-center gap-1">
                  <Button size="icon-sm" variant="ghost" onClick={() => onNavigate(-1)} aria-label={t("previous")}><ChevronLeft className="size-4" /></Button>
                  <Button size="icon-sm" variant="ghost" onClick={() => onNavigate(1)} aria-label={t("next")}><ChevronRight className="size-4" /></Button>
                </div>
              </div>
              <div className="space-y-5 p-5">
                <div>
                  {isPart(clip) && (
                    <p className="mb-1 text-xs font-medium tabular-nums text-muted-foreground">
                      {meta?.part_count ? t("partOf", { n: clip.part_number, total: meta.part_count }) : t("partLabel", { n: clip.part_number })}
                    </p>
                  )}
                  <DialogTitle className="font-display text-xl font-bold leading-tight">{clipTitle(clip, t)}</DialogTitle>
                  <DialogDescription className="mt-1 tabular-nums">
                    {moments ? formatClipDuration(clip.duration) : <>{clip.start_time} – {clip.end_time} · {formatClipDuration(clip.duration)}</>}
                  </DialogDescription>
                </div>

                {isPart(clip) && (meta?.delivers || meta?.ends_on) && (
                  <section className="space-y-1.5 text-sm">
                    {meta.delivers && <p>{meta.delivers}</p>}
                    {meta.ends_on && <p className="text-muted-foreground">{t("endsOn", { text: meta.ends_on })}</p>}
                  </section>
                )}

                {moments && (
                  <section>
                    <h3 className="text-xs font-medium text-muted-foreground">{t("sourceMoments")}</h3>
                    <ol className="mt-1.5 flex flex-wrap gap-1.5 text-xs tabular-nums">
                      {moments.map(([start, end], i) => (
                        <li key={`${start}-${i}`} className="rounded-md bg-muted px-2 py-1">{sourceTimestamp(start)} – {sourceTimestamp(end)}</li>
                      ))}
                    </ol>
                  </section>
                )}

                {showsScore(clip) && (
                  <section className="rounded-xl border p-4">
                    <div className="flex items-center gap-4">
                      <ScoreRing score={clip.virality_score} size={56} className="text-foreground [&>span]:text-base" />
                      <div>
                        <p className="text-sm font-semibold">{t("virality")}</p>
                        <p className="text-xs text-muted-foreground">
                          {clip.hook_type && clip.hook_type !== "none"
                            ? t("relevanceWithHook", { hook: hookTypeLabel(clip.hook_type), percent: Math.round(clip.relevance_score * 100) })
                            : t("relevance", { percent: Math.round(clip.relevance_score * 100) })}
                        </p>
                      </div>
                    </div>
                    {BREAKDOWN.some(({ key }) => clip[key] > 0) && <div className="mt-4 grid grid-cols-2 gap-x-5 gap-y-3">
                      {BREAKDOWN.map(({ key, labelKey, icon: Icon }) => (
                        <div key={key} className="space-y-1.5">
                          <div className="flex items-center justify-between text-xs">
                            <span className="flex items-center gap-1.5 text-muted-foreground"><Icon className="size-3" />{t(`scores.${labelKey}`)}</span>
                            <span className="font-medium tabular-nums">{clip[key]}/25</span>
                          </div>
                          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                            <div className="h-full rounded-full bg-foreground transition-[width] duration-500" style={{ width: `${(clip[key] / 25) * 100}%` }} />
                          </div>
                        </div>
                      ))}
                    </div>}
                  </section>
                )}

                {clip.text && <TranscriptPreview text={clip.text} clipTitle={clipTitle(clip, t)} />}
                {children}
              </div>
              <div className="mt-auto flex flex-wrap items-center gap-2 border-t bg-muted/30 px-5 py-3">
                <Button size="sm" onClick={onDownload} disabled={busy}>
                  {busy ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}{t("download")}
                </Button>
                {editable && (
                  <Button size="sm" variant="outline" asChild>
                    <Link href={`/tasks/${taskId}/edit?clip=${clip.id}`}><Scissors className="size-4" />{t("openInEditor")}</Link>
                  </Button>
                )}
                {actions}
                {onDelete && (
                  <Button size="sm" variant="ghost" className="ml-auto text-muted-foreground hover:bg-destructive/10 hover:text-destructive" onClick={onDelete}>
                    <Trash2 className="size-4" />{t("delete")}
                  </Button>
                )}
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Pipeline steps, the share of the progress bar each one covers, and the hue its glow takes. */
const STEPS = [
  { id: "fetching", until: 20, hue: 245 },
  { id: "transcribing", until: 45, hue: 305 },
  { id: "finding", until: 65, hue: 80 },
  { id: "rendering", until: 100, hue: 25 },
] as const;

function activeStep(status: string, progress: number, message: string) {
  if (status === "queued") return -1;
  if (isDownloadRecovery(message)) return 0;
  const text = message.toLowerCase();
  // Workflow planning ("Mapping the story...", "Finding where '<topic>' comes up..."), checked
  // first: the quoted topic is the user's own words and may say anything.
  if (/^(reading|mapping|planning|picking|choosing|writing|checking|finding where)\b/.test(text)) return 2;
  if (/render|creating (clip|part|recap|trailer)|clip \d|saving|encoding|export/.test(text)) return 3;
  if (/analy|moment|segment|ai |scoring|hook|rank/.test(text)) return 2;
  if (/transcri|generating transcript|caption/.test(text)) return 1;
  if (/download|fetch|preparing|loading video/.test(text)) return 0;
  const byProgress = STEPS.findIndex((step) => progress < step.until);
  return byProgress === -1 ? STEPS.length - 1 : byProgress;
}

/** "Creating clip 3/5..." or "Creating part 2/4..." → { current, total } */
export function clipProgressFromMessage(message: string) {
  // A topic search message quotes the user's topic, which could look like a counter.
  if (/^finding where/i.test(message)) return null;
  const match = /(?:clip|part|recap|trailer) (\d+)\s*\/\s*(\d+)/i.exec(message);
  return match ? { current: Number(match[1]), total: Number(match[2]) } : null;
}

function stepHue(step: number) {
  return step < 0 ? 270 : STEPS[Math.min(step, STEPS.length - 1)].hue;
}

/** Seconds since `since`, ticking every few seconds. */
function useElapsed(since: number | undefined) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === undefined) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, [since]);
  return since === undefined ? 0 : Math.max(0, (now - since) / 1000);
}

/** The estimator's phase: step 2 also covers downloading the picked segments, the longest wait of a YouTube run. */
function etaPhase(step: number, message: string): EtaPhase {
  if (step >= 3) return "render";
  if (step === 2) return /selected segments/i.test(message) ? "sections" : "find";
  return step === 1 ? "transcribe" : "fetch";
}

/**
 * When the current phase (or clip) started, and the seconds per clip measured
 * so far. `initialSince` dates the phase the page opens on.
 */
function usePhaseClock(key: string, clip: number | undefined, initialSince: number | undefined) {
  const [clock, setClock] = useState(() => {
    const since = Math.min(initialSince ?? Date.now(), Date.now());
    return { key, since, firstClip: clip === undefined ? null : { clip, at: since }, perClip: null as number | null };
  });
  useEffect(() => {
    setClock((prev) => {
      if (prev.key === key) return prev;
      const at = Date.now();
      if (clip === undefined) return { ...prev, key, since: at };
      if (!prev.firstClip || clip < prev.firstClip.clip) return { key, since: at, firstClip: { clip, at }, perClip: prev.perClip };
      const done = clip - prev.firstClip.clip;
      return { ...prev, key, since: at, perClip: done > 0 ? (at - prev.firstClip.at) / 1000 / done : prev.perClip };
    });
  }, [key, clip]);
  return clock;
}

export type DownloadProgressDetails = {
  stage?: string;
  downloaded_bytes?: number;
  total_bytes?: number;
  download_percent?: number;
  speed_bytes_per_sec?: number;
  eta_seconds?: number;
  quality?: string;
  retry_attempt?: number;
};

function formatHumanBytes(bytes?: number | null): string | null {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatEtaShort(seconds?: number | null): string | null {
  if (seconds === undefined || seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) return `about ${Math.round(seconds)}s remaining`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `about ${mins} min remaining`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `about ${hrs}h ${remMins}m remaining` : `about ${hrs}h remaining`;
}

export const ProcessingPanel = memo(function ProcessingPanel({ status, progress, message, phaseSince, sourceSeconds, upload = false, outputs, remainingSeconds, clipProgress, workflow = "highlights", downloadDetails, processingStage, lastCheckpoint, retryCount, onStop }: {
  status: string;
  progress: number;
  message: string;
  /** Relabels the steps and the counter for what the generation makes. */
  workflow?: Workflow;
  /** Epoch ms the current progress message was set (the task's updated_at); dates the phase the page opens on. */
  phaseSince?: number;
  /** Source length, which most phases scale with. */
  sourceSeconds?: number | null;
  /** Uploaded file: no segment download after analysis. */
  upload?: boolean;
  /** Outputs the run is expected to make, until the render counter says. */
  outputs?: number;
  /** Overrides the estimate (landing demo). */
  remainingSeconds?: number;
  /** Overrides parsing "clip x/y" out of the message. */
  clipProgress?: { current: number; total: number } | null;
  downloadDetails?: DownloadProgressDetails | null;
  processingStage?: string | null;
  lastCheckpoint?: string | null;
  retryCount?: number | null;
  /** Stop the active generation. */
  onStop?: () => void;
}) {
  const t = useTranslations("task");
  const [delayMessage] = useState(() => DELAY_MESSAGE_KEYS[Math.floor(Math.random() * DELAY_MESSAGE_KEYS.length)]);
  const recovery = status === "processing" && isDownloadRecovery(message);
  const step = activeStep(status, progress, message);
  const clip = clipProgress === undefined ? clipProgressFromMessage(message) : clipProgress;
  const phase = etaPhase(step, message);
  const currentClip = phase === "render" ? clip?.current ?? 1 : undefined;
  const clock = usePhaseClock(`${status}:${phase}:${currentClip ?? ""}`, currentClip, phaseSince);
  const phaseElapsed = useElapsed(remainingSeconds === undefined ? clock.since : undefined);
  const etaInput = {
    phase,
    phaseElapsed,
    sourceSeconds,
    upload,
    workflow,
    outputs: clip?.total ?? outputs ?? 1,
    currentClip,
    observedSecondsPerClip: clock.perClip,
  };
  const remaining = remainingSeconds ?? estimateRemainingSeconds(etaInput);
  function timeLeftLabel() {
    if (recovery) return t("recovery.heading");
    if (status === "queued") return t("eta.queued");
    if (remainingSeconds === undefined) {
      if (!message) return t("eta.estimating");
      if (/^downloading\b/i.test(message) && isDownloadOverdue(etaInput)) return t("eta.stillDownloading");
      if (workflow === "series" && !upload && phase !== "render") {
        return t("eta.minuteRange", seriesEtaRange(remaining));
      }
    }
    return remaining < 50 ? t("eta.underMinute")
      : t("eta.minutes", { count: Math.max(1, Math.round(remaining / 60)) });
  }
  const isActive = status === "processing" || status === "queued";
  const mainStageIndex = step < 0 ? -1 : step === 0 ? 0 : step <= 2 ? 1 : 2;
  const totalOutputs = clip?.total ?? outputs ?? 1;
  const activeClipNum = clip?.current ?? (step === 3 ? 1 : 0);
  const completedClipsCount = step === 3 ? Math.max(0, activeClipNum - 1) : 0;
  const fetchPercent = typeof downloadDetails?.download_percent === "number"
    ? Math.max(0, Math.min(100, Math.round(downloadDetails.download_percent)))
    : null;
  const renderPercent = step === 3 && totalOutputs > 0
    ? Math.max(5, Math.min(100, Math.round(((completedClipsCount + 0.5) / totalOutputs) * 100)))
    : 0;

  const mainStages = [
    {
      id: "fetching",
      primary: stepLabel(t, workflow, "fetching"),
      secondary: null as string | null,
      detail: step === 0 ? (fetchPercent !== null ? `${fetchPercent}% fetched` : "Preparing stream") : mainStageIndex > 0 ? "Source ready" : "Waiting",
    },
    {
      id: "transcribing",
      primary: stepLabel(t, workflow, "transcribing"),
      secondary: stepLabel(t, workflow, "finding"),
      detail: mainStageIndex === 1 ? (step === 1 ? "Transcribing audio" : "Selecting moments") : mainStageIndex > 1 ? "Moments locked" : "Waiting",
    },
    {
      id: "rendering",
      primary: stepLabel(t, workflow, "rendering"),
      secondary: null as string | null,
      detail: mainStageIndex === 2 ? "Encoding & captions" : "Waiting",
    },
  ] as const;

  return (
    <section
      className="relative isolate rounded-2xl border border-border/80 bg-background/95 p-5 shadow-sm sm:p-6"
      aria-live="polite"
    >
      {/* Top Bar: Overall ETA, Percentage & Stop */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
            <span className="inline-flex size-2 rounded-full bg-brand motion-safe:animate-pulse" aria-hidden />
            <span>{status === "queued" ? "Queued in pipeline" : "Processing pipeline"}</span>
            {clip && !SINGLE_OUTPUT.has(workflow) && (
              <>
                <span>·</span>
                <span className="tabular-nums text-foreground">
                  {workflow === "series" ? t("partOf", { n: clip.current, total: clip.total }) : t("clipOf", clip)}
                </span>
              </>
            )}
          </div>
          <p className="font-display text-2xl font-bold tracking-tight tabular-nums">{timeLeftLabel()}</p>
        </div>

        <div className="flex items-center gap-3">
          {status !== "queued" && (
            <span className="rounded-lg border border-border/70 bg-muted/40 px-3 py-1.5 text-sm font-semibold tabular-nums text-foreground">
              {Math.round(progress)}%
            </span>
          )}
          {isActive && onStop && (
            <Button size="sm" variant="destructive" onClick={onStop}>
              <PauseCircle className="size-3.5" />Stop generation
            </Button>
          )}
        </div>
      </div>

      {/* Main Overall Progress Bar */}
      <div className="mt-4">
        <progress
          value={status === "queued" ? undefined : Math.max(progress, 1)}
          max={100}
          aria-valuenow={progress}
          aria-label={t("percentComplete", { progress })}
          className="h-2.5 w-full overflow-hidden rounded-full bg-muted accent-brand [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-brand [&::-webkit-progress-value]:transition-[inline-size] [&::-webkit-progress-value]:duration-300 [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-brand"
        />
      </div>

      {/* 3 Main Pipeline Steps */}
      <ol className="mt-5 grid grid-cols-1 gap-2.5 sm:grid-cols-3">
        {mainStages.map((s, idx) => {
          const done = mainStageIndex > idx;
          const current = mainStageIndex === idx;
          return (
            <li
              key={s.id}
              data-active={current ? "true" : "false"}
              className={cn(
                "flex items-center gap-3 rounded-xl border p-3 transition-colors",
                done && "border-emerald-500/30 bg-emerald-500/5",
                current && "border-brand/50 bg-brand/8 font-medium ring-1 ring-brand/25",
                !done && !current && "border-border/60 bg-muted/20 opacity-60",
              )}
            >
              <span
                className={cn(
                  "flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-bold",
                  done && "bg-emerald-500 text-white",
                  current && "bg-brand text-brand-foreground",
                  !done && !current && "bg-muted text-muted-foreground",
                )}
              >
                {done ? <Check className="size-3.5" /> : current ? <Loader2 className="size-3.5 animate-spin" /> : idx + 1}
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold text-foreground">
                  <span className={cn(s.id === "transcribing" && step === 2 && "text-muted-foreground font-normal")}>{s.primary}</span>
                  {s.secondary && (
                    <>
                      <span className="mx-1 text-muted-foreground/60">·</span>
                      <span className={cn(s.id === "transcribing" && step === 1 && "text-muted-foreground font-normal")}>{s.secondary}</span>
                    </>
                  )}
                </p>
                <p className="truncate text-[11px] text-muted-foreground">{s.detail}</p>
              </div>
            </li>
          );
        })}
      </ol>

      {/* Inner Active Stage Detail Panel */}
      <div className="mt-4 rounded-xl border border-border/70 bg-muted/30 p-4">
        {recovery && (
          <div className="mb-3 flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-200" role="status" aria-label={t("recovery.heading")}>
            <Loader2 aria-hidden className="mt-0.5 size-3.5 shrink-0 animate-spin" />
            <p>{t(`recovery.messages.${delayMessage}`)}</p>
          </div>
        )}

        {mainStageIndex <= 0 && (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-foreground">
                {status === "queued"
                  ? "Waiting for worker slot..."
                  : `Fetching source video${downloadDetails?.quality ? ` (${downloadDetails.quality})` : ""}`}
              </span>
              <span className="tabular-nums text-muted-foreground">
                {fetchPercent !== null ? `${fetchPercent}% downloaded` : status === "queued" ? "Queued" : "Preparing source stream..."}
              </span>
            </div>
            <div aria-hidden="true" className="h-2 w-full overflow-hidden rounded-full bg-background">
              <div
                className={cn("h-full rounded-full bg-brand transition-[width] duration-300", fetchPercent === null && "w-1/3 animate-pulse")}
                style={fetchPercent !== null ? { width: `${fetchPercent}%` } : undefined}
              />
            </div>
            {downloadDetails && (downloadDetails.downloaded_bytes !== undefined || downloadDetails.speed_bytes_per_sec !== undefined) && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] tabular-nums text-muted-foreground">
                <span>
                  {formatHumanBytes(downloadDetails.downloaded_bytes) || "Starting"}
                  {formatHumanBytes(downloadDetails.total_bytes)
                    ? ` / ${formatHumanBytes(downloadDetails.total_bytes)}`
                    : ""}
                  {typeof downloadDetails.speed_bytes_per_sec === "number" && downloadDetails.speed_bytes_per_sec > 0
                    ? ` · ${(downloadDetails.speed_bytes_per_sec / (1024 * 1024)).toFixed(1)} MB/s`
                    : ""}
                </span>
                {formatEtaShort(downloadDetails.eta_seconds) && (
                  <span>{formatEtaShort(downloadDetails.eta_seconds)}</span>
                )}
              </div>
            )}
          </div>
        )}

        {mainStageIndex === 1 && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-foreground">
                {step === 1 ? "Transcribing speech & word timings" : "Analyzing transcript & selecting top moments"}
              </span>
              <span className="tabular-nums text-muted-foreground">{Math.round(progress)}% overall</span>
            </div>
            <p className="text-xs text-muted-foreground">{message || "Processing audio and scoring highlights..."}</p>
          </div>
        )}

        {mainStageIndex === 2 && (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-semibold text-foreground">
                Rendering clip {Math.max(1, activeClipNum)} of {totalOutputs}
              </span>
              <span className="tabular-nums text-muted-foreground">
                {completedClipsCount} generated · {Math.max(0, totalOutputs - completedClipsCount)} remaining
              </span>
            </div>
            <div aria-hidden="true" className="h-2 w-full overflow-hidden rounded-full bg-background">
              <div
                className="h-full rounded-full bg-brand transition-[width] duration-300"
                style={{ width: `${renderPercent}%` }}
              />
            </div>
            <p className="text-[11px] text-muted-foreground">
              {message || `Encoding clip ${Math.max(1, activeClipNum)} with framing and captions...`}
              {remaining > 0 ? ` · ${remaining < 50 ? "Under 1 min left" : `~${Math.max(1, Math.round(remaining / 60))} min left`}` : ""}
            </p>
          </div>
        )}

        {(processingStage || lastCheckpoint || (retryCount ?? 0) > 0) && (
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/50 pt-2.5 text-[11px] text-muted-foreground">
            {processingStage && (
              <span className="rounded bg-background px-2 py-0.5 capitalize">
                Stage: {processingStage.replace(/_/g, " ")}
              </span>
            )}
            {lastCheckpoint && (
              <span className="rounded bg-background px-2 py-0.5 capitalize">
                Checkpoint: {lastCheckpoint.replace(/_/g, " ")}
              </span>
            )}
            {(retryCount ?? 0) > 0 && (
              <span className="rounded bg-amber-500/10 px-2 py-0.5 text-amber-800 dark:text-amber-300">
                Auto-recovery attempt #{retryCount}
              </span>
            )}
          </div>
        )}
      </div>

      <p className="mt-3 text-xs text-muted-foreground">{t("leavePage")}</p>
    </section>
  );
});

function stepLabel(t: TaskT, workflow: Workflow, step: (typeof STEPS)[number]["id"]) {
  const key = `stepsByWorkflow.${workflow}.${step}`;
  return t.has(key) ? t(key) : t(`steps.${step}`);
}

/** The clip grid while processing: finished clips, then individual live-progress slots for the rest. */
export function ProcessingSlots({ status, progress, message, total, className, children }: {
  status: string;
  progress: number;
  message: string;
  total: number;
  className?: string;
  children: React.ReactNode[];
}) {
  const empty = Math.max(0, total - children.length);
  const step = activeStep(status, progress, message);
  const clip = clipProgressFromMessage(message);
  const hue = stepHue(step);
  return (
    <div className={cn("grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5", className)}>
      {children}
      {Array.from({ length: empty }, (_, i) => {
        const clipNumber = children.length + i + 1;
        const isCurrentRender = step === 3 && (clip ? clipNumber === clip.current : i === 0);
        const isNextUp = step < 3 && i === 0;
        return (
          <div key={`slot-${i}`} className="animate-rise" style={{ animationDelay: `${i * 50}ms` }}>
            <div className={cn(
              "relative flex aspect-[9/16] flex-col justify-between overflow-hidden rounded-xl border p-3",
              isCurrentRender
                ? "border-brand/50 bg-brand/8 ring-1 ring-brand/25"
                : "border-border/60 bg-stone-100/70 dark:bg-stone-900/60",
            )}>
              <span
                aria-hidden
                className="pointer-events-none absolute inset-[-30%] opacity-25 blur-2xl transition-[background] duration-1000"
                style={{ background: `radial-gradient(circle at 50% 60%, oklch(0.87 0.05 ${hue}), transparent 60%)` }}
              />
              <div className="relative flex items-center justify-between text-[11px] font-semibold">
                <span className="rounded-md bg-background/80 px-2 py-0.5 tabular-nums text-foreground">
                  Clip {clipNumber}
                </span>
                {isCurrentRender && <Loader2 className="size-3.5 animate-spin text-brand" aria-hidden />}
              </div>
              <div className="relative space-y-1.5">
                <p className="text-xs font-medium text-foreground">
                  {isCurrentRender
                    ? "Rendering now..."
                    : isNextUp
                      ? step === 0
                        ? "Waiting for video fetch"
                        : "Waiting for analysis"
                      : "Queued"}
                </p>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-background/70">
                  <div
                    className={cn(
                      "h-full rounded-full transition-all duration-500",
                      isCurrentRender ? "w-2/3 animate-pulse bg-brand" : "w-0 bg-muted-foreground/30",
                    )}
                  />
                </div>
              </div>
            </div>
            <div className="mt-2.5 space-y-1 px-0.5">
              <div className="text-xs font-medium text-muted-foreground">
                {isCurrentRender ? `Generating clip ${clipNumber} of ${total}` : `Clip ${clipNumber} · Pending`}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function EmptyState({ icon, title, body, tone, children }: { icon: React.ReactNode; title: string; body: string; tone?: "error"; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center rounded-2xl border border-dashed px-6 py-16 text-center">
      <span className={cn("flex size-14 items-center justify-center rounded-2xl", tone === "error" ? "bg-destructive/10 text-destructive" : "bg-muted text-muted-foreground")}>{icon}</span>
      <h2 className="mt-4 text-lg font-semibold">{title}</h2>
      <p className="mt-1 max-w-md text-sm text-muted-foreground">{body}</p>
      {children && <div className="mt-6 flex gap-2">{children}</div>}
    </div>
  );
}

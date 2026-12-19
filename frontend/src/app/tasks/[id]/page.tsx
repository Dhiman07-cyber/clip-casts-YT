"use client";

import { removeTaskDrafts } from "@/lib/editor/draft-cache";

import { memo, useState, useEffect, useCallback, useMemo, useRef } from "react";
import dynamic from "next/dynamic";
import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { toast } from "sonner";
import { trackEvent } from "@/lib/analytics";
import { useTaskProgress } from "@/hooks/use-task-progress";
import { StatusBadge, ACTIVE_TASK_STATUSES } from "@/components/app/status-badge";
import { getClipUrl, requestAction } from "@/lib/clip-actions";
import { followClipJob } from "@/lib/clip-job";
import { downloadAllClips } from "@/lib/clip-archive";
import { trackClipExport } from "@/lib/clip-export-tracking";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { taskPathFromCreate } from "@/lib/task-create";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { PageLoading, PageError } from "@/components/app/page-state";
import { Input } from "@/components/ui/input";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useSession } from "@/lib/auth-client";
import { useEditStylesInfo } from "@/components/edit-intensity";
import { ApiRequestError, formatSupportMessage, parseApiError } from "@/lib/api-error";
import { useBillingSummary } from "@/hooks/use-billing-summary";
import { UpgradeDialog, upgradeReasonForError, type UpgradeReason } from "@/components/billing/upgrade-prompt";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  Clapperboard,
  Clock,
  Edit2,
  ExternalLink,
  Loader2,
  MessageSquareText,
  MoreHorizontal,
  PauseCircle,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import Link from "next/link";
import { ClipTile, ClipFocus, ProcessingPanel, ProcessingSlots, EmptyState, clipProgressFromMessage, sourceTimestamp, type DownloadProgressDetails } from "@/components/app/clip-wall";
import type { LiveSessionInfo, LiveTaskInfo } from "@/components/app/live-session-panel";
import { orderedParts, seriesPartTotal, SeriesView, unfinishedSeries } from "@/components/app/series-view";
import { LockedMomentTile, PreviewBanner, usePreviewUnlock } from "@/components/app/preview-locked";
import { isLockedPreview, previewOf, requestUnlockWhenPaid } from "@/lib/onboarding";
import { hasPaidAccess } from "@/lib/subscription-status";
import { DownloadAllButton } from "@/components/app/download-all-button";
import { buildRecreateBody, createActionId, isWorkflowErrorCode, WorkflowFailure } from "@/components/app/workflow-failure";

const LiveSessionPanel = dynamic(() => import("@/components/app/live-session-panel").then((m) => m.LiveSessionPanel));
const HeroClipView = dynamic(() => import("@/components/app/hero-clip-view").then((m) => m.HeroClipView));
import { availableWorkflows, useWorkflowsInfo } from "@/components/workflow-picker";
import { intlLocale } from "@/i18n/config";
import { timeAgoLabel } from "@/lib/generations";
import { VIDEO_SOURCE_LABELS, VideoSourceIcon, videoSourceKind, type VideoSourceKind } from "@/components/video-source-icon";
import { cn } from "@/lib/utils";
import { formatClock } from "@/lib/source-range";
import { ClipPostList, ClipPublishButton, useSocialPostToasts } from "@/components/clip-publisher";
import {
  dropDeletedTaskFromLists,
  forgetTaskDetail,
  updateTaskDetail,
  useSocialPublishContext,
  useTaskDetail,
  useTaskSocialPosts,
} from "@/lib/queries/task-detail";
import type { SocialConnection, SocialProviderStatus } from "@/lib/social";
import {
  defaultSort,
  expectedOutputs,
  SCORED,
  SINGLE_OUTPUT,
  taskWorkflow,
  type Workflow,
  type WorkflowClipFields,
  type WorkflowNote,
  type WorkflowPlan,
  type WorkflowTaskFields,
} from "@/lib/workflows";

interface Clip extends WorkflowClipFields {
  id: string;
  filename: string;
  file_path: string;
  start_time: string;
  end_time: string;
  duration: number;
  text: string;
  relevance_score: number;
  reasoning: string;
  clip_order: number;
  created_at: string;
  video_url: string;
  thumbnail_url?: string | null;
  // Virality scores
  virality_score: number;
  hook_score: number;
  engagement_score: number;
  value_score: number;
  shareability_score: number;
  hook_type: string | null;
  hook_title: string | null;
  /** Dynamic edits on this clip (only present when it has them): render level, caption timing, intensity, template. */
  fx_meta?: ClipFxMeta | null;
  /** True when the clip has editor draft changes that haven't been saved back to the clip yet. */
  has_unapplied_edits?: boolean;
}

type ClipFxMeta = { fx_level?: string | null; timing?: string | null; intensity?: string | null; template?: string | null };

/** A clip edit running on the video worker (202 from settings, captions, trim, split or merge). */
type ClipJob = {
  id: string; kind: string; clipIds: string[] | "all"; progress: number;
  /** The settings body that queued it. */
  request?: string;
  /** The sentence shown once following ended badly. */
  error?: string | null;
  /** What "Try again" does: follow the job again (its status could not be read). */
  retry?: "resume" | "resend";
};
const clipJobStorageKey = (taskId: string) => `clipscast.clipJob.${taskId}`;

function readStoredClipJob(taskId: string): ClipJob | null {
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(clipJobStorageKey(taskId)) ?? "null");
    return parsed && typeof parsed.id === "string" && /^[0-9a-f]{32}$/.test(parsed.id)
      ? {
          id: parsed.id, kind: String(parsed.kind ?? "settings"), clipIds: Array.isArray(parsed.clipIds) ? parsed.clipIds : "all", progress: 0,
          request: typeof parsed.request === "string" ? parsed.request : undefined,
        }
      : null;
  } catch {
    return null;
  }
}

function storeClipJob(taskId: string, job: ClipJob | null) {
  try {
    if (job) window.sessionStorage.setItem(clipJobStorageKey(taskId), JSON.stringify({ id: job.id, kind: job.kind, clipIds: job.clipIds, request: job.request }));
    else window.sessionStorage.removeItem(clipJobStorageKey(taskId));
  } catch { /* storage blocked: polling still works for this visit */ }
}

/** The notes a clip's dynamic edits need: approximate caption timing, effects the renderer had to simplify. */
function clipFxNotes(meta: ClipFxMeta | null | undefined): ("approxTiming" | "simplified")[] {
  if (!meta) return [];
  return [
    ...(meta.timing && meta.timing !== "word" ? ["approxTiming" as const] : []),
    ...(meta.fx_level && meta.fx_level !== "full" ? ["simplified" as const] : []),
  ];
}

interface TaskDetails extends WorkflowTaskFields {
  id: string;
  /** Set on a free preview project (onboarding/preview.py). */
  preview?: unknown;
  user_id: string;
  source_id: string;
  source_title: string;
  source_type: string;
  source_url?: string | null;
  status: string;
  progress?: number;
  progress_message?: string;
  clips_count: number;
  source_duration_seconds?: number | null;
  /** Set when only part of the video was clipped; seconds into the original. Clip times are already on the original's timeline. */
  source_start_seconds?: number | null;
  source_end_seconds?: number | null;
  created_at: string;
  updated_at: string;
  font_family?: string | null;
  font_size?: number | null;
  font_color?: string | null;
  caption_template?: string;
  cut_long_pauses?: boolean;
  pause_threshold_ms?: number;
  remove_filler_words?: boolean;
  filtered_words?: string[];
  include_broll?: boolean;
  share_enabled?: boolean;
  processing_mode?: string | null;
  output_format?: string | null;
  clip_length?: string | null;
  add_subtitles?: boolean | null;
  error_code?: string | null;
  processing_stage?: string | null;
  last_checkpoint?: string | null;
  retry_count?: number | null;
  error_classification?: string | null;
  worker_heartbeat_at?: string | null;
  download_details?: DownloadProgressDetails | null;
  /** Dynamic edits as stored (`tasks.edit_style`); null or absent when off. */
  edit_style?: unknown;
  /** Clipped from a stream that was live at the time (live_source.py). */
  live?: LiveTaskInfo | null;
  /** The continuous live session this task is a part of, with its parts so far. */
  live_session?: LiveSessionInfo | null;
  /** Optional YouTube publishing defaults chosen when starting this task. */
  youtube_publishing?: {
    category_id?: string | null;
    category_name?: string | null;
    language?: string | null;
    channel_ids?: string[];
  } | null;
}

// Params each note needs; a note missing one is not shown rather than shown half-filled.
const NOTE_PARAMS: Record<string, string[]> = {
  PART_COUNT_REDUCED: ["requested", "actual"],
  STORY_ARC_SELECTED: ["start", "end"],
  CHAPTERS_LEFT_OUT: ["chapters"],
  TOPIC_THIN: ["count"],
  TOPIC_BROADENED: ["topic", "interpretation"],
};

/** Note params ready for ICU: source times in seconds become M:SS. */
function noteParams(note: WorkflowNote, plan: WorkflowPlan | null, clipCount: number) {
  const params: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(note.params ?? {})) {
    params[key] = (key === "start" || key === "end") && typeof value === "number" ? sourceTimestamp(value) : value;
  }
  if (note.code === "TOPIC_THIN" && params.count === undefined) params.count = plan?.topic?.found ?? clipCount;
  return (NOTE_PARAMS[note.code] ?? []).every((key) => params[key] !== undefined && params[key] !== null) ? params : null;
}

const NO_CLIPS: Clip[] = [];
const NO_CONNECTIONS: SocialConnection[] = [];
const NO_PROVIDERS: SocialProviderStatus[] = [];

function sourceLabel(source: VideoSourceKind, uploadLabel: string) {
  return source === "upload" ? uploadLabel : VIDEO_SOURCE_LABELS[source];
}

/** Link back to the YouTube/Twitch/Kick video a task was cut from, when its URL is stored. */
function originalVideoUrl(task: Pick<TaskDetails, "source_type" | "source_url" | "source_start_seconds">): string | null {
  if (videoSourceKind(task.source_type) === "upload" || !task.source_url) return null;
  try {
    const url = new URL(task.source_url);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    // A clipped part opens the original where the part starts.
    const start = Math.floor(task.source_start_seconds ?? 0);
    if (start > 0) {
      const kind = videoSourceKind(task.source_type);
      if (kind === "youtube") url.searchParams.set("t", `${start}s`);
      else if (kind === "twitch") url.searchParams.set("t", `${Math.floor(start / 3600)}h${Math.floor((start % 3600) / 60)}m${start % 60}s`);
    }
    return url.href;
  } catch {
    return null;
  }
}

const TaskClipTile = memo(function TaskClipTile({
  clip,
  index,
  taskId,
  busy,
  rendering,
  renderingLabel,
  best,
  editable,
  partTotal,
  onOpenIndex,
  onDownloadClip,
  onRequestDelete,
}: {
  clip: Clip;
  index: number;
  taskId: string;
  busy: boolean;
  rendering: boolean;
  renderingLabel: string;
  best: boolean;
  editable: boolean;
  partTotal?: number;
  onOpenIndex: (index: number) => void;
  onDownloadClip: (clip: Clip) => void;
  onRequestDelete?: (clipId: string) => void;
}) {
  const handleOpen = useCallback(() => onOpenIndex(index), [onOpenIndex, index]);
  const handleDownload = useCallback(() => onDownloadClip(clip), [onDownloadClip, clip]);
  const handleDelete = useMemo(
    () => (onRequestDelete ? () => onRequestDelete(clip.id) : undefined),
    [onRequestDelete, clip.id],
  );

  if (rendering) {
    return (
      <div className="relative" aria-busy="true">
        <ClipTile
          clip={clip}
          taskId={taskId}
          busy
          best={best}
          partTotal={partTotal}
          onOpen={handleOpen}
          onDownload={handleDownload}
          editable={false}
        />
        <div className="pointer-events-none absolute inset-x-0 top-0 flex aspect-[9/16] items-center justify-center rounded-xl bg-background/60 backdrop-blur-[2px]">
          <span className="flex items-center gap-1.5 rounded-full bg-background/90 px-2.5 py-1 text-xs font-medium shadow-sm">
            <Loader2 className="size-3.5 animate-spin" />{renderingLabel}
          </span>
        </div>
      </div>
    );
  }

  return (
    <ClipTile
      clip={clip}
      taskId={taskId}
      busy={busy}
      best={best}
      partTotal={partTotal}
      onOpen={handleOpen}
      onDownload={handleDownload}
      onDelete={handleDelete}
      editable={editable}
    />
  );
});

export default function TaskPage() {
  const t = useTranslations("task");
  const tLibrary = useTranslations("library");
  const locale = useLocale();
  const params = useParams();
  const searchParams = useSearchParams();
  const alreadyProcessing = searchParams.get("already") === "1";
  const router = useRouter();
  const { data: session } = useSession();
  const queryClient = useQueryClient();
  const taskId = params.id ? String(params.id) : "";
  const taskQuery = useTaskDetail<TaskDetails, Clip>(taskId, (kind, status) =>
    kind === "task" ? t("errors.fetchTask", { status }) : t("errors.fetchClips", { status }));
  const task = taskQuery.data?.task ?? null;
  const clips = taskQuery.data?.clips ?? NO_CLIPS;
  // Progress lives on the cached task: a fetch sets it and SSE events overwrite it.
  const progress = task?.progress ?? 0;
  const progressMessage = task?.progress_message ?? "";
  // A failed load the user asked for (first load, Retry, refresh after an action) replaces the page;
  // a failed background refresh keeps the last task on screen.
  // `errorUpdatedAt` of that failure: it stands until the task loads again (any later success clears it).
  const [foregroundErrorAt, setForegroundErrorAt] = useState<number | null>(null);
  const foregroundFailed = foregroundErrorAt !== null && taskQuery.dataUpdatedAt <= foregroundErrorAt;
  const error = taskQuery.status === "error" && (foregroundFailed || !taskQuery.data)
    ? (taskQuery.error instanceof Error ? taskQuery.error.message : t("errors.load"))
    : null;
  const failureCode = task?.status === "error" && isWorkflowErrorCode(task.error_code) ? task.error_code : null;
  // Source failures a retry can't fix get their own explanation.
  const failedBody = task?.error_code === "youtube_age_restricted"
    ? t("failedBodyAgeRestricted")
    : task?.error_code === "youtube_geo_restricted"
      ? t("failedBodyGeoRestricted")
      : t("failedBody");
  // Next steps on the failure screen stay inside what this user may make.
  const workflowsInfo = useWorkflowsInfo(Boolean(failureCode));
  const [isEditing, setIsEditing] = useState(false);
  const [editedTitle, setEditedTitle] = useState("");
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [deletingClipId, setDeletingClipId] = useState<string | null>(null);
  const [selectedClipIds, setSelectedClipIds] = useState<string[]>([]);
  const [showDeleteSelectedDialog, setShowDeleteSelectedDialog] = useState(false);
  const [isDeletingSelected, setIsDeletingSelected] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  const [clipJob, setClipJob] = useState<ClipJob | null>(null);
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const [billingSummary] = useBillingSummary(Boolean(session?.user?.id));
  const [upgradeReason, setUpgradeReason] = useState<UpgradeReason | null>(null);
  // A free preview (onboarding): its best clip is here, the rest are listed until a plan unlocks them.
  const preview = previewOf(task);
  const lockedPreview = isLockedPreview(task) && task?.status === "completed";
  const paidReturn = searchParams.get("billing") === "success";
  const previewUnlock = usePreviewUnlock(taskId, lockedPreview, paidReturn, () => {
    window.history.replaceState(null, "", `/tasks/${taskId}`);
    void taskQuery.refetch();
  });
  const askToUnlock = () => {
    if (hasPaidAccess(billingSummary?.plan, billingSummary?.subscription_status, billingSummary?.subscription_provider)) {
      void previewUnlock.unlock({ retryUntilPaid: false });
      return;
    }
    void requestUnlockWhenPaid(taskId);
    setUpgradeReason({ kind: "preview", more: Math.max(1, (preview?.found ?? 2) - 1) });
  };
  const [sortBy, setSortBy] = useState<"score" | "timeline">("score");
  // The first load picks the workflow's default order; after that the user's choice stays.
  const sortChosen = useRef(false);
  const [focusIndex, setFocusIndex] = useState<number | null>(null);
  const [isDownloadingAll, setIsDownloadingAll] = useState(false);

  const taskApiUrl = "/api/tasks";

  // Publishing context loads when a publish button is visible (series/hero views or focused clip dialog);
  // posts poll while one is in flight or scheduled so outcome toasts always land.
  const workflow = taskWorkflow(task);
  // Only measure visits that witnessed generation, not a later library visit.
  const playback = useRef<{ task: string; visible?: number; sent?: boolean } | null>(null);
  useEffect(() => {
    if (!task || task.id !== taskId) return;
    if (playback.current?.task !== task.id) {
      playback.current = ACTIVE_TASK_STATUSES.includes(task.status) ? { task: task.id } : null;
    }
    if (playback.current && clips.length) playback.current.visible ??= performance.now();
  }, [task, taskId, clips.length]);

  function measureFirstClip(target: EventTarget) {
    const visit = playback.current;
    if (!task || !visit || visit.task !== task.id || visit.sent || visit.visible === undefined) return;
    if (!(target instanceof HTMLVideoElement)) return;
    // Hover previews seek with a media fragment. Keep the version query.
    const src = target.getAttribute("src")?.split("#", 1)[0];
    if (!clips.some((clip) => getClipUrl(clip.video_url, clip.filename) === src)) return;
    const elapsed = Date.now() - Date.parse(task.created_at);
    if (!Number.isFinite(elapsed) || elapsed < 0) return;
    visit.sent = true;
    trackEvent("first_clip_can_play", {
      workflow,
      seconds_since_creation: elapsed / 1000,
      seconds_since_visible: (performance.now() - visit.visible) / 1000,
    });
  }
  const isSeries = workflow === "series";
  const heroClip = SINGLE_OUTPUT.has(workflow) && clips.length === 1 ? clips[0] : null;
  const socialEnabled = Boolean(session?.user?.id) && task?.status === "completed";
  const publishSurfaceVisible = focusIndex !== null || isSeries || Boolean(heroClip);
  const socialContext = useSocialPublishContext(socialEnabled && publishSurfaceVisible);
  const socialConnections = socialContext.connections ?? NO_CONNECTIONS;
  const socialProviders = socialContext.providers ?? NO_PROVIDERS;
  const { posts: socialPosts, reload: loadSocialPosts } = useTaskSocialPosts(taskId, socialEnabled);
  useSocialPostToasts(socialPosts);

  const buildSupportError = useCallback(async (response: Response, fallbackMessage: string) => {
    const parsed = await parseApiError(response, fallbackMessage);
    return formatSupportMessage(parsed);
  }, []);

  const syncSortFromTask = useCallback((taskData: TaskDetails) => {
    if (!sortChosen.current) {
      sortChosen.current = true;
      setSortBy(defaultSort(taskWorkflow(taskData)));
    }
  }, []);

  const shownTask = taskQuery.data?.task;
  useEffect(() => {
    if (!shownTask) return;
    syncSortFromTask(shownTask);
  }, [shownTask, syncSortFromTask]);

  const { refetch: refetchTask } = taskQuery;
  /** Reload the task the user is waiting on: a failure shows the error page. */
  const reloadTask = useCallback(async () => {
    const result = await refetchTask();
    setForegroundErrorAt(result.status === "error" ? result.errorUpdatedAt : null);
    if (result.status === "success") syncSortFromTask(result.data.task);
  }, [refetchTask, syncSortFromTask]);
  /** Refresh behind the scenes (SSE reconcile, finished clip job): a failure keeps what is on screen. */
  const refreshTaskInBackground = useCallback(async () => {
    await refetchTask({ cancelRefetch: false });
  }, [refetchTask]);

  const editStylesInfo = useEditStylesInfo(Boolean(session?.user?.id));

  const { reconnecting } = useTaskProgress<Clip>({
    taskId,
    active: ACTIVE_TASK_STATUSES.includes(task?.status || ""),
    refresh: refreshTaskInBackground,
    onProgress: (data) => updateTaskDetail<TaskDetails, Clip>(queryClient, taskId, (current) => ({
      ...current,
      task: {
        ...current.task,
        ...(typeof data.progress === "number" ? { progress: data.progress } : {}),
        ...(typeof data.message === "string" ? { progress_message: data.message } : {}),
        ...(typeof data.stage === "string" ? { processing_stage: data.stage } : {}),
        ...(data.stage === "downloading" || typeof data.downloaded_bytes === "number"
          ? {
              download_details: {
                stage: data.stage,
                downloaded_bytes: data.downloaded_bytes,
                total_bytes: data.total_bytes,
                download_percent: data.download_percent,
                speed_bytes_per_sec: data.speed_bytes_per_sec,
                eta_seconds: data.eta_seconds,
                quality: data.quality,
                retry_attempt: data.retry_attempt,
              },
            }
          : {}),
      },
    })),
    onClip: (clip) => updateTaskDetail<TaskDetails, Clip>(queryClient, taskId, (current) => ({
      ...current,
      clips: [...current.clips.filter((item) => item.id !== clip.id), clip].sort((a, b) => a.clip_order - b.clip_order),
    })),
  });

  const runAction = async (name: string, action: () => Promise<void>) => {
    if (pendingAction) return;
    setPendingAction(name);
    try { await action(); }
    catch (err) { toast.error(err instanceof Error ? err.message : t("errors.action")); }
    finally { setPendingAction(null); }
  };

  const formatDuration = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, "0")}`;
  };

  const getHookTypeLabel = (hookType: string | null) => {
    const labels: Record<string, string> = {
      question: t("hooks.question"),
      statement: t("hooks.statement"),
      statistic: t("hooks.statistic"),
      story: t("hooks.story"),
      contrast: t("hooks.contrast"),
      none: t("hooks.none"),
    };
    return labels[hookType || "none"] || hookType || t("hooks.fallback");
  };

  const handleEditTitle = async () => {
    if (!editedTitle.trim() || !session?.user?.id || !params.id) return;

    try {
      const response = await fetch(`${taskApiUrl}/${params.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: editedTitle }),
      });

      if (response.ok) {
        updateTaskDetail<TaskDetails, Clip>(queryClient, taskId, (current) => ({ ...current, task: { ...current.task, source_title: editedTitle } }));
        setIsEditing(false);
      } else {
        toast.error(await buildSupportError(response, t("errors.updateTitle")));
      }
    } catch (err) {
      console.error("Error updating title:", err);
      toast.error(err instanceof Error ? err.message : t("errors.updateTitle"));
    }
  };

  // A deleted task's cache goes once the page has left, so Back shows the server's answer, not the old task.
  const taskDeleted = useRef(false);
  useEffect(() => () => {
    if (taskDeleted.current) forgetTaskDetail(queryClient, taskId);
  }, [queryClient, taskId]);

  const handleDeleteTask = async () => {
    if (!session?.user?.id || !params.id) return;

    setIsDeleting(true);
    try {
      const response = await fetch(`${taskApiUrl}/${params.id}`, {
        method: "DELETE",
      });

      if (response.ok) {
        removeTaskDrafts(String(params.id));
        taskDeleted.current = true;
        dropDeletedTaskFromLists(queryClient, taskId, session.user.id);
        router.push("/list");
      } else {
        toast.error(await buildSupportError(response, t("errors.deleteTask")));
      }
    } catch (err) {
      console.error("Error deleting task:", err);
      toast.error(err instanceof Error ? err.message : t("errors.deleteTask"));
    } finally {
      setIsDeleting(false);
      setShowDeleteDialog(false);
    }
  };

  const handleDeleteClip = async (clipId: string) => {
    if (!session?.user?.id || !params.id) return;

    try {
      const response = await fetch(`${taskApiUrl}/${params.id}/clips/${clipId}`, {
        method: "DELETE",
      });

      if (response.ok) {
        removeTaskDrafts(String(params.id), clipId);
        updateTaskDetail<TaskDetails, Clip>(queryClient, taskId, (current) => ({ ...current, clips: current.clips.filter((clip) => clip.id !== clipId) }));
        setDeletingClipId(null);
      } else {
        toast.error(await buildSupportError(response, t("errors.deleteClip")));
      }
    } catch (err) {
      console.error("Error deleting clip:", err);
      toast.error(err instanceof Error ? err.message : t("errors.deleteClip"));
    }
  };

  const handleDeleteSelectedClips = async () => {
    if (!session?.user?.id || !params.id || selectedClipIds.length === 0) return;
    setIsDeletingSelected(true);
    try {
      const results = await Promise.allSettled(
        selectedClipIds.map(async (clipId) => {
          const response = await fetch(`${taskApiUrl}/${params.id}/clips/${clipId}`, { method: "DELETE" });
          if (!response.ok) {
            throw new Error(await buildSupportError(response, t("errors.deleteClip")));
          }
          return clipId;
        }),
      );
      const deletedIds = results
        .filter((r): r is PromiseFulfilledResult<string> => r.status === "fulfilled")
        .map((r) => r.value);
      if (deletedIds.length > 0) {
        for (const id of deletedIds) removeTaskDrafts(String(params.id), id);
        const deletedSet = new Set(deletedIds);
        updateTaskDetail<TaskDetails, Clip>(queryClient, taskId, (current) => ({
          ...current,
          clips: current.clips.filter((clip) => !deletedSet.has(clip.id)),
        }));
        setSelectedClipIds((prev) => prev.filter((id) => !deletedSet.has(id)));
      }
      const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failed) {
        toast.error(failed.reason instanceof Error ? failed.reason.message : t("errors.deleteClip"));
      }
      setShowDeleteSelectedDialog(false);
    } finally {
      setIsDeletingSelected(false);
    }
  };

  /** A clip job is queued or running: its clips are locked and no second re-render can be queued. */
  const clipJobActive = Boolean(clipJob && !clipJob.error);

  const clipJobId = clipJob && !clipJob.error ? clipJob.id : null;
  useEffect(() => {
    if (!clipJobId || !params.id) return;
    const taskId = String(params.id);
    const fail = (error: string, retry?: (job: ClipJob) => ClipJob["retry"]) =>
      setClipJob((current) => current && current.id === clipJobId ? { ...current, error, retry: retry?.(current) } : current);
    return followClipJob(`${taskApiUrl}/${taskId}/clip-jobs/${clipJobId}`, {
      onProgress: (progress) => setClipJob((current) => current && current.id === clipJobId ? { ...current, progress } : current),
      onEnd: (end) => {
        if (end.status === "unreachable") return fail(t("fx.jobUnreachable"), () => "resume");
        storeClipJob(taskId, null);
        if (end.status === "denied") return fail(t("fx.jobDenied"));
        if (end.status === "failed") {
          const known = end.code && t.has(`fx.jobErrors.${end.code}`) ? t(`fx.jobErrors.${end.code}`) : null;
          return fail(t("fx.jobFailed", { message: known ?? (end.message || t("errors.applySettings")) }));
        }
        setClipJob(null);
        void refreshTaskInBackground().then(() => { if (end.status === "done") toast.success(t("fx.applied")); });
      },
    });
  }, [clipJobId, params.id, taskApiUrl, refreshTaskInBackground, t]);

  const dismissClipJob = () => {
    if (params.id) storeClipJob(String(params.id), null);
    setClipJob(null);
  };
  const retryClipJob = () => {
    if (!clipJob?.error) return;
    if (clipJob.retry === "resume") {
      setClipJob({ ...clipJob, error: null, retry: undefined });
    }
  };

  const downloadOriginal = (clip: Clip) => {
    const link = document.createElement("a");
    const url = getClipUrl(clip.video_url, clip.filename);
    link.href = `${url}${url.includes("?") ? "&" : "?"}download=true`;
    link.download = clip.filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    if (session?.user?.id) void trackClipExport({ userId: session.user.id, surface: "task", format: "original" });
  };

  const handleDownloadClip = (clip: Clip) => {
    downloadOriginal(clip);
  };

  const handleDownloadAll = async () => {
    if (!task?.id || isDownloadingAll) return;

    setIsDownloadingAll(true);
    try {
      await downloadAllClips({
        taskApiUrl,
        taskId: task.id,
        readError: (response) => buildSupportError(response, t("errors.downloadAll")),
        fallbackMessage: t("errors.downloadAll"),
      });
      if (session?.user?.id) void trackClipExport({ userId: session.user.id, surface: "task", format: "zip" });
    } catch (downloadError) {
      toast.error(downloadError instanceof Error ? downloadError.message : t("errors.downloadAll"));
    } finally {
      setIsDownloadingAll(false);
    }
  };

  const handleResume = () => {
    if (!task) return;
    void runAction("retry", async () => {
      try {
        await requestAction(`${taskApiUrl}/${task.id}/resume`, "POST");
      } catch (err) {
        const reason = err instanceof ApiRequestError ? upgradeReasonForError(err.code, err.detail, undefined) : null;
        if (!reason) throw err;
        setUpgradeReason(reason);
        return;
      }
      // Finished clips stay and the worker renders only what's missing.
      await reloadTask();
      toast.success(t("toasts.retryQueued"));
    });
  };

  // A new generation from the same source and settings (failure next steps).
  const handleStartWorkflow = (workflow: Workflow, topic?: string) => {
    if (!task?.source_url) return;
    void runAction(createActionId(workflow, topic), async () => {
      const response = await fetch("/api/tasks/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(buildRecreateBody(
          task,
          { workflow, topic },
          workflowsInfo?.workflows.find((entry) => entry.id === workflow)?.customizable !== false && workflowsInfo?.enabled !== false,
          // The task's dynamic edits carry over only while they're on for this user (same sanitiser as the create screen).
          editStylesInfo,
        )),
      });
      if (!response.ok) {
        const info = await parseApiError(response, t("errors.createTask"));
        const reason = upgradeReasonForError(info.code, info.detail, undefined);
        if (reason) {
          setUpgradeReason(reason);
          return;
        }
        throw new Error(formatSupportMessage(info));
      }
      const created = (await response.json()) as { task_id?: string; duplicate?: boolean; code?: string };
      if (!created.task_id) throw new Error(t("errors.createTask"));
      window.location.href = taskPathFromCreate(created);
    });
  };

  const refreshToolbarButton = (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="h-8"
      disabled={taskQuery.isFetching}
      onClick={() => void reloadTask()}
    >
      <RefreshCw className={cn("size-3.5", taskQuery.isFetching && "animate-spin")} />
      Refresh
    </Button>
  );

  const handleDownloadClipRef = useRef<(clip: Clip) => void>(() => {});
  handleDownloadClipRef.current = handleDownloadClip;
  const stableDownloadClip = useCallback((clip: Clip) => {
    handleDownloadClipRef.current(clip);
  }, []);
  const handleOpenClipIndex = useCallback((index: number) => {
    setFocusIndex(index);
  }, []);
  const handleRequestDeleteClip = useCallback((clipId: string) => {
    setDeletingClipId(clipId);
  }, []);

  const plan = task?.workflow_plan ?? null;
  // Series keep story order and recaps/trailers are one video, so only highlights and topic clips sort.
  const sortable = !isSeries && !SINGLE_OUTPUT.has(workflow);
  const sortedClips = useMemo(
    () =>
      isSeries
        ? orderedParts(clips)
        : sortable && sortBy === "score"
          ? [...clips].sort((a, b) => (b.virality_score ?? 0) - (a.virality_score ?? 0) || a.clip_order - b.clip_order)
          : clips,
    [isSeries, sortable, sortBy, clips],
  );
  const bestScore = useMemo(
    () => (SCORED.has(workflow) ? clips.reduce((best, clip) => Math.max(best, clip.virality_score || 0), 0) : 0),
    [workflow, clips],
  );
  const totalSeconds = useMemo(
    () => clips.reduce((sum, clip) => sum + (clip.duration || 0), 0),
    [clips],
  );

  if (taskQuery.isPending) return <PageLoading />;
  if (error) return <PageError message={error} retry={() => void reloadTask()} />;

  const readOnly = Boolean(
    session?.user?.id &&
    session.user.id !== "local-user" &&
    task?.user_id &&
    session.user.id !== task.user_id,
  );
  const sourceVideoUrl = task ? originalVideoUrl(task) : null;
  const hasClips = task?.status === "completed" && clips.length > 0;
  const isActive = task?.status === "processing" || task?.status === "queued";
  const focusedClip = focusIndex !== null ? (sortedClips[focusIndex] ?? null) : null;
  const partTotal = isSeries ? seriesPartTotal(plan, clips) : undefined;
  const seriesIncomplete = isSeries && unfinishedSeries(task?.status, plan, clips) !== null;
  const topicName = plan?.topic?.query || task?.workflow_options?.topic || plan?.title || "";
  const instructions = task?.workflow_options?.instructions?.trim();
  const requestedClips = workflow === "highlights" && typeof task?.workflow_options?.advanced?.max_clips === "number"
    ? task.workflow_options.advanced.max_clips
    : null;
  const expectedTotal = task
    ? requestedClips ?? ((isSeries && plan?.parts?.length) || expectedOutputs(workflow, task.source_duration_seconds, task.workflow_options?.part_count))
    : 0;
  const workflowBadge = workflow === "highlights" ? null
    : workflow === "series"
      ? (partTotal || task?.workflow_options?.part_count
        ? t("workflowBadge.series", { count: partTotal || task?.workflow_options?.part_count || 0 })
        : t("workflowBadge.seriesPending"))
      : workflow === "topic" ? t("workflowBadge.topic", { topic: topicName }) : t(`workflowBadge.${workflow}`);
  const planNotes = (plan?.notes ?? []).flatMap((note) => {
    // The topic header already says when coverage is thin.
    if (note.code === "TOPIC_THIN" || !t.has(`workflowNotes.${note.code}`)) return [];
    const values = noteParams(note, plan, clips.length);
    return values ? [{ code: note.code, text: t(`workflowNotes.${note.code}`, values) }] : [];
  });

  const refreshAction = refreshToolbarButton;

  // One lock for every view: a clip being re-rendered can't be edited, deleted, published or opened in the studio.
  const renderingClip = (clip: Clip) => Boolean(clipJob && clipJobActive && (clipJob.clipIds === "all" || clipJob.clipIds.includes(clip.id)));

  const publishButton = (clip: Clip) => task?.status === "completed" && !renderingClip(clip) ? (
    <ClipPublishButton
      key={clip.id}
      taskId={task.id}
      clip={clip}
      connections={socialConnections}
      providers={socialProviders}
      onChanged={loadSocialPosts}
    />
  ) : null;

  const focusedRendering = focusedClip ? renderingClip(focusedClip) : false;
  const tileTaskId = task?.id ?? String(params.id);
  const tileEditable = task?.status === "completed" && !readOnly && !lockedPreview;
  const tileRenderingLabel = t("fx.rendering");
  const renderTile = (clip: Clip, index: number) => (
    <TaskClipTile
      key={clip.id}
      clip={clip}
      index={index}
      taskId={tileTaskId}
      busy={pendingAction === clip.id}
      rendering={renderingClip(clip)}
      renderingLabel={tileRenderingLabel}
      best={bestScore > 0 && clip.virality_score === bestScore}
      partTotal={partTotal}
      editable={tileEditable}
      onOpenIndex={handleOpenClipIndex}
      onDownloadClip={stableDownloadClip}
      onRequestDelete={readOnly ? undefined : handleRequestDeleteClip}
    />
  );

  return (
    <main onCanPlayCapture={(event) => measureFirstClip(event.target)} className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-8 md:py-8">
      <Link href="/list" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-3.5" />{t("back")}
      </Link>

      {task && (
        <header className="mt-3 flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
          <div className="min-w-0 flex-[1_1_32rem]">
            {isEditing ? (
              <form className="flex items-center gap-2" onSubmit={(e) => { e.preventDefault(); void handleEditTitle(); }}>
                <Input
                  value={editedTitle}
                  onChange={(e) => setEditedTitle(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Escape") { setIsEditing(false); setEditedTitle(task.source_title); } }}
                  className="h-auto py-1 font-display text-xl font-bold md:text-2xl"
                  aria-label={t("titleLabel")}
                  autoFocus
                />
                <Button type="submit" aria-label={t("saveTitle")} size="icon" disabled={!editedTitle.trim()}><Check className="size-4" /></Button>
                <Button type="button" size="icon" variant="ghost" aria-label={t("cancelTitle")} onClick={() => { setIsEditing(false); setEditedTitle(task.source_title); }}><X className="size-4" /></Button>
              </form>
            ) : (
              <div className="group flex items-start gap-2">
                <div className="min-w-0">
                  <h1 className={cn("min-w-0 break-words font-display text-xl font-bold tracking-tight md:text-2xl", isActive && "title-sheen")}>{task.source_title}</h1>
                  {plan?.title && workflow !== "topic" && workflow !== "highlights" && (
                    <p className="mt-0.5 text-sm text-muted-foreground">{plan.title}</p>
                  )}
                </div>
                {!readOnly && (
                  <Button size="icon-sm" variant="ghost" aria-label={t("editTitle")} className="mt-0.5 shrink-0 text-muted-foreground opacity-100 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100"
                    onClick={() => { setIsEditing(true); setEditedTitle(task.source_title); }}>
                    <Edit2 className="size-4" />
                  </Button>
                )}
              </div>
            )}
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 text-sm text-muted-foreground">
              {!isActive && <StatusBadge status={task.status} />}
              {workflowBadge && (
                <span className="max-w-full truncate rounded-full border bg-background px-2.5 py-0.5 text-xs font-medium text-foreground">{workflowBadge}</span>
              )}
              {sourceVideoUrl ? (
                <a href={sourceVideoUrl} target="_blank" rel="noopener noreferrer" title={t("originalVideo")} className="flex items-center gap-1.5 hover:text-foreground">
                  <VideoSourceIcon source={videoSourceKind(task.source_type)} className="size-3.5" aria-hidden labelled />{sourceLabel(videoSourceKind(task.source_type), tLibrary("card.upload"))}<ExternalLink className="size-3" aria-hidden />
                </a>
              ) : (
                <span className="flex items-center gap-1.5"><VideoSourceIcon source={videoSourceKind(task.source_type)} className="size-3.5" aria-hidden labelled />{sourceLabel(videoSourceKind(task.source_type), tLibrary("card.upload"))}</span>
              )}
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="flex cursor-default items-center gap-1.5"><Clock className="size-3.5" />{timeAgoLabel(task.created_at, locale)}</span>
                </TooltipTrigger>
                <TooltipContent>
                  {new Date(task.created_at).toLocaleString(intlLocale(locale), { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short" })}
                </TooltipContent>
              </Tooltip>
              {task.live && !task.live_session && (
                <span className="flex items-center gap-1.5" data-testid="live-source">
                  <span aria-hidden className="inline-flex size-1.5 rounded-full bg-red-500" />
                  {task.live.channel ? t("liveFrom", { channel: task.live.channel }) : t("liveSource")}
                </span>
              )}
              {task.source_start_seconds != null && task.source_end_seconds != null && (
                <span className="tabular-nums" data-testid="source-range">
                  {t("sourceRange", { start: formatClock(task.source_start_seconds), end: formatClock(task.source_end_seconds) })}
                </span>
              )}
              {isActive && task.source_duration_seconds ? <span className="tabular-nums">{t("sourceLength", { duration: formatDuration(task.source_duration_seconds) })}</span> : null}
              {clips.length > 0 && (
                <span className="tabular-nums">
                  {/* Series, recaps and trailers already name their output in the badge. */}
                  {workflow === "highlights" || workflow === "topic"
                    ? t("clipsTotal", { count: clips.length, duration: formatDuration(totalSeconds) })
                    : t("outputLength", { duration: formatDuration(totalSeconds) })}
                </span>
              )}
              {workflow === "highlights" && typeof task.workflow_options?.advanced?.max_clips === "number" && (
                <span className="tabular-nums">{t("clipsRequested", { count: task.workflow_options.advanced.max_clips })}</span>
              )}
              {task.add_subtitles === false && <span className="tabular-nums">{t("subtitlesOff")}</span>}
              {instructions && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button type="button" className="flex items-center gap-1.5 hover:text-foreground"><MessageSquareText className="size-3.5" />{t("instructionsUsed")}</button>
                  </TooltipTrigger>
                  <TooltipContent className="max-w-sm whitespace-pre-line text-left">{instructions}</TooltipContent>
                </Tooltip>
              )}
              {readOnly && <span>{t("readOnly")}</span>}
            </div>
            {planNotes.length > 0 && (
              <ul className="mt-2 space-y-0.5 text-xs text-muted-foreground">
                {planNotes.map((note) => <li key={note.code}>{note.text}</li>)}
              </ul>
            )}
          </div>

          {!readOnly && (
          <div className="flex shrink-0 items-center gap-2">
            {isActive && (
              <>
                <Button size="sm" variant="outline" disabled={pendingAction !== null}
                  onClick={() => void runAction("pause", async () => {
                    await requestAction(`${taskApiUrl}/${task.id}/pause`, "POST");
                    await reloadTask();
                    toast.success("Task paused with partial files saved");
                  })}>
                  <PauseCircle className="size-4" />Pause
                </Button>
                <Button size="sm" variant="outline" disabled={pendingAction !== null}
                  onClick={() => void runAction("cancel", async () => {
                    await requestAction(`${taskApiUrl}/${task.id}/cancel`, "POST");
                    await reloadTask();
                    toast.success(t("toasts.cancelled"));
                  })}>
                  {t("cancel")}
                </Button>
              </>
            )}
            {/* Workflow failures and an unfinished series offer their own next step in the body. */}
            {((task.status === "cancelled" && !seriesIncomplete) || (task.status === "error" && !failureCode)) && (
              <Button size="sm" disabled={pendingAction !== null} onClick={handleResume}>
                <RotateCcw className="size-4" />{task.last_checkpoint ? "Resume from Checkpoint" : t("retryGeneration")}
              </Button>
            )}
            {hasClips && (
              <>
                {!lockedPreview && (
                  clipJobActive ? (
                    <Button size="sm" disabled>
                      <Clapperboard className="size-4" />{t("openEditor")}
                    </Button>
                  ) : (
                    <Button size="sm" asChild>
                      <Link href={`/tasks/${task.id}/edit`}><Clapperboard className="size-4" />{t("openEditor")}</Link>
                    </Button>
                  )
                )}
              </>
            )}
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild>
                <Button size="icon-sm" variant="ghost" aria-label={t("moreActions")}>
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem variant="destructive" onSelect={() => setShowDeleteDialog(true)}>
                  <Trash2 />{t("deleteGeneration")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
          )}
        </header>
      )}

      <div className="mt-8">
        {alreadyProcessing && task && (task.status === "queued" || task.status === "processing") && (
          <p role="status" className="mb-4 text-sm text-muted-foreground">{t("alreadyProcessing")}</p>
        )}
        {reconnecting && <p role="status" className="mb-4 text-sm text-muted-foreground">{readOnly ? t("reconnectingOther") : t("reconnectingOwn")}</p>}
        {clipJob && (
          clipJob.error ? (
            <div role="alert" className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/20 bg-destructive/5 p-4">
              <p className="text-sm">{clipJob.error}</p>
              <span className="flex gap-2">
                <Button size="sm" variant="ghost" onClick={dismissClipJob}>{t("cancel")}</Button>
                {clipJob.retry === "resume" && (
                  <Button size="sm" onClick={retryClipJob} disabled={clipJobActive}>
                    <RotateCcw className="size-4" />{t("fx.retry")}
                  </Button>
                )}
              </span>
            </div>
          ) : (
            <div role="status" className="mb-6 flex items-center gap-3 rounded-lg border bg-muted/40 p-3 text-sm">
              <Loader2 className="size-4 shrink-0 animate-spin text-muted-foreground" />
              <span className="min-w-0 flex-1">{t("fx.rendering")}</span>
              {clipJob.progress > 0 && <span className="tabular-nums text-muted-foreground">{Math.round(clipJob.progress * 100)}%</span>}
            </div>
          )
        )}

        {task?.live_session && (
          <LiveSessionPanel taskId={task.id} session={task.live_session} readOnly={readOnly} />
        )}

        {isActive && task ? (
          <div className="space-y-8">
            <ProcessingPanel status={task.status} progress={progress} message={progressMessage} workflow={workflow}
              phaseSince={Date.parse(task.updated_at)} sourceSeconds={task.source_duration_seconds}
              downloadDetails={task.download_details} processingStage={task.processing_stage}
              lastCheckpoint={task.last_checkpoint} retryCount={task.retry_count}
              upload={videoSourceKind(task.source_type) === "upload"} outputs={preview && !preview.unlocked_at ? 1 : Math.max(clips.length, expectedTotal)}
              onStop={() => void runAction("cancel", async () => {
                await requestAction(`${taskApiUrl}/${task.id}/cancel`, "POST");
                await reloadTask();
                toast.success(t("toasts.cancelled"));
              })}
/>
            <ProcessingSlots status={task.status} progress={progress} message={progressMessage}
              className={SINGLE_OUTPUT.has(workflow) ? "mx-auto max-w-[16rem] grid-cols-1 sm:grid-cols-1 lg:grid-cols-1 xl:grid-cols-1" : undefined}
              total={preview && !preview.unlocked_at ? 1 : clipProgressFromMessage(progressMessage)?.total ?? Math.max(clips.length, expectedTotal)}>
              {sortedClips.map(renderTile)}
            </ProcessingSlots>
          </div>
        ) : !task ? (
          <div className="flex min-h-[50vh] items-center justify-center"><Loader2 className="size-5 animate-spin text-muted-foreground" /></div>
        ) : task.status === "cancelled" && clips.length === 0 ? (
          <EmptyState icon={<PauseCircle className="size-7" />} title={t("cancelledTitle")} body={t("cancelledBody")} />
        ) : failureCode ? (
          <WorkflowFailure
            code={failureCode}
            workflow={workflow}
            plan={plan}
            topic={task.workflow_options?.topic}
            sourceSeconds={task.source_duration_seconds}
            canCreate={Boolean(task.source_url)}
            offered={workflowsInfo ? availableWorkflows(workflowsInfo) : null}
            readOnly={readOnly}
            pendingAction={pendingAction}
            onCreate={handleStartWorkflow}
            onResume={handleResume}
          />
        ) : task.status === "error" && clips.length === 0 ? (
          <EmptyState tone="error" icon={<AlertCircle className="size-7" />} title={t("failedTitle")} body={failedBody}>
            <div className="flex items-center gap-2">
              <Button size="sm" disabled={pendingAction !== null} onClick={handleResume}>
                <RotateCcw className="size-3.5" />{task.last_checkpoint ? "Resume from checkpoint" : t("retryGeneration")}
              </Button>
              <Button asChild variant="outline"><Link href="/"><ArrowLeft className="size-3.5" />{t("backHome")}</Link></Button>
            </div>
          </EmptyState>
        ) : clips.length === 0 ? (
          <EmptyState icon={<AlertCircle className="size-7" />} title={t("noClipsTitle")} body={t("noClipsBody")}>
            <Button asChild><Link href="/"><ArrowLeft className="size-4" />{t("tryAnother")}</Link></Button>
          </EmptyState>
        ) : isSeries ? (
          <SeriesView
            clips={sortedClips}
            plan={plan}
            taskId={task.id}
            status={task.status}
            editable={task.status === "completed" && !readOnly}
            locked={renderingClip}
            busyId={pendingAction}
            downloadingAll={isDownloadingAll}
            toolbar={refreshAction}
            onOpen={(clip) => setFocusIndex(sortedClips.findIndex((item) => item.id === clip.id))}
            onDownload={handleDownloadClip}
            onDownloadAll={() => void handleDownloadAll()}
            onResume={readOnly ? undefined : handleResume}
            resumeDisabled={pendingAction !== null}
            renderActions={publishButton}
          />
        ) : heroClip && SINGLE_OUTPUT.has(workflow) ? (
          <>
            <div className="mb-5 flex justify-end">{refreshAction}</div>
            <HeroClipView
              workflow={workflow as "recap" | "trailer"}
              clip={heroClip}
              plan={plan}
              taskId={task.id}
              editable={task.status === "completed" && !readOnly && !renderingClip(heroClip)}
              busy={pendingAction === heroClip.id || renderingClip(heroClip)}
              onDownload={() => handleDownloadClip(heroClip)}
              actions={publishButton(heroClip)}
            />
          </>
        ) : (
          <>
            {task.status === "error" && (
              <div role="status" className="mb-6 rounded-lg border border-destructive/20 bg-destructive/5 p-4">
                <div className="flex items-start gap-3">
                  <AlertCircle className="size-5 shrink-0 text-destructive" />
                  <div className="min-w-0 flex-1">
                    <p className="font-medium">{t("failedTitle")}</p>
                    <p className="mt-1 text-sm text-muted-foreground">{failedBody}</p>
                  </div>
                </div>
                <div className="mt-3">
                  <Button size="sm" disabled={pendingAction !== null} onClick={handleResume}>
                    <RotateCcw className="size-3.5" />{task.last_checkpoint ? "Resume from checkpoint" : t("retryGeneration")}
                  </Button>
                </div>
              </div>
            )}
                        {workflow === "topic" && topicName && (
              <div className="mb-5">
                <h2 className="text-base font-semibold">{t("topicHeader", { topic: topicName, count: clips.length })}</h2>
                {plan?.topic?.coverage === "thin" && (
                  <p className="mt-0.5 text-xs text-muted-foreground">{t("workflowNotes.TOPIC_THIN", { count: plan.topic.found ?? clips.length })}</p>
                )}
              </div>
            )}
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
              {!readOnly && sortedClips.length > 0 ? (
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="select-all-clips"
                    checked={sortedClips.length > 0 && sortedClips.every((c) => selectedClipIds.includes(c.id))}
                    onCheckedChange={(checked) => {
                      setSelectedClipIds(checked ? sortedClips.map((c) => c.id) : []);
                    }}
                    aria-label="Select all clips"
                  />
                  <label htmlFor="select-all-clips" className="cursor-pointer text-xs text-muted-foreground">
                    {selectedClipIds.length > 0 ? `${selectedClipIds.length} selected` : "Select all"}
                  </label>
                </div>
              ) : <span />}
              <div className="flex flex-wrap items-center gap-2">
                {sortable && (
                  <div className="inline-flex rounded-lg border bg-background p-0.5" role="tablist" aria-label={t("sortLabel")}>
                    {(["score", "timeline"] as const).map((mode) => (
                      <button
                        key={mode}
                        type="button"
                        role="tab"
                        aria-selected={sortBy === mode}
                        onClick={() => {
                          sortChosen.current = true;
                          setSortBy(mode);
                        }}
                        className={cn(
                          "h-7 rounded-md px-2.5 text-xs font-medium transition-[color,background-color] duration-150",
                          sortBy === mode ? "bg-foreground text-background shadow-xs" : "text-muted-foreground hover:text-foreground",
                        )}
                      >
                        {t(`sort.${mode}`)}
                      </button>
                    ))}
                  </div>
                )}
                <DownloadAllButton label={t("downloadAll")} hint={t("downloadAllHint")} busy={isDownloadingAll} onClick={() => void handleDownloadAll()} />
                {refreshAction}
                {!readOnly && selectedClipIds.length > 0 && (
                  <Button
                    size="sm"
                    variant="destructive"
                    className="h-8"
                    onClick={() => setShowDeleteSelectedDialog(true)}
                  >
                    <Trash2 className="size-3.5" />Delete selected ({selectedClipIds.length})
                  </Button>
                )}
              </div>
            </div>
            {lockedPreview && preview && (
              <PreviewBanner preview={preview} onUnlock={askToUnlock} unlocking={previewUnlock.unlocking} />
            )}
            <div data-tour="task-clips" className="grid grid-cols-2 gap-x-4 gap-y-7 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {sortedClips.map((clip, index) => {
                const isSelected = selectedClipIds.includes(clip.id);
                const tileNode = (
                  <div key={clip.id} className="relative">
                    {!readOnly && (
                      <div className="absolute left-2 top-2 z-20">
                        <Checkbox
                          checked={isSelected}
                          onCheckedChange={(checked) => {
                            setSelectedClipIds((prev) =>
                              checked ? [...prev, clip.id] : prev.filter((id) => id !== clip.id),
                            );
                          }}
                          aria-label={`Select clip ${clip.hook_title || clip.clip_order}`}
                          className="size-5 border-2 border-white bg-black/60 shadow-sm data-[state=checked]:bg-white data-[state=checked]:text-stone-950"
                        />
                      </div>
                    )}
                    {renderTile(clip, index)}
                  </div>
                );
                return lockedPreview && index === 0 ? (
                  <div key={clip.id} data-tour="preview-clip">{tileNode}</div>
                ) : tileNode;
              })}
              {lockedPreview && (preview?.locked ?? []).map((moment, index) => (
                <LockedMomentTile
                  key={moment.position}
                  moment={moment}
                  sourceUrl={task?.source_url}
                  backdropVideo={sortedClips[0] ? getClipUrl(sortedClips[0].video_url, sortedClips[0].filename) : null}
                  backdropPoster={sortedClips[0]?.thumbnail_url ? getClipUrl(sortedClips[0].thumbnail_url) : null}
                  index={index}
                  onUnlock={askToUnlock}
                />
              ))}
            </div>
          </>
        )}
      </div>

      {focusedClip && (
        <ClipFocus
          clip={focusedClip}
          taskId={task?.id ?? String(params.id)}
          index={focusIndex ?? 0}
          total={sortedClips.length}
          busy={pendingAction === focusedClip.id || focusedRendering}
          editable={task?.status === "completed" && !readOnly && !focusedRendering && !lockedPreview}
          onNavigate={(delta) => setFocusIndex((i) => (i === null ? i : (i + delta + sortedClips.length) % sortedClips.length))}
          onClose={() => setFocusIndex(null)}
          onDownload={() => handleDownloadClip(focusedClip)}
          onDelete={readOnly || focusedRendering ? undefined : () => { setDeletingClipId(focusedClip.id); setFocusIndex(null); }}
          hookTypeLabel={getHookTypeLabel}
          actions={publishButton(focusedClip)}
        >
          {clipFxNotes(focusedClip.fx_meta).length > 0 && (
            <ul className="space-y-1 text-xs text-muted-foreground">
              {clipFxNotes(focusedClip.fx_meta).map((note) => <li key={note}>{t(`fx.${note}`)}</li>)}
            </ul>
          )}
          <ClipPostList
            posts={socialPosts.filter((post) => post.clip_id === focusedClip.id)}
            onChanged={loadSocialPosts}
          />
        </ClipFocus>
      )}

      {/* Delete generation confirmation */}
      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteGenerationTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("deleteGenerationBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction onClick={handleDeleteTask} disabled={isDeleting} className="bg-red-600 hover:bg-red-700">
              {isDeleting ? t("deleting") : t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete Selected Clips Confirmation Dialog */}
      <AlertDialog open={showDeleteSelectedDialog} onOpenChange={setShowDeleteSelectedDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {selectedClipIds.length} selected {selectedClipIds.length === 1 ? "clip" : "clips"}?</AlertDialogTitle>
            <AlertDialogDescription>
              This will permanently remove the selected clips from this folder. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeletingSelected}>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => {
                event.preventDefault();
                void handleDeleteSelectedClips();
              }}
              disabled={isDeletingSelected}
              className="bg-red-600 hover:bg-red-700"
            >
              {isDeletingSelected ? t("deleting") : t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Delete Clip Confirmation Dialog */}
      <AlertDialog open={!!deletingClipId} onOpenChange={(open) => !open && setDeletingClipId(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("deleteClipTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("deleteClipBody")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => deletingClipId && handleDeleteClip(deletingClipId)}
              className="bg-red-600 hover:bg-red-700"
            >
              {t("delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {upgradeReason !== null && (
        <UpgradeDialog
          open
          onOpenChange={(open) => { if (!open) setUpgradeReason(null); }}
          reason={upgradeReason}
          billing={billingSummary}
          source={upgradeReason.kind === "preview" ? "preview" : "task_resume"}
          returnTo={upgradeReason.kind === "preview" ? `/tasks/${taskId}` : undefined}
        />
      )}
    </main>
  );
}

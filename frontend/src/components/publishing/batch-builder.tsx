"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertTriangle,
  CalendarClock,
  Check,
  ChevronDown,
  ChevronUp,
  Edit3,
  Film,
  Link2,
  Loader2,
  Search,
  Send,
  Split,
  Trash2,
  Upload,
  Youtube,
  FolderOpen,
} from "lucide-react";
import { toast } from "sonner";

import { ClipCover } from "@/components/app/clip-cover";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { clipFileUrl } from "@/lib/agent";
import { parseApiError } from "@/lib/api-error";
import { cn } from "@/lib/utils";
import {
  maxVideoUploadBytes,
  readVideoDuration,
  uploadVideoFile,
  validateVideoSourceUrl,
} from "@/lib/video-upload";
import {
  COMMON_TIMEZONES,
  INTERVAL_PRESETS,
  YOUTUBE_LANGUAGES,
  buildSrtFromTranscript,
  defaultStartDateTimeLocal,
  formatInTimezone,
  type ReadyClip,
  type YoutubeCategory,
  type YoutubeChannel,
  type YoutubePrivacyStatus,
  type YoutubePublicationBatch,
  type YoutubePublicationItem,
  type YoutubePublishMode,
  type YoutubeSchedulingMode,
  ytApi,
} from "@/lib/youtube-publishing";
import { PublicationStatusBadge } from "./status-pill";
import { VideoDraftCard, type VideoDraftItem } from "./video-draft-card";

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

function defaultClipDescription(clip: ReadyClip): string {
  const text = (clip.text || "").trim();
  if (!text) return "#Shorts";
  return text.includes("#Shorts") ? text.slice(0, 5000) : `${text}\n\n#Shorts`.slice(0, 5000);
}

function defaultClipTitle(clip: ReadyClip): string {
  const raw = (clip.hook_title || clip.filename || "Clip").replace(/\.mp4$/i, "").trim();
  return raw.slice(0, 100) || "Untitled Clip";
}

function defaultUploadTitle(filename: string): string {
  return filename.replace(/\.(mp4|mov|mkv|webm|m4v|avi)$/i, "").trim().slice(0, 100) || "Uploaded Video";
}

function toDatetimeLocalInput(iso: string | null, tz: string): string {
  if (!iso) return defaultStartDateTimeLocal(tz);
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return defaultStartDateTimeLocal(tz);
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz || "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(date);
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "00";
    const hh = get("hour") === "24" ? "00" : get("hour");
    return `${get("year")}-${get("month")}-${get("day")}T${hh}:${get("minute")}`;
  } catch {
    return defaultStartDateTimeLocal(tz);
  }
}

function estimateLocalSlotLabels(
  items: VideoDraftItem[],
  channels: YoutubeChannel[],
  opts: {
    startAt: string;
    intervalMinutes: number;
    schedulingMode: YoutubeSchedulingMode;
    windowStart: string;
    windowEnd: string;
    timezone: string;
  },
): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  const startDate = new Date(opts.startAt);
  if (Number.isNaN(startDate.getTime())) return result;

  const intervalMs = Math.max(1, opts.intervalMinutes) * 60_000;
  const [wsH, wsM] = opts.windowStart.split(":").map(Number);
  const [weH, weM] = opts.windowEnd.split(":").map(Number);
  const wsMins = (Number.isFinite(wsH) ? wsH : 8) * 60 + (Number.isFinite(wsM) ? wsM : 0);
  const weMins = (Number.isFinite(weH) ? weH : 22) * 60 + (Number.isFinite(weM) ? weM : 0);

  const cursorByChannel: Record<string, number> = {};
  for (const ch of channels) {
    cursorByChannel[ch.id] = startDate.getTime();
  }

  for (const item of items) {
    result[item.key] = {};
    if (item.customScheduledAt) {
      const custom = new Date(item.customScheduledAt);
      const label = Number.isNaN(custom.getTime())
        ? item.customScheduledAt
        : custom.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
      for (const cid of item.channelIds) {
        result[item.key][cid] = label;
      }
      continue;
    }

    for (const cid of item.channelIds) {
      let t = cursorByChannel[cid] ?? startDate.getTime();
      if (opts.schedulingMode === "daily_window" && weMins >= wsMins) {
        for (let guard = 0; guard < 365; guard++) {
          const d = new Date(t);
          const mins = d.getHours() * 60 + d.getMinutes();
          if (mins < wsMins) {
            d.setHours(Math.floor(wsMins / 60), wsMins % 60, 0, 0);
            t = d.getTime();
            continue;
          }
          if (mins > weMins) {
            d.setDate(d.getDate() + 1);
            d.setHours(Math.floor(wsMins / 60), wsMins % 60, 0, 0);
            t = d.getTime();
            continue;
          }
          break;
        }
      }
      const slotDate = new Date(t);
      result[item.key][cid] = slotDate.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
      cursorByChannel[cid] = t + intervalMs;
    }
  }
  return result;
}

export function BatchBuilder({
  clips,
  channels,
  categories,
  initialTaskId,
  onBatchConfirmed,
  onGoToChannels,
}: {
  clips: ReadyClip[];
  channels: YoutubeChannel[];
  categories: YoutubeCategory[];
  initialTaskId?: string | null;
  onBatchConfirmed: () => Promise<void>;
  onGoToChannels: () => void;
}) {
  const router = useRouter();
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const activeChannels = useMemo(
    () => channels.filter((c) => c.status === "active"),
    [channels],
  );

  const primaryChannel = activeChannels[0];
  const defaultTimezone = primaryChannel?.preferences.default_timezone || "Asia/Kolkata";

  // Draft list (supports both generated clips and directly uploaded video files)
  const [draftItems, setDraftItems] = useState<VideoDraftItem[]>([]);
  const [clipSearch, setClipSearch] = useState("");
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});
  const [isDragging, setIsDragging] = useState(false);
  const [uploadingFiles, setUploadingFiles] = useState<string[]>([]);

  // Link-to-clips quick panel
  const [linkUrl, setLinkUrl] = useState("");
  const [linkCategoryId, setLinkCategoryId] = useState(
    primaryChannel?.preferences.default_category_id || "",
  );
  const [linkLanguage, setLinkLanguage] = useState(
    primaryChannel?.preferences.default_language || "",
  );
  const [creatingFromLink, setCreatingFromLink] = useState(false);

  // Global quick defaults & schedule
  const [batchCategoryId, setBatchCategoryId] = useState(
    primaryChannel?.preferences.default_category_id || "",
  );
  const [batchLanguage, setBatchLanguage] = useState(
    primaryChannel?.preferences.default_language || "",
  );
  const [publishMode, setPublishMode] = useState<YoutubePublishMode>("scheduled");
  const [privacyStatus, setPrivacyStatus] = useState<YoutubePrivacyStatus>(
    primaryChannel?.preferences.default_privacy_status || "private",
  );
  const [timezone, setTimezone] = useState(defaultTimezone);
  const [schedulingMode, setSchedulingMode] = useState<YoutubeSchedulingMode>(
    primaryChannel?.preferences.default_scheduling_mode || "daily_window",
  );
  const [startAt, setStartAt] = useState(() => defaultStartDateTimeLocal(defaultTimezone));
  const [intervalMinutes, setIntervalMinutes] = useState(
    primaryChannel?.preferences.default_interval_minutes || 120,
  );
  const [windowStart, setWindowStart] = useState(
    primaryChannel?.preferences.default_window_start || "08:00",
  );
  const [windowEnd, setWindowEnd] = useState(
    primaryChannel?.preferences.default_window_end || "22:00",
  );
  const [maxUploadsPerDay, setMaxUploadsPerDay] = useState(
    primaryChannel?.preferences.default_max_uploads_per_day
      ? String(primaryChannel.preferences.default_max_uploads_per_day)
      : "",
  );
  const [notifySubscribers, setNotifySubscribers] = useState(
    primaryChannel?.preferences.notify_subscribers ?? true,
  );
  const [batchName, setBatchName] = useState("");
  const [showMoreSchedule, setShowMoreSchedule] = useState(false);

  // Submission & review state
  const [submittingAction, setSubmittingAction] = useState<"preview" | "schedule" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [draftBatch, setDraftBatch] = useState<YoutubePublicationBatch | null>(null);
  const [editingItem, setEditingItem] = useState<YoutubePublicationItem | null>(null);
  const seededTaskRef = useRef<string | null>(null);

  const defaultAssignedChannelIds = useMemo(
    () => (activeChannels.length === 1 ? [activeChannels[0].id] : []),
    [activeChannels],
  );

  const buildClipDraft = (clip: ReadyClip, fallbackChannelIds?: string[]): VideoDraftItem => {
    const presetChannels = (clip.youtube_channel_ids ?? []).filter((id) =>
      activeChannels.some((ch) => ch.id === id),
    );
    const channelIds =
      presetChannels.length > 0
        ? presetChannels
        : (fallbackChannelIds ?? defaultAssignedChannelIds);
    const catId =
      clip.youtube_category_id ||
      batchCategoryId ||
      primaryChannel?.preferences.default_category_id ||
      "";
    const lang =
      clip.youtube_language ||
      batchLanguage ||
      primaryChannel?.preferences.default_language ||
      "";
    const subOn = Boolean(primaryChannel?.preferences.default_subtitles_enabled);
    return {
      key: `clip:${clip.id}`,
      kind: "clip",
      clip,
      sourceTitle: clip.source_title ? `${clip.source_title} · ${clip.filename}` : clip.filename,
      duration: clip.duration,
      title: defaultClipTitle(clip),
      description: defaultClipDescription(clip),
      tags: "Shorts",
      categoryId: catId,
      language: lang,
      channelIds,
      includeSubtitles: subOn,
      subtitleContent: subOn && clip.text ? buildSrtFromTranscript(clip.text, clip.duration) : "",
      subtitleLanguage: lang || "en",
      subtitleName: "Subtitles",
      paidPromotion: primaryChannel?.preferences.default_paid_promotion ?? null,
      containsSyntheticMedia: primaryChannel?.preferences.default_contains_synthetic_media ?? null,
      madeForKids: primaryChannel?.preferences.default_made_for_kids ?? null,
      customScheduledAt: "",
    };
  };

  // Auto-select clips when arriving from /publishing?taskId=...
  useEffect(() => {
    if (!initialTaskId || seededTaskRef.current === initialTaskId) return;
    const taskClips = clips.filter((c) => c.task_id === initialTaskId);
    if (taskClips.length === 0) return;
    seededTaskRef.current = initialTaskId;
    setDraftItems((prev) => {
      const existingKeys = new Set(prev.map((p) => p.key));
      const additions = taskClips
        .filter((c) => !existingKeys.has(`clip:${c.id}`))
        .map((c) => buildClipDraft(c));
      return [...prev, ...additions];
    });
    const firstCat = taskClips[0]?.youtube_category_id;
    if (firstCat) setBatchCategoryId(firstCat);
    const firstLang = taskClips[0]?.youtube_language;
    if (firstLang) setBatchLanguage(firstLang);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTaskId, clips]);

  const filteredClips = useMemo(() => {
    const q = clipSearch.trim().toLowerCase();
    if (!q) return clips;
    return clips.filter(
      (c) =>
        (c.hook_title || "").toLowerCase().includes(q) ||
        c.filename.toLowerCase().includes(q) ||
        (c.source_title || "").toLowerCase().includes(q) ||
        (c.youtube_category_name || "").toLowerCase().includes(q),
    );
  }, [clips, clipSearch]);

  // Group clips into folders by task_id (like Library), newest first
  const clipFolders = useMemo(() => {
    const groups = new Map<
      string,
      {
        taskId: string;
        title: string;
        totalDuration: number;
        createdAt: string | null;
        clips: ReadyClip[];
      }
    >();
    for (const clip of filteredClips) {
      const tid = clip.task_id || clip.id;
      const existing = groups.get(tid);
      if (existing) {
        existing.clips.push(clip);
        existing.totalDuration += clip.duration || 0;
      } else {
        groups.set(tid, {
          taskId: tid,
          title: clip.source_title || "Rendered Clips",
          totalDuration: clip.duration || 0,
          createdAt: clip.created_at,
          clips: [clip],
        });
      }
    }
    return Array.from(groups.values());
  }, [filteredClips]);

  const selectedClipKeys = useMemo(
    () => new Set(draftItems.filter((i) => i.kind === "clip").map((i) => i.key)),
    [draftItems],
  );

  const toggleClip = (clip: ReadyClip) => {
    const key = `clip:${clip.id}`;
    setDraftItems((prev) =>
      prev.some((i) => i.key === key)
        ? prev.filter((i) => i.key !== key)
        : [...prev, buildClipDraft(clip)],
    );
  };

  const toggleFolder = (folderClips: ReadyClip[]) => {
    const allSelected = folderClips.every((c) => selectedClipKeys.has(`clip:${c.id}`));
    if (allSelected) {
      const removeKeys = new Set(folderClips.map((c) => `clip:${c.id}`));
      setDraftItems((prev) => prev.filter((item) => !removeKeys.has(item.key)));
      return;
    }
    setDraftItems((prev) => {
      const existing = new Set(prev.map((i) => i.key));
      const additions = folderClips
        .filter((c) => !existing.has(`clip:${c.id}`))
        .map((c) => buildClipDraft(c));
      return [...prev, ...additions];
    });
  };

  const selectAllFilteredClips = () => {
    setDraftItems((prev) => {
      const existing = new Set(prev.map((i) => i.key));
      const additions = filteredClips
        .filter((c) => !existing.has(`clip:${c.id}`))
        .map((c) => buildClipDraft(c));
      return [...prev, ...additions];
    });
  };

  const clearSelectedClips = () => {
    setDraftItems((prev) => prev.filter((i) => i.kind !== "clip"));
  };

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList).filter(
      (f) => f.type.startsWith("video/") || /\.(mp4|mov|avi|mkv|webm|m4v)$/i.test(f.name),
    );
    if (files.length === 0) {
      toast.error("Choose a video file (MP4, MOV, MKV, or WebM).");
      return;
    }
    const maxBytes = maxVideoUploadBytes();
    for (const file of files) {
      if (file.size > maxBytes) {
        toast.error(`${file.name} exceeds the upload size limit.`);
        continue;
      }
      setUploadingFiles((prev) => [...prev, file.name]);
      try {
        const [uploadUrl, duration] = await Promise.all([
          uploadVideoFile(file, maxBytes),
          readVideoDuration(file),
        ]);
        const newDraft: VideoDraftItem = {
          key: `upload:${uploadUrl}`,
          kind: "upload",
          uploadUrl,
          sourceTitle: file.name,
          duration: duration ?? 0,
          title: defaultUploadTitle(file.name),
          description: "",
          tags: "",
          categoryId: batchCategoryId || primaryChannel?.preferences.default_category_id || "",
          language: batchLanguage || primaryChannel?.preferences.default_language || "",
          channelIds: defaultAssignedChannelIds,
          includeSubtitles: false,
          subtitleContent: "",
          subtitleLanguage: batchLanguage || primaryChannel?.preferences.default_language || "en",
          subtitleName: "Subtitles",
          paidPromotion: primaryChannel?.preferences.default_paid_promotion ?? null,
          containsSyntheticMedia: primaryChannel?.preferences.default_contains_synthetic_media ?? null,
          madeForKids: primaryChannel?.preferences.default_made_for_kids ?? null,
          customScheduledAt: "",
        };
        setDraftItems((prev) => [...prev, newDraft]);
        toast.success(`Added "${file.name}" to your upload batch`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : `Failed to upload ${file.name}`);
      } finally {
        setUploadingFiles((prev) => prev.filter((n) => n !== file.name));
      }
    }
  };

  const handleCreateClipsFromLink = async () => {
    const trimmed = linkUrl.trim();
    if (!trimmed) {
      toast.error("Paste a YouTube, Twitch, or Kick video URL first.");
      return;
    }
    const check = validateVideoSourceUrl(trimmed);
    if (check.error) {
      toast.error(check.error);
      return;
    }
    const matchedCat = categories.find((c) => c.id === linkCategoryId);
    setCreatingFromLink(true);
    try {
      const res = await fetch("/api/tasks/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          source: { url: trimmed },
          processing_mode: "fast",
          output_format: "vertical",
          clip_length: "auto",
          add_subtitles: true,
          ...(linkCategoryId || linkLanguage
            ? {
                youtube_publishing: {
                  ...(linkCategoryId
                    ? {
                        category_id: linkCategoryId,
                        category_name: matchedCat?.title ?? null,
                      }
                    : {}),
                  ...(linkLanguage ? { language: linkLanguage } : {}),
                },
              }
            : {}),
        }),
      });
      if (!res.ok) {
        const info = await parseApiError(res, "Failed to start clipping");
        throw new Error(info.message);
      }
      const data = (await res.json()) as { task_id?: string };
      toast.success(
        matchedCat
          ? `Creating clips tagged for "${matchedCat.title}"`
          : "Video queued for clipping",
      );
      setLinkUrl("");
      if (data.task_id) {
        router.push(`/tasks/${data.task_id}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not process link");
    } finally {
      setCreatingFromLink(false);
    }
  };

  const updateDraftItem = (key: string, patch: Partial<VideoDraftItem>) => {
    setDraftItems((prev) => prev.map((it) => (it.key === key ? { ...it, ...patch } : it)));
  };

  const removeDraftItem = (key: string) => {
    setDraftItems((prev) => prev.filter((it) => it.key !== key));
  };

  // Quick bulk channel assignment helpers
  const channelsAssignedToAll = useMemo(() => {
    if (draftItems.length === 0) return new Set<string>();
    return new Set(
      activeChannels
        .filter((ch) => draftItems.every((it) => it.channelIds.includes(ch.id)))
        .map((ch) => ch.id),
    );
  }, [draftItems, activeChannels]);

  const toggleChannelForAll = (accountId: string) => {
    const currentlyAll = channelsAssignedToAll.has(accountId);
    setDraftItems((prev) =>
      prev.map((it) => ({
        ...it,
        channelIds: currentlyAll
          ? it.channelIds.filter((id) => id !== accountId)
          : [...new Set([...it.channelIds, accountId])],
      })),
    );
  };

  const assignAllChannelsToAll = () => {
    const allIds = activeChannels.map((c) => c.id);
    setDraftItems((prev) => prev.map((it) => ({ ...it, channelIds: allIds })));
  };

  const splitEvenlyAcrossChannels = () => {
    if (activeChannels.length === 0) return;
    setDraftItems((prev) =>
      prev.map((it, idx) => ({
        ...it,
        channelIds: [activeChannels[idx % activeChannels.length].id],
      })),
    );
    toast.success("Distributed videos evenly across your channels");
  };

  const applyCategoryToAll = (catId: string) => {
    setBatchCategoryId(catId);
    setDraftItems((prev) => prev.map((it) => ({ ...it, categoryId: catId })));
  };

  const applyLanguageToAll = (lang: string) => {
    setBatchLanguage(lang);
    setDraftItems((prev) =>
      prev.map((it) => ({
        ...it,
        language: lang,
        subtitleLanguage: lang || it.subtitleLanguage,
      })),
    );
  };

  const totalPlannedUploads = useMemo(
    () => draftItems.reduce((sum, item) => sum + item.channelIds.length, 0),
    [draftItems],
  );

  const estimatedSlots = useMemo(
    () =>
      estimateLocalSlotLabels(draftItems, activeChannels, {
        startAt,
        intervalMinutes,
        schedulingMode,
        windowStart,
        windowEnd,
        timezone,
      }),
    [draftItems, activeChannels, startAt, intervalMinutes, schedulingMode, windowStart, windowEnd, timezone],
  );

  const submitBatch = async (confirmImmediately: boolean) => {
    const assignments: Array<Record<string, unknown>> = [];
    for (const item of draftItems) {
      if (item.channelIds.length === 0) continue;
      if (!item.title.trim()) {
        toast.error(`Please enter a title for "${item.sourceTitle}".`);
        return;
      }
      const cat = categories.find((c) => c.id === item.categoryId);
      const subtitleContent = item.includeSubtitles
        ? item.subtitleContent.trim() ||
          (item.clip?.text ? buildSrtFromTranscript(item.clip.text, item.duration) : "")
        : "";
      for (const accountId of item.channelIds) {
        assignments.push({
          ...(item.kind === "clip" && item.clip
            ? { clip_id: item.clip.id }
            : { upload_url: item.uploadUrl, source_title: item.sourceTitle, duration: item.duration }),
          social_account_id: accountId,
          title: item.title.trim(),
          description: item.description,
          tags: item.tags,
          category_id: item.categoryId || null,
          category_name: cat?.title ?? null,
          language: item.language || null,
          paid_promotion: item.paidPromotion,
          contains_synthetic_media: item.containsSyntheticMedia,
          made_for_kids: item.madeForKids,
          ...(item.customScheduledAt && publishMode === "scheduled"
            ? { scheduled_at: item.customScheduledAt }
            : {}),
          ...(subtitleContent
            ? {
                subtitle_content: subtitleContent,
                subtitle_language: item.subtitleLanguage || item.language || "en",
                subtitle_name: item.subtitleName || "Subtitles",
              }
            : {}),
        });
      }
    }

    if (assignments.length === 0) {
      toast.error("Add at least one video and select at least one destination channel.");
      return;
    }

    const targetChannelIds = Array.from(
      new Set(draftItems.flatMap((it) => it.channelIds)),
    );
    const channelConfigs: Record<string, Record<string, unknown>> = {};
    for (const accountId of targetChannelIds) {
      channelConfigs[accountId] = {
        publish_mode: publishMode,
        privacy_status: privacyStatus,
        timezone,
        scheduling_mode: schedulingMode,
        start_at: startAt,
        interval_minutes: Number(intervalMinutes) || 120,
        window_start: windowStart,
        window_end: windowEnd,
        max_uploads_per_day: maxUploadsPerDay.trim() ? Number(maxUploadsPerDay) : null,
        notify_subscribers: notifySubscribers,
        ...(batchCategoryId
          ? {
              category_id: batchCategoryId,
              category_name: categories.find((c) => c.id === batchCategoryId)?.title ?? null,
            }
          : {}),
        ...(batchLanguage ? { language: batchLanguage } : {}),
      };
    }

    setSubmittingAction(confirmImmediately ? "schedule" : "preview");
    try {
      const res = await ytApi<{ batch: YoutubePublicationBatch }>("/batches", {
        method: "POST",
        body: JSON.stringify({
          name: batchName.trim() || undefined,
          timezone,
          confirm: confirmImmediately,
          assignments,
          channel_configs: channelConfigs,
        }),
      });
      if (confirmImmediately) {
        toast.success(
          publishMode === "scheduled"
            ? `Scheduled ${assignments.length} YouTube upload${assignments.length === 1 ? "" : "s"}!`
            : `Queued ${assignments.length} YouTube upload${assignments.length === 1 ? "" : "s"}!`,
        );
        setDraftItems([]);
        setBatchName("");
        setDraftBatch(null);
        await onBatchConfirmed();
      } else {
        setDraftBatch(res.batch);
        toast.success("Schedule preview ready. Review items and click Confirm Batch.");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not schedule batch");
    } finally {
      setSubmittingAction(null);
    }
  };

  const refreshDraftBatch = async (batchId: string) => {
    const res = await ytApi<{ batch: YoutubePublicationBatch }>(`/batches/${batchId}`);
    setDraftBatch(res.batch);
  };

  const handleConfirmBatch = async () => {
    if (!draftBatch) return;
    setConfirming(true);
    try {
      await ytApi(`/batches/${draftBatch.id}/confirm`, { method: "POST" });
      toast.success("Batch confirmed! Uploads have been queued for background publishing.");
      setDraftBatch(null);
      setDraftItems([]);
      setBatchName("");
      await onBatchConfirmed();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not confirm batch");
    } finally {
      setConfirming(false);
    }
  };

  const handleCancelDraft = async () => {
    if (!draftBatch) return;
    try {
      await ytApi(`/batches/${draftBatch.id}/cancel`, { method: "POST" });
      setDraftBatch(null);
      toast.success("Draft batch cancelled");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to cancel draft");
    }
  };

  const handleRemoveDraftItem = async (itemId: string) => {
    if (!draftBatch) return;
    try {
      await ytApi(`/items/${itemId}`, { method: "DELETE" });
      await refreshDraftBatch(draftBatch.id);
      toast.success("Removed item from batch");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not remove item");
    }
  };

  // Tabular review view (when user clicks Preview Schedule)
  if (draftBatch) {
    const items = draftBatch.items ?? [];
    return (
      <div className="space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border bg-card p-5">
          <div>
            <h2 className="text-lg font-semibold">
              Review & Confirm Batch{draftBatch.name ? `: ${draftBatch.name}` : ""}
            </h2>
            <p className="text-sm text-muted-foreground">
              {items.length} upload{items.length === 1 ? "" : "s"} prepared. Nothing is uploaded until you click Confirm Batch.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" onClick={() => void handleCancelDraft()} disabled={confirming}>
              Back to Editor
            </Button>
            <Button
              type="button"
              onClick={() => void handleConfirmBatch()}
              disabled={confirming || items.length === 0}
            >
              {confirming ? <Loader2 className="size-4 animate-spin" /> : <Send className="size-4" />}
              Confirm Batch ({items.length})
            </Button>
          </div>
        </div>

        {draftBatch.quota_estimate?.warning && (
          <Alert variant="destructive">
            <AlertTriangle className="size-4" />
            <AlertDescription>{draftBatch.quota_estimate.warning}</AlertDescription>
          </Alert>
        )}

        {draftBatch.warnings && draftBatch.warnings.length > 0 && (
          <Alert>
            <AlertTriangle className="size-4" />
            <AlertDescription>
              <ul className="list-disc space-y-1 pl-4 text-xs">
                {draftBatch.warnings.map((warning) => (
                  <li key={warning}>{warning}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        <div
          tabIndex={0}
          role="region"
          aria-label="Scheduled batch preview"
          className="overflow-x-auto rounded-xl border bg-card"
        >
          <table className="w-full min-w-[780px] border-collapse text-left text-sm">
            <caption className="sr-only">
              Preview of scheduled YouTube uploads per video and destination channel
            </caption>
            <thead className="border-b bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
              <tr>
                <th scope="col" className="px-4 py-3 font-medium">Video / Title</th>
                <th scope="col" className="px-4 py-3 font-medium">Channel</th>
                <th scope="col" className="px-4 py-3 font-medium">Category & Lang</th>
                <th scope="col" className="px-4 py-3 font-medium">Scheduled Time</th>
                <th scope="col" className="px-4 py-3 font-medium">Status</th>
                <th scope="col" className="px-4 py-3 text-right font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {items.map((item) => (
                <tr key={item.id} className="hover:bg-muted/20">
                  <td className="px-4 py-3">
                    <p className="max-w-[260px] truncate font-medium">{item.title}</p>
                    <p className="text-xs text-muted-foreground">
                      {item.clip.filename || item.source_title || item.clip_id}
                      {item.has_subtitles ? " · CC attached" : ""}
                    </p>
                  </td>
                  <td className="px-4 py-3">
                    <p className="font-medium">{item.channel.title || item.expected_channel_id}</p>
                  </td>
                  <td className="px-4 py-3 text-muted-foreground">
                    <p>{item.category_name || (item.category_id ? `Category ${item.category_id}` : "Default")}</p>
                    {item.language && <p className="text-xs uppercase">{item.language}</p>}
                  </td>
                  <td className="px-4 py-3 tabular-nums">
                    {item.publish_mode === "scheduled"
                      ? formatInTimezone(item.scheduled_at, item.display_timezone)
                      : "Immediate upload"}
                  </td>
                  <td className="px-4 py-3">
                    <PublicationStatusBadge status={item.status} />
                  </td>
                  <td className="px-4 py-3 text-right">
                    <div className="inline-flex items-center gap-1">
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        aria-label={`Edit ${item.title}`}
                        onClick={() => setEditingItem(item)}
                      >
                        <Edit3 className="size-4" />
                      </Button>
                      <Button
                        type="button"
                        size="icon"
                        variant="ghost"
                        className="text-destructive hover:text-destructive"
                        aria-label={`Remove ${item.title}`}
                        onClick={() => void handleRemoveDraftItem(item.id)}
                      >
                        <Trash2 className="size-4" />
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <DraftItemEditorDialog
          item={editingItem}
          categories={categories}
          onClose={() => setEditingItem(null)}
          onSaved={async () => {
            setEditingItem(null);
            await refreshDraftBatch(draftBatch.id);
          }}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {activeChannels.length === 0 && (
        <Alert>
          <Youtube className="size-4 text-red-500" />
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>Connect a YouTube channel to schedule or publish videos directly.</span>
            <Button type="button" size="sm" onClick={onGoToChannels}>
              Connect YouTube Channel
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {/* 1. Add Videos: Upload Files, Paste Link, or Pick Clip Folders */}
      <section className="space-y-5 rounded-2xl border border-border/70 bg-card/90 p-5 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display text-lg font-bold tracking-tight">1. Add Videos or Clips</h2>
            <p className="text-sm text-muted-foreground">
              Pick unscheduled clip folders from your Library, upload videos directly, or paste a link to generate Shorts.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={uploadInputRef}
              type="file"
              accept="video/*"
              multiple
              className="hidden"
              onChange={(e) => {
                if (e.target.files?.length) void handleUploadFiles(e.target.files);
                e.target.value = "";
              }}
            />
            <Button
              type="button"
              variant="outline"
              onClick={() => uploadInputRef.current?.click()}
              disabled={uploadingFiles.length > 0}
              className="rounded-xl"
            >
              {uploadingFiles.length > 0 ? (
                <Loader2 className="size-4 animate-spin" />
              ) : (
                <Upload className="size-4" />
              )}
              Upload Video(s)
            </Button>
          </div>
        </div>

        {/* Drag & drop upload + Paste Link bar */}
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            if (e.dataTransfer.files?.length) void handleUploadFiles(e.dataTransfer.files);
          }}
          className={cn(
            "rounded-xl border border-dashed p-3.5 transition-colors",
            isDragging ? "border-brand bg-brand/8" : "border-border/70 bg-muted/20",
          )}
        >
          <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center">
            <div className="relative flex-1">
              <Link2 className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" aria-hidden />
              <Input
                type="url"
                aria-label="Paste YouTube or video link to clip"
                value={linkUrl}
                onChange={(e) => setLinkUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleCreateClipsFromLink();
                  }
                }}
                placeholder="Paste YouTube, Twitch, or Kick link to generate Shorts…"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                className="pl-9 bg-background"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Category for pasted link"
                value={linkCategoryId}
                onChange={(e) => setLinkCategoryId(e.target.value)}
                className="h-10 rounded-lg border border-input bg-background px-3 text-sm"
              >
                <option value="">Category (e.g. Gaming)</option>
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.title}
                  </option>
                ))}
              </select>
              <select
                aria-label="Language for pasted link"
                value={linkLanguage}
                onChange={(e) => setLinkLanguage(e.target.value)}
                className="h-10 rounded-lg border border-input bg-background px-3 text-sm"
              >
                <option value="">Language (Auto)</option>
                {YOUTUBE_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label}
                  </option>
                ))}
              </select>
              <Button
                type="button"
                onClick={() => void handleCreateClipsFromLink()}
                disabled={creatingFromLink || !linkUrl.trim()}
                className="bg-brand text-brand-foreground hover:bg-brand/90"
              >
                {creatingFromLink ? <Loader2 className="size-4 animate-spin" /> : null}
                Create Clips
              </Button>
            </div>
          </div>
          {uploadingFiles.length > 0 && (
            <p className="mt-2 flex items-center gap-2 text-xs text-muted-foreground" role="status">
              <Loader2 className="size-3.5 animate-spin" />
              Uploading {uploadingFiles.join(", ")}…
            </p>
          )}
        </div>

        {/* Ready Clip Folders Picker */}
        <div className="space-y-3 pt-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FolderOpen className="size-4 text-brand" aria-hidden />
              <span className="text-sm font-semibold">
                Ready Clip Folders ({clipFolders.length})
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div role="search" className="relative">
                <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" aria-hidden />
                <Input
                  type="search"
                  aria-label="Filter clip folders"
                  value={clipSearch}
                  onChange={(e) => setClipSearch(e.target.value)}
                  placeholder="Filter folders or clips…"
                  className="h-9 w-48 bg-background pl-8 sm:w-56"
                />
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={selectAllFilteredClips}
                disabled={filteredClips.length === 0}
              >
                Select All ({filteredClips.length})
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={clearSelectedClips}
                disabled={selectedClipKeys.size === 0}
                className="border-red-500/30 bg-red-500/10 text-red-600 hover:bg-red-500/20 hover:text-red-700 disabled:opacity-45 dark:text-red-400 dark:hover:text-red-300"
              >
                Clear
              </Button>
            </div>
          </div>

          {clipFolders.length === 0 ? (
            <div className="rounded-xl border border-dashed bg-muted/20 p-8 text-center text-sm text-muted-foreground">
              {clips.length === 0
                ? "All generated clips are already scheduled or published. Upload videos above or create new clips."
                : "No clip folders match your filter."}
            </div>
          ) : (
            <div className="grid max-h-[26rem] gap-3 overflow-y-auto pr-1 sm:grid-cols-2 lg:grid-cols-3">
              {clipFolders.map((folder) => {
                const selectedInFolder = folder.clips.filter((c) => selectedClipKeys.has(`clip:${c.id}`)).length;
                const allFolderSelected = selectedInFolder === folder.clips.length && folder.clips.length > 0;
                const isExpanded = Boolean(expandedFolders[folder.taskId]);
                const leadClip = folder.clips[0];
                return (
                  <div
                    key={folder.taskId}
                    className={cn(
                      "flex flex-col rounded-xl border bg-background p-3 transition-colors",
                      allFolderSelected
                        ? "border-brand bg-brand/6 ring-1 ring-brand/30"
                        : selectedInFolder > 0
                          ? "border-brand/50"
                          : "border-border/70 hover:border-brand/35",
                    )}
                  >
                    <div className="flex items-start gap-3">
                      <div className="h-14 w-10 shrink-0 overflow-hidden rounded-lg bg-muted">
                        {leadClip?.task_id ? (
                          <ClipCover src={clipFileUrl(leadClip.task_id, leadClip.id)} className="h-full w-full" />
                        ) : (
                          <div className="flex h-full w-full items-center justify-center">
                            <Film className="size-4 text-muted-foreground" />
                          </div>
                        )}
                      </div>
                      <div className="min-w-0 flex-1 space-y-1">
                        <p className="line-clamp-2 text-sm font-semibold leading-snug">{folder.title}</p>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {folder.clips.length} clip{folder.clips.length === 1 ? "" : "s"} · {formatDuration(folder.totalDuration)}
                        </p>
                      </div>
                    </div>

                    <div className="mt-3 flex items-center justify-between gap-2 border-t border-border/50 pt-2.5">
                      <Button
                        type="button"
                        size="sm"
                        variant={allFolderSelected ? "default" : "outline"}
                        className={cn(
                          "h-8 flex-1 text-xs",
                          allFolderSelected && "bg-brand text-brand-foreground hover:bg-brand/90",
                        )}
                        onClick={() => toggleFolder(folder.clips)}
                      >
                        {allFolderSelected ? (
                          <>
                            <Check className="size-3.5" />
                            Added ({folder.clips.length})
                          </>
                        ) : selectedInFolder > 0 ? (
                          `Add Remaining (${folder.clips.length - selectedInFolder})`
                        ) : (
                          `Add Folder (${folder.clips.length})`
                        )}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-expanded={isExpanded}
                        onClick={() =>
                          setExpandedFolders((prev) => ({
                            ...prev,
                            [folder.taskId]: !prev[folder.taskId],
                          }))
                        }
                        className="h-8 px-2.5 text-xs text-muted-foreground"
                      >
                        {isExpanded ? "Hide" : "Clips"}
                        {isExpanded ? <ChevronUp className="ml-1 size-3.5" /> : <ChevronDown className="ml-1 size-3.5" />}
                      </Button>
                    </div>

                    {isExpanded && (
                      <div className="mt-2.5 space-y-1.5 border-t border-border/50 pt-2.5 max-h-44 overflow-y-auto pr-0.5">
                        {folder.clips.map((clip) => {
                          const selected = selectedClipKeys.has(`clip:${clip.id}`);
                          const title = clip.hook_title || clip.filename;
                          return (
                            <label
                              key={clip.id}
                              className={cn(
                                "flex cursor-pointer items-center gap-2 rounded-lg border px-2.5 py-1.5 text-xs transition-colors",
                                selected ? "border-brand bg-brand/8 font-medium" : "border-border/60 hover:bg-muted/40",
                              )}
                            >
                              <Checkbox
                                checked={selected}
                                onCheckedChange={() => toggleClip(clip)}
                              />
                              <span className="min-w-0 flex-1 truncate">{title}</span>
                              <span className="shrink-0 tabular-nums text-[11px] text-muted-foreground">
                                {formatDuration(clip.duration)}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* 2. Quick Batch Setup & Schedule */}
      {draftItems.length > 0 && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void submitBatch(true);
          }}
          className="space-y-6"
        >
          <section className="space-y-5 rounded-2xl border border-border/70 bg-card/90 p-5 shadow-2xs">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold">2. Channel Assignment & Schedule</h2>
                <p className="text-sm text-muted-foreground">
                  Quickly assign all videos, split them across channels, or customize each video card below.
                </p>
              </div>
              {activeChannels.length > 1 && (
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={assignAllChannelsToAll}>
                    Select All Channels ({activeChannels.length})
                  </Button>
                  <Button type="button" size="sm" variant="outline" onClick={splitEvenlyAcrossChannels}>
                    <Split className="size-3.5" />
                    Split Evenly
                  </Button>
                </div>
              )}
            </div>

            {activeChannels.length > 0 && (
              <div className="space-y-2">
                <span className="text-xs font-medium text-muted-foreground">
                  Quick Assign All {draftItems.length} Video{draftItems.length === 1 ? "" : "s"} To:
                </span>
                <div className="flex flex-wrap gap-2">
                  {activeChannels.map((ch) => {
                    const allHave = channelsAssignedToAll.has(ch.id);
                    return (
                      <button
                        key={ch.id}
                        type="button"
                        aria-pressed={allHave}
                        onClick={() => toggleChannelForAll(ch.id)}
                        className={cn(
                          "inline-flex min-h-9 items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
                          allHave
                            ? "border-brand bg-brand text-brand-foreground shadow-xs"
                            : "bg-background hover:border-brand/40 hover:bg-brand/5",
                        )}
                      >
                        {allHave && <Check className="size-3.5" aria-hidden />}
                        {ch.channel_title || ch.channel_id}
                        {ch.preferences.default_category_name && (
                          <span className="opacity-70">({ch.preferences.default_category_name})</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Simple Schedule & Batch Defaults */}
            <div className="grid gap-4 border-t pt-4 sm:grid-cols-2 lg:grid-cols-4">
              <div className="space-y-1.5">
                <Label htmlFor="batch-cat">Default Category (Apply to All)</Label>
                <select
                  id="batch-cat"
                  value={batchCategoryId}
                  onChange={(e) => applyCategoryToAll(e.target.value)}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="">Keep per-video / channel default</option>
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.title}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <Label htmlFor="batch-lang">Default Video Language</Label>
                <select
                  id="batch-lang"
                  value={batchLanguage}
                  onChange={(e) => applyLanguageToAll(e.target.value)}
                  className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="">Keep per-video / channel default</option>
                  {YOUTUBE_LANGUAGES.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.label} ({lang.code})
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <span className="block text-sm font-medium">When to Publish</span>
                <div role="radiogroup" aria-label="When to publish" className="grid grid-cols-2 gap-1.5 rounded-lg border bg-muted/40 p-1">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={publishMode === "scheduled"}
                    onClick={() => setPublishMode("scheduled")}
                    className={cn(
                      "h-8 rounded-md text-xs font-medium transition-colors",
                      publishMode === "scheduled" ? "bg-background shadow-xs" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Schedule
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={publishMode === "immediate"}
                    onClick={() => setPublishMode("immediate")}
                    className={cn(
                      "h-8 rounded-md text-xs font-medium transition-colors",
                      publishMode === "immediate" ? "bg-background shadow-xs" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    Publish Now
                  </button>
                </div>
              </div>

              {publishMode === "scheduled" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="batch-start">First Upload At ({timezone})</Label>
                  <Input
                    id="batch-start"
                    type="datetime-local"
                    value={startAt}
                    onChange={(e) => setStartAt(e.target.value)}
                    required
                  />
                </div>
              ) : (
                <div className="space-y-1.5">
                  <Label htmlFor="batch-privacy">Visibility</Label>
                  <select
                    id="batch-privacy"
                    value={privacyStatus}
                    onChange={(e) => setPrivacyStatus(e.target.value as YoutubePrivacyStatus)}
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                  >
                    <option value="private">Private</option>
                    <option value="unlisted">Unlisted</option>
                    <option value="public">Public</option>
                  </select>
                </div>
              )}
            </div>

            {publishMode === "scheduled" && (
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground">Gap between uploads:</span>
                  {INTERVAL_PRESETS.map((preset) => (
                    <button
                      key={preset.minutes}
                      type="button"
                      onClick={() => setIntervalMinutes(preset.minutes)}
                      className={cn(
                        "h-8 rounded-full border px-3 text-xs font-medium transition-colors",
                        intervalMinutes === preset.minutes
                          ? "border-brand bg-brand text-brand-foreground shadow-xs"
                          : "hover:border-brand/40 hover:bg-brand/5",
                      )}
                    >
                      {preset.label}
                    </button>
                  ))}
                  <div className="flex items-center gap-1">
                    <Input
                      type="number"
                      aria-label="Custom interval in minutes"
                      min={1}
                      max={10080}
                      value={intervalMinutes}
                      onChange={(e) => setIntervalMinutes(Number(e.target.value) || 60)}
                      className="h-8 w-20 text-xs"
                    />
                    <span className="text-xs text-muted-foreground">min</span>
                  </div>
                </div>

                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-expanded={showMoreSchedule}
                  onClick={() => setShowMoreSchedule((v) => !v)}
                  className="text-xs text-muted-foreground"
                >
                  {showMoreSchedule ? "Hide extra options" : "More schedule options"}
                  {showMoreSchedule ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
                </Button>
              </div>
            )}

            {showMoreSchedule && (
              <div className="grid gap-4 rounded-lg border bg-muted/20 p-4 sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1.5">
                  <Label htmlFor="batch-tz">Timezone</Label>
                  <select
                    id="batch-tz"
                    value={timezone}
                    onChange={(e) => setTimezone(e.target.value)}
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                  >
                    {COMMON_TIMEZONES.map((z) => (
                      <option key={z} value={z}>
                        {z}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="batch-sched-mode">Schedule Window</Label>
                  <select
                    id="batch-sched-mode"
                    value={schedulingMode}
                    onChange={(e) => setSchedulingMode(e.target.value as YoutubeSchedulingMode)}
                    className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                  >
                    <option value="daily_window">Daily window ({windowStart}–{windowEnd})</option>
                    <option value="continuous">Continuous 24h</option>
                  </select>
                </div>

                {schedulingMode === "daily_window" && (
                  <>
                    <div className="space-y-1.5">
                      <Label htmlFor="batch-ws">Window Start</Label>
                      <Input
                        id="batch-ws"
                        type="time"
                        value={windowStart}
                        onChange={(e) => setWindowStart(e.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="batch-we">Window End</Label>
                      <Input
                        id="batch-we"
                        type="time"
                        value={windowEnd}
                        onChange={(e) => setWindowEnd(e.target.value)}
                      />
                    </div>
                  </>
                )}

                <div className="space-y-1.5">
                  <Label htmlFor="batch-max">Max Uploads / Day</Label>
                  <Input
                    id="batch-max"
                    type="number"
                    min={1}
                    max={100}
                    value={maxUploadsPerDay}
                    onChange={(e) => setMaxUploadsPerDay(e.target.value)}
                    placeholder="No cap"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="batch-name">Batch Name (optional)</Label>
                  <Input
                    id="batch-name"
                    value={batchName}
                    onChange={(e) => setBatchName(e.target.value)}
                    placeholder="e.g. Gaming Shorts Drop"
                  />
                </div>

                <div className="flex items-center gap-3 pt-6">
                  <Switch
                    id="batch-notify"
                    checked={notifySubscribers}
                    onCheckedChange={setNotifySubscribers}
                  />
                  <Label htmlFor="batch-notify">Notify subscribers</Label>
                </div>
              </div>
            )}
          </section>

          {/* 3. Editable Video Cards */}
          <section className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-lg font-semibold">
                3. Review & Edit Videos ({draftItems.length})
              </h2>
              <span className="text-xs text-muted-foreground">
                Edit titles, descriptions, languages, categories, subtitles, and channels per video.
              </span>
            </div>
            <div className="space-y-4">
              {draftItems.map((item, idx) => (
                <VideoDraftCard
                  key={item.key}
                  item={item}
                  index={idx}
                  channels={activeChannels}
                  categories={categories}
                  publishMode={publishMode}
                  estimatedSlotByChannel={estimatedSlots[item.key] ?? {}}
                  onChange={(patch) => updateDraftItem(item.key, patch)}
                  onRemove={() => removeDraftItem(item.key)}
                />
              ))}
            </div>
          </section>

          {/* Sticky Bottom Action Bar */}
          <div className="sticky bottom-4 z-10 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border/80 bg-background/95 p-4 shadow-lg backdrop-blur">
            <p className="text-sm text-muted-foreground" aria-live="polite">
              {totalPlannedUploads === 0
                ? "Select at least one destination channel on your videos."
                : `${draftItems.length} video${draftItems.length === 1 ? "" : "s"} · ${totalPlannedUploads} YouTube upload${totalPlannedUploads === 1 ? "" : "s"} ready`}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                disabled={submittingAction !== null || totalPlannedUploads === 0}
                onClick={() => void submitBatch(false)}
              >
                {submittingAction === "preview" ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <CalendarClock className="size-4" />
                )}
                Preview Schedule ({totalPlannedUploads})
              </Button>
              <Button
                type="submit"
                className="bg-brand text-brand-foreground hover:bg-brand/90"
                disabled={submittingAction !== null || totalPlannedUploads === 0}
              >
                {submittingAction === "schedule" ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Send className="size-4" />
                )}
                {publishMode === "scheduled"
                  ? `Schedule ${totalPlannedUploads} Upload${totalPlannedUploads === 1 ? "" : "s"}`
                  : `Publish ${totalPlannedUploads} Upload${totalPlannedUploads === 1 ? "" : "s"} Now`}
              </Button>
            </div>
          </div>
        </form>
      )}
    </div>
  );
}

function DraftItemEditorDialog({
  item,
  categories,
  onClose,
  onSaved,
}: {
  item: YoutubePublicationItem | null;
  categories: YoutubeCategory[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [categoryId, setCategoryId] = useState("");
  const [language, setLanguage] = useState("");
  const [scheduledAt, setScheduledAt] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!item) return;
    setTitle(item.title);
    setDescription(item.description);
    setTags(item.tags.join(", "));
    setCategoryId(item.category_id ?? "");
    setLanguage(item.language ?? "");
    setScheduledAt(toDatetimeLocalInput(item.scheduled_at, item.display_timezone));
  }, [item]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!item) return;
    setSaving(true);
    try {
      const cat = categories.find((c) => c.id === categoryId);
      await ytApi(`/items/${item.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          title,
          description,
          tags: tags
            .split(",")
            .map((t) => t.trim())
            .filter(Boolean),
          category_id: categoryId || null,
          category_name: cat?.title ?? (categoryId ? item.category_name : null),
          language: language || null,
          ...(item.publish_mode === "scheduled" ? { scheduled_at: scheduledAt } : {}),
        }),
      });
      toast.success("Updated publication item");
      await onSaved();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to update item");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={Boolean(item)} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Edit Scheduled Video Details</DialogTitle>
          <DialogDescription>
            Changes apply only to this channel destination ({item?.channel.title}).
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSave} className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="edit-item-title">Title (max 100 chars)</Label>
            <Input
              id="edit-item-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={100}
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-item-desc">Description</Label>
            <Textarea
              id="edit-item-desc"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={4}
              maxLength={5000}
            />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="edit-item-cat">Category</Label>
              <select
                id="edit-item-cat"
                value={categoryId}
                onChange={(e) => setCategoryId(e.target.value)}
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="">Default / None</option>
                {categories.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.title}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="edit-item-lang">Video Language</Label>
              <select
                id="edit-item-lang"
                value={language}
                onChange={(e) => setLanguage(e.target.value)}
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
              >
                <option value="">Auto / Default</option>
                {YOUTUBE_LANGUAGES.map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label} ({l.code})
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="edit-item-tags">Tags (comma-separated)</Label>
            <Input
              id="edit-item-tags"
              value={tags}
              onChange={(e) => setTags(e.target.value)}
            />
          </div>
          {item?.publish_mode === "scheduled" && (
            <div className="space-y-1.5">
              <Label htmlFor="edit-item-time">
                Scheduled Slot ({item.display_timezone})
              </Label>
              <Input
                id="edit-item-time"
                type="datetime-local"
                value={scheduledAt}
                onChange={(e) => setScheduledAt(e.target.value)}
                required
              />
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              Save Changes
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

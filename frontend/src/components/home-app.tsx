"use client";

import { PebbleIcon } from "@/components/agent/agent-mark";
import { useState, useRef, useEffect, useCallback, useMemo, useId } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import {
  AlertCircle, ArrowRight, ArrowUp, Captions, CaptionsOff, Check, ChevronDown, Clapperboard, Crop, FileVideo, Flame, Info, SlidersHorizontal,
  ListOrdered, Loader2, MessageSquareText, Timer, Paperclip, Send, Sparkles, Target, Upload, Link2, Wand2, X, Youtube, Zap,
} from "lucide-react";
import { CaptionSizeControl } from "@/components/caption-size-control";
import { Disclosure } from "@/components/disclosure";
import { CaptionStyleCanvas, CaptionStyleTiles, getCaptionBgUrl, type CaptionStyleOption } from "@/components/caption-style-tiles";
import { EditIntensity, useEditStylesInfo } from "@/components/edit-intensity";
import { OUTPUT_FORMATS, parseCreateSettings, type CreateSettings, type LengthWorkflow, type OutputFormat } from "@/lib/create-settings";
import { VideoSourceIcon } from "@/components/video-source-icon";
import { availableWorkflows, useWorkflowsInfo, WorkflowPicker } from "@/components/workflow-picker";
import { changedSettings, invalidSetting, WorkflowAdvancedSettings, type AdvancedValues } from "@/components/workflow-advanced";
import { FONT_SEARCH_THRESHOLD, formatUploadLimit, getYouTubeThumbnailUrl, maxVideoUploadBytes, readVideoDuration, uploadVideoFile, validateVideoSourceUrl } from "@/lib/video-upload";
import { AppShell } from "@/components/app/app-shell";
import { GenerationCard } from "@/components/app/generation-card";
import { DataFetchingLoader } from "@/components/app/page-state";
import { VideoDownloadStatus } from "@/components/app/video-download-status";
import { SourceRangePicker } from "@/components/source-range-picker";
import { LiveStreamPanel, useLiveSubmitLabel, type LiveUpgrade } from "@/components/live-stream-panel";
import { defaultLiveChoice, LIVE_REQUIRES_CREATOR, liveOfferFromError, liveSourceFields, type LiveChoice, type LiveOffer } from "@/lib/live-clipping";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Alert, AlertDescription } from "@/components/ui/alert";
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
import { PaymentFailedBanner } from "@/components/payment-failed-banner";
import { SubscriptionCancelBanner } from "@/components/subscription-cancel-banner";
import type { LockedAgent } from "@/components/home-router";
import { emitPebble } from "@/lib/pebble-events";
import { UpgradeDialog, UpgradeNudge, getUpgradeState, memberLimitReason, upgradeReasonForError, useBillingPlanText, type UpgradeReason } from "@/components/billing/upgrade-prompt";
import { getPublicBillingPlans, type PublicBillingPlan } from "@/lib/billing-plans";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { Kbd } from "@/components/ui/kbd";
import { useSession } from "@/lib/auth-client";
import { billingSummaryKey, useBillingSummary, type BillingSummary } from "@/hooks/use-billing-summary";
import { useTeamRole, type TeamRole } from "@/hooks/use-workspace";
import { workspaceAllowance } from "@/lib/workspace-usage";
import { billingPlanMessageKey } from "@/lib/billing-plans";
import { hasPaidAccess } from "@/lib/subscription-status";
import { trackEvent } from "@/lib/analytics";
import { startUpgrade } from "@/lib/start-upgrade";
import { track, trackTillyGoal } from "@/lib/datafast";
import { taskPathFromCreate } from "@/lib/task-create";
import { formatSupportMessage, parseApiError, type ApiErrorInfo } from "@/lib/api-error";
import { buildFontOptionsPayload, FONT_TEMPLATE_DEFAULT_VALUE, savedCaptionDefaults, STOCK_FONT_DEFAULTS } from "@/lib/font-options";
import type { GenerationSummary } from "@/lib/generations";
import { createOptionKeys, fetchBrollConfigured, fetchFonts } from "@/lib/queries/create-options";
import { useGenerations } from "@/lib/queries/generations";
import { useFeatureFlag } from "@/lib/queries/feature-flags";
import { CLIP_LENGTHS, isClipLength, type ClipLength } from "@/lib/clip-duration";
import {
  INSTRUCTIONS_MAX_CHARS, isWorkflow, MIN_SOURCE_SECONDS, normalizeTopic, PART_COUNT_OPTIONS, TOPIC_MAX_CHARS, topicIssue,
  WORKFLOW_STORAGE_KEY, type Workflow, type WorkflowOptions, type WorkflowRequestErrorCode,
} from "@/lib/workflows";
import { detectWorkflowIntent, looksLikeInstruction, splitSourceAndInstructions, type WorkflowIntent } from "@/lib/workflow-intent";
import { cn } from "@/lib/utils";
import { DEFAULT_MIN_RANGE_SECONDS, defaultSourceRange, sourceRangeFields, sourceRangeProblem, tooLongRangeOffer, type SourceRange } from "@/lib/source-range";
import {
  checkableLink,
  fetchSourceCheck,
  fetchSourcePreflight,
  isLiveOnlyLink,
  lengthProblemForError,
  liveChannelVideosUrl,
  rangeOfferForCheck,
  SOURCE_CHECK_DELAY_MS,
  type LengthProblem,
  type PartsOffer,
  type SourcePreflight,
} from "@/lib/source-check";
import { checkoutOutcome, clearPendingGeneration, coversWholeVideo, planCoversPending, readPendingGeneration, RESUME_RETURN_PATH, savePendingGeneration, type CheckoutOutcome, type PendingGeneration } from "@/lib/pending-generation";
import { useAwaitPlanChange } from "@/lib/queries/settings-preferences";
import { formatMoney, useProratedUpgradePrice } from "@/lib/queries/upgrade-preview";
import { FontSelectOption, type FontOption } from "@/components/font-select-option";
import { DEFAULT_EDIT_STYLE, isFxTemplate, type EditStyle } from "@/lib/fx/core/types";
import { editStylePreference, fxCreateFields, offeredFxTemplates, sendableCaptionTemplate } from "@/lib/fx/edit-style-request";
import { STANDARD_YOUTUBE_CATEGORIES, YOUTUBE_LANGUAGES, type YoutubeCategory } from "@/lib/youtube-publishing";

const NO_FONTS: FontOption[] = [];
const NO_TEMPLATES: CaptionTemplate[] = [];

/** Recent generations on the home screen. */
const RECENT_COUNT = 8;

async function fetchCaptionTemplates(includeFx: boolean): Promise<CaptionTemplate[]> {
  const response = await fetch(includeFx ? "/api/caption-templates?include=fx" : "/api/caption-templates");
  if (!response.ok) throw new Error(`Failed to load caption templates (${response.status})`);
  const data = (await response.json()) as { templates?: CaptionTemplate[] } | null;
  return data?.templates || [];
}

interface CaptionTemplate {
  id: string;
  name: string;
  description: string;
  animation: string;
  font_family?: string;
  font_size?: number;
  font_color?: string;
  highlight_color?: string;
  /** Animated (dynamic edits) templates, listed only with `?include=fx`. */
  fx?: boolean;
}


const FRAMING_IDS = OUTPUT_FORMATS;
const MIN_CLIP_COUNT = 1;
const MAX_CLIP_COUNT = 15;
const DEFAULT_CLIP_COUNT = 5;

const DEFAULT_CLEANUP_SETTINGS = {
  cutLongPauses: true,
  pauseThresholdMs: 1200,
  removeFillerWords: true,
  filteredWords: [] as string[],
} as const;

function isValidClipCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_CLIP_COUNT && value <= MAX_CLIP_COUNT;
}

function splitOptionLabel(text: string, fallbackDetail?: string): { title: string; detail: string | null } {
  const match = text.match(/^(.+?)\s*[（(](.+?)[）)]$/);
  if (match) return { title: match[1].trim(), detail: match[2].trim() };
  return { title: text, detail: fallbackDetail ?? null };
}

const COLOR_SWATCHES = ["#FFFFFF", "#000000", "#FFD700", "#FF6B6B", "#4ECDC4", "#45B7D1"];

type PartCount = "auto" | number;
const SETTINGS_SAVE_DELAY_MS = 500;

// Here the length chip sets each part's or the whole video's length, not the saved clip length.
const WORKFLOW_LENGTHS: ReadonlySet<Workflow> = new Set<Workflow>(["series", "recap", "trailer"]);
const INSTRUCTIONS_COUNTER_FROM = 400;
// Every create rejection the form can explain in the user's language.
const WORKFLOW_ERROR_CODES: Record<WorkflowRequestErrorCode, true> = {
  INVALID_WORKFLOW: true, INVALID_WORKFLOW_OPTIONS: true, TOPIC_REQUIRED: true, TOPIC_TOO_LONG: true,
  INVALID_PART_COUNT: true, INSTRUCTIONS_TOO_LONG: true, INVALID_WORKFLOW_SETTING: true, WORKFLOW_NOT_AVAILABLE: true, SOURCE_TOO_SHORT_FOR_SERIES: true,
  TOO_MANY_PARTS: true, SOURCE_TOO_SHORT_FOR_RECAP: true, SOURCE_TOO_SHORT_FOR_TRAILER: true, SOURCE_TOO_SHORT_FOR_TOPIC: true,
};

const SOURCE_TOO_SHORT_CODES = {
  series: "SOURCE_TOO_SHORT_FOR_SERIES",
  topic: "SOURCE_TOO_SHORT_FOR_TOPIC",
  recap: "SOURCE_TOO_SHORT_FOR_RECAP",
  trailer: "SOURCE_TOO_SHORT_FOR_TRAILER",
} as const satisfies Record<Exclude<Workflow, "highlights">, WorkflowRequestErrorCode>;

/** A request typed into the link box, and how to put things back. */
type UrlRescue =
  // `url` null: the link box already holds what the user put there, so Undo leaves it.
  | { kind: "moved"; text: string; undo: { url: string | null; instructions: string; open: boolean } }
  | { kind: "notALink"; text: string };

function storedWorkflow(): Workflow {
  try {
    const stored = window.localStorage.getItem(WORKFLOW_STORAGE_KEY);
    return isWorkflow(stored) ? stored : "highlights";
  } catch {
    return "highlights";
  }
}

function formatDuration(seconds: number) {
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function appendInstruction(current: string, addition: string) {
  const base = current.trim();
  if (!base) return addition;
  return base.includes(addition) ? current : `${base}\n${addition}`;
}

/** "h", "https:/", "https://": the start of a link someone is typing. */
function isLinkInProgress(value: string) {
  const typed = value.trim().toLowerCase();
  return "https://".startsWith(typed) || "http://".startsWith(typed) || /^https?:\/\//.test(typed);
}

function excerpt(text: string, max = 60) {
  const characters = [...text];
  return characters.length > max ? `${characters.slice(0, max - 1).join("").trimEnd()}…` : text;
}

function formatBytes(bytes: number) {
  if (bytes > 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

function greetingText(t: ReturnType<typeof useTranslations<"home">>, name?: string | null) {
  const hour = new Date().getHours();
  const key = hour < 5 ? "upLate" : hour < 12 ? "goodMorning" : hour < 18 ? "goodAfternoon" : "goodEvening";
  const part = t(`greeting.${key}`);
  const first = name?.trim().split(/\s+/)[0];
  return first ? t("greeting.named", { greeting: part, name: first }) : part;
}

/**
 * `agentLink`: where "Ask the agent instead" goes, when the agent is offered to this person.
 * `agentLocked`: the agent needs Creator here, so the link opens the upgrade dialog instead.
 */
export default function HomeApp({ agentLink, agentLocked, preview }: {
  agentLink?: string;
  agentLocked?: LockedAgent;
  /** Agent's onboarding: this account's first clip from its own video is free (onboarding/preview.py). */
  preview?: { active: boolean };
} = {}) {
  const t = useTranslations("home");
  const tCommon = useTranslations("common");
  const [url, setUrl] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [extraFiles, setExtraFiles] = useState<File[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preflightInfo, setPreflightInfo] = useState<SourcePreflight | null>(null);
  const [largeWarningOpen, setLargeWarningOpen] = useState(false);
  const [warningThresholds, setWarningThresholds] = useState({ durationSeconds: 600, fileSizeMb: 500 });
  const warningConfirmedRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const { data: session, isPending } = useSession();
  const sourceType: "youtube" | "upload" = file ? "upload" : "youtube";

  // Font customization states — null means "use the caption template's own value"
  const [fontFamily, setFontFamily] = useState<string | null>(null);
  const [fontSize, setFontSize] = useState<number | null>(null);
  const [fontColor, setFontColor] = useState<string | null>(null);
  const [fontSearch, setFontSearch] = useState("");
  const [isUploadingFont, setIsUploadingFont] = useState(false);
  const fontUploadInputRef = useRef<HTMLInputElement | null>(null);

  const [captionTemplate, setCaptionTemplate] = useState("default");
  // Dynamic edits: offered only when the server says the flag is on for this user (`enabled === true`).
  const editStylesInfo = useEditStylesInfo(Boolean(session?.user?.id));
  const fxEnabled = editStylesInfo?.enabled === true;
  const [editStyle, setEditStyle] = useState<EditStyle>(DEFAULT_EDIT_STYLE);
  const [outputFormat, setOutputFormat] = useState<OutputFormat>("vertical");
  const [clipLength, setClipLength] = useState<ClipLength>("auto");
  const [clipLengthSaveError, setClipLengthSaveError] = useState(false);
  const [isClipLengthLoading, setIsClipLengthLoading] = useState(false);
  const clipLengthEdited = useRef(false);
  const clipLengthSave = useRef<Promise<unknown>>(Promise.resolve());
  const [addSubtitles, setAddSubtitles] = useState(true);
  const [includeBroll, setIncludeBroll] = useState(false);
  const [youtubeCategoryId, setYoutubeCategoryId] = useState("");
  const [youtubeLanguage, setYoutubeLanguage] = useState("");

  // What to make. Hidden, and always plain highlights, unless the server enables workflows.
  const router = useRouter();
  const searchParams = useSearchParams();
  const workflowsInfo = useWorkflowsInfo(Boolean(session?.user?.id));
  const offeredWorkflows = useMemo(() => availableWorkflows(workflowsInfo), [workflowsInfo]);
  const workflowsEnabled = workflowsInfo?.enabled === true;
  const [workflow, setWorkflow] = useState<Workflow>(storedWorkflow);
  const initialWorkflow = useRef(workflow);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const [topic, setTopic] = useState("");
  const [showTopicIssue, setShowTopicIssue] = useState(false);
  const [partCount, setPartCount] = useState<PartCount>("auto");
  // Per workflow, like Advanced: a long part and a long recap are different choices.
  const [workflowLengths, setWorkflowLengths] = useState<Partial<Record<LengthWorkflow, ClipLength>>>({});
  const [instructions, setInstructions] = useState("");
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  // The less-used settings stay folded away; null = closed unless something in them is already set.
  const [customizeOpen, setCustomizeOpen] = useState<boolean | null>(null);
  // Per workflow: settings mean different things in each, and switching back keeps them.
  const [advancedByWorkflow, setAdvancedByWorkflow] = useState<Partial<Record<Workflow, AdvancedValues>>>({});
  const [sourceSeconds, setSourceSeconds] = useState<number | null>(null);
  const [rescue, setRescue] = useState<UrlRescue | null>(null);
  const [suggestion, setSuggestion] = useState<WorkflowIntent | null>(null);
  const topicInputRef = useRef<HTMLInputElement | null>(null);
  const instructionsRef = useRef<HTMLTextAreaElement | null>(null);
  const pastedIntoUrl = useRef(false);
  // The text the user put back with Undo: leave it alone from then on.
  const keptAsTyped = useRef<string | null>(null);
  // When the link box was last held back for the user to look (a suggestion or a request without a link).
  const heldAt = useRef(0);
  const durationFile = useRef<File | null>(null);
  const activeWorkflow: Workflow = workflowsEnabled && offeredWorkflows.has(workflow) ? workflow : "highlights";
  // A saved series is plain highlights until the server says otherwise, and
  // submitting that early would charge for the wrong thing.
  const awaitingWorkflows = workflowsInfo === null && workflow !== "highlights";
  const advancedSchema = workflowsInfo?.workflows.find((entry) => entry.id === activeWorkflow)?.settings ?? [];
  // Some workflows can be open to everyone while customizing highlights stays limited.
  const instructionsOffered = workflowsEnabled
    && workflowsInfo?.workflows.find((entry) => entry.id === activeWorkflow)?.customizable !== false;
  const advancedValues = advancedByWorkflow[activeWorkflow] ?? {};
  // Number of clips for highlights: 1 to 15 (default 5).
  const clipCount = activeWorkflow === "highlights" && isValidClipCount(advancedValues.max_clips)
    ? advancedValues.max_clips
    : DEFAULT_CLIP_COUNT;
  const visibleAdvancedSchema = activeWorkflow === "highlights"
    ? advancedSchema.filter((entry) => entry.key !== "max_clips")
    : advancedSchema;
  const visibleAdvancedChanges = workflowsEnabled ? changedSettings(visibleAdvancedSchema, advancedValues) : {};
  const advancedCount = Object.keys(visibleAdvancedChanges).length;
  const advancedProblem = workflowsEnabled ? invalidSetting(visibleAdvancedSchema, advancedValues) : null;
  const usesWorkflowLength = WORKFLOW_LENGTHS.has(activeWorkflow);
  const lengthWorkflow = activeWorkflow as LengthWorkflow;
  const workflowLength: ClipLength = workflowLengths[lengthWorkflow] ?? "auto";
  const setWorkflowLength = (length: ClipLength) => setWorkflowLengths((current) => ({ ...current, [lengthWorkflow]: length }));

  const requestedWorkflow = searchParams.get("workflow");
  useEffect(() => {
    // "/?workflow=series" from the command palette: pick it, then tidy the address bar.
    if (!isWorkflow(requestedWorkflow)) return;
    setWorkflow(requestedWorkflow);
    router.replace("/", { scroll: false });
  }, [requestedWorkflow, router]);

  const requestedUrl = searchParams.get("url");
  const requestedCategory = searchParams.get("category");
  useEffect(() => {
    if (!requestedUrl) return;
    setUrl(requestedUrl);
    setFile(null);
    if (requestedCategory) setYoutubeCategoryId(requestedCategory);
    router.replace("/", { scroll: false });
  }, [requestedUrl, requestedCategory, router]);

  useEffect(() => {
    try { window.localStorage.setItem(WORKFLOW_STORAGE_KEY, workflow); } catch { /* storage blocked: still works for this visit */ }
  }, [workflow]);

  // The library's cache: shared with /list and the command palette, and live while a generation is processing.
  const generations = useGenerations(session?.user?.id);
  const recent = useMemo<GenerationSummary[] | null>(() => {
    if (generations.data) return generations.data.slice(0, RECENT_COUNT);
    return generations.isError ? [] : null;
  }, [generations.data, generations.isError]);
  const [billingSummary, updateBillingSummary] = useBillingSummary(Boolean(session?.user?.id));
  const [upgradeReason, setUpgradeReason] = useState<UpgradeReason | null>(null);
  const [lastUpgradeReason, setLastUpgradeReason] = useState<UpgradeReason>({ kind: "start" });
  const openUpgrade = useCallback((reason: UpgradeReason) => {
    setLastUpgradeReason(reason);
    setUpgradeReason(reason);
  }, []);
  const youtubeThumbnailUrl = sourceType === "youtube" ? getYouTubeThumbnailUrl(url) : null;
  // Brand mark of the pasted link; a neutral link icon until it is recognised.
  const urlSource = url.trim() ? validateVideoSourceUrl(url).source : undefined;
  // A source over the plan's per-video limit: clip a part of it instead (see `tooLongPanel`).
  // `uploadedUrl` keeps a file that was already uploaded, so picking a part doesn't upload it again.
  // `partsOffer`: the whole video can be clipped as a row of parts instead (Creator), from the paste check.
  const [rangeOffer, setRangeOffer] = useState<{ durationSeconds: number; maxSeconds: number; minSeconds: number; uploadedUrl?: string; partsOffer?: PartsOffer } | null>(null);
  const [sourceRange, setSourceRange] = useState<SourceRange | null>(null);
  const rangePanelRef = useRef<HTMLElement | null>(null);
  // Whether the limit was found when the link was pasted or only on Generate (analytics).
  const lengthDetectedOn = useRef<"paste" | "generate">("generate");
  const offerRange = useCallback((offer: NonNullable<typeof rangeOffer>) => {
    setRangeOffer(offer);
    setSourceRange(defaultSourceRange(offer));
    requestAnimationFrame(() => rangePanelRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
  }, []);
  // The link is a stream that is live right now (Creator plan): clip its newest part, or keep clipping.
  const [liveOffer, setLiveOffer] = useState<LiveOffer | null>(null);
  const [liveChoice, setLiveChoice] = useState<LiveChoice | null>(null);
  const livePanelRef = useRef<HTMLElement | null>(null);
  const liveSubmitLabel = useLiveSubmitLabel(liveOffer, liveChoice);
  // Creator accounts (with live clipping on) learn they can paste a channel that is live.
  const liveClippingOn = useFeatureFlag("live_clipping", Boolean(session?.user?.id));
  // A refusal that a part of the video can't fix (a livestream, an unknown length): said plainly.
  const [lengthError, setLengthError] = useState<LengthProblem | null>(null);
  useEffect(() => {
    // A different link or file starts over.
    setRangeOffer(null);
    setSourceRange(null);
    setLengthError(null);
    setLiveOffer(null);
    setLiveChoice(null);
  }, [url, file]);
  const uploadLimitBytes = billingSummary?.max_upload_bytes && billingSummary.max_upload_bytes > 0
    ? billingSummary.max_upload_bytes
    : maxVideoUploadBytes();

  // A pasted link is measured once typing stops, so a video over the plan's limit offers a part
  // (or the plan that takes it) and a livestream says so before the rest of the form is set up.
  // Nothing is charged; Generate checks again. Bumping `sourceCheckRun` measures the same link
  // again, e.g. once a new plan is in effect.
  const [sourceCheckRun, setSourceCheckRun] = useState(0);
  const latestWorkflow = useRef(activeWorkflow);
  latestWorkflow.current = activeWorkflow;
  const latestRangeOffer = useRef(rangeOffer);
  latestRangeOffer.current = rangeOffer;
  const latestPlan = useRef("unknown");
  latestPlan.current = billingSummary?.plan ?? "unknown";
  const canCheckSources = Boolean(
    session?.user?.id && billingSummary && !preview?.active
    && (!billingSummary.monetization_enabled || billingSummary.can_create_task),
  );
  useEffect(() => {
    if (file || !canCheckSources) return;
    const link = url.trim();
    // Without live clipping a channel page can only be refused: say where its recordings are.
    const channelVideos = liveClippingOn ? null : liveChannelVideosUrl(link);
    if (channelVideos) {
      lengthDetectedOn.current = "paste";
      setLengthError({ kind: "live", platform: channelVideos.includes("kick.com") ? "Kick" : "Twitch", upcoming: false, videosUrl: channelVideos });
      return;
    }
    if (!checkableLink(link, { live: liveClippingOn })) return;
    // The flag can arrive after the paste: drop the refusal shown before it did.
    if (liveClippingOn && isLiveOnlyLink(link)) setLengthError(null);
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchSourceCheck(link, controller.signal).then((result) => {
        if (controller.signal.aborted || !result) return;
        if (!result.ok) {
          // Live: the live panel (Creator) or the offer to clip it live, before Generate.
          const live = liveOfferFromError(result.info);
          if (live) {
            setLiveOffer(live);
            setLiveChoice((current) => (live.canClipLive && current ? current : defaultLiveChoice(live)));
            trackEvent("live_stream_detected", { platform: live.platform, can_clip_live: live.canClipLive, plan: latestPlan.current });
            return;
          }
          const problem = lengthProblemForError(result.info);
          if (problem) {
            lengthDetectedOn.current = "paste";
            setLengthError(problem);
          }
          return;
        }
        const offer = rangeOfferForCheck(result.check);
        if (!offer) {
          // The plan takes it whole now (say, right after an upgrade): nothing to pick.
          setRangeOffer(null);
          setSourceRange(null);
          setLengthError(null);
          return;
        }
        // Generate already got the same answer and the picker is open: leave the user's part alone.
        if (latestRangeOffer.current) return;
        lengthDetectedOn.current = "paste";
        if (latestWorkflow.current === "highlights") offerRange(offer);
        else setLengthError({ kind: "tooLongNoRange", minutes: Math.round(offer.maxSeconds / 60) });
      });
      if (typeof process === "undefined" || !process.env?.VITEST) {
        void fetchSourcePreflight(
          link,
          {
            durationWarningSeconds: warningThresholds.durationSeconds,
            sizeWarningMb: warningThresholds.fileSizeMb,
          },
          controller.signal,
        ).then((info) => {
          if (!controller.signal.aborted && info) {
            setPreflightInfo(info);
          }
        });
      }
    }, SOURCE_CHECK_DELAY_MS);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [url, file, canCheckSources, sourceCheckRun, offerRange, liveClippingOn, warningThresholds.durationSeconds, warningThresholds.fileSizeMb]);

  useEffect(() => {
    warningConfirmedRef.current = false;
    setPreflightInfo(null);
    setLargeWarningOpen(false);
  }, [url, file]);

  useEffect(() => {
    if (!session?.user?.id || (typeof process !== "undefined" && process.env?.VITEST)) return;
    void fetch("/api/system/preferences")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        const prefs = data?.preferences;
        if (prefs && typeof prefs === "object") {
          const d = Number(prefs.duration_warning_seconds);
          const s = Number(prefs.file_size_warning_mb);
          setWarningThresholds({
            durationSeconds: Number.isFinite(d) && d >= 60 ? d : 600,
            fileSizeMb: Number.isFinite(s) && s >= 50 ? s : 500,
          });
        }
      })
      .catch(() => {});
  }, [session?.user?.id]);

  // Back from checkout (`/?resume=generation`): put the link that sent them there back in the form.
  const queryClient = useQueryClient();
  const [resumed, setResumed] = useState<{ pending: PendingGeneration; outcome: CheckoutOutcome | null } | null>(null);
  const resumeParam = searchParams.get("resume");
  useEffect(() => {
    if (resumeParam !== "generation") return;
    const outcome = checkoutOutcome(searchParams);
    const pending = readPendingGeneration();
    clearPendingGeneration();
    router.replace("/", { scroll: false });
    if (!pending) return;
    if (pending.url) setUrl(pending.url);
    setResumed({ pending, outcome });
    trackEvent("pending_generation_restored", { outcome: outcome ?? "returned", has_link: Boolean(pending.url), live: pending.live });
    // Once, when the address carries it; the replace above removes it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeParam]);
  const upgradedBack = resumed !== null && (resumed.outcome === "success" || resumed.outcome === "upgraded");
  const resumeReady = upgradedBack && planCoversPending(resumed.pending, billingSummary);
  const planChangePoll = useAwaitPlanChange(
    upgradedBack && billingSummary !== null && !resumeReady,
    (summary) => (resumed ? planCoversPending(resumed.pending, summary) : false),
  );
  useEffect(() => {
    const polled = planChangePoll.data;
    if (!resumed || !polled || !planCoversPending(resumed.pending, polled)) return;
    // Everything showing the plan picks it up, and the link is measured against it.
    queryClient.setQueryData(billingSummaryKey, polled);
  }, [planChangePoll.data, resumed, queryClient]);
  const wasReady = useRef(false);
  useEffect(() => {
    if (resumeReady && !wasReady.current) setSourceCheckRun((run) => run + 1);
    wasReady.current = resumeReady;
  }, [resumeReady]);
  const resumeState: "waiting" | "ready" | "pending" | null = !upgradedBack
    ? null
    : resumeReady ? "ready" : planChangePoll.exhausted ? "pending" : "waiting";

  // Product funnel: once per distinct link or file. The key stays in this tab; only the kind is sent.
  const enteredSource = useRef<string | null>(null);
  useEffect(() => {
    const sourceKind = file ? "upload" : urlSource;
    if (!sourceKind) return;
    const key = file ? `upload:${file.name}:${file.size}` : url.trim();
    if (key === enteredSource.current) return;
    enteredSource.current = key;
    trackEvent("source_entered", { source_kind: sourceKind });
  }, [file, url, urlSource]);

  // Agent's onboarding looks at a pasted link (title, length, how many clips) once typing stops.
  useEffect(() => {
    if (file || !urlSource) return;
    const link = url.trim();
    const timer = window.setTimeout(() => emitPebble("pebble:source", { url: link }), 600);
    return () => window.clearTimeout(timer);
  }, [file, url, urlSource]);

  useEffect(() => {
    let cancelled = false;
    clipLengthEdited.current = false;
    setClipLength("auto");
    setSettingsLoaded(false);
    if (session?.user?.id) {
      setIsClipLengthLoading(true);
      void fetch("/api/preferences")
        .then((response) => response.ok ? response.json() : null)
        .then((preferences) => {
          if (cancelled) return;
          if (!clipLengthEdited.current && isClipLength(preferences?.clipLength)) {
            setClipLength(preferences.clipLength);
          }
          // Caption defaults from Settings; anything picked here meanwhile wins.
          const captionDefaults = savedCaptionDefaults(preferences);
          setFontFamily((current) => current ?? captionDefaults.fontFamily);
          setFontSize((current) => current ?? captionDefaults.fontSize);
          setFontColor((current) => current ?? captionDefaults.fontColor);
          if (preferences) applyCreateSettings(parseCreateSettings(preferences.createSettings));
        })
        .catch(() => { })
        .finally(() => { if (!cancelled) setIsClipLengthLoading(false); });
    } else {
      setIsClipLengthLoading(false);
    }
    return () => { cancelled = true; };
  }, [session?.user?.id]);

  // Saved settings fill in whatever the user hasn't already changed while they loaded.
  function applyCreateSettings(saved: CreateSettings) {
    const unlessChanged = <T,>(setter: React.Dispatch<React.SetStateAction<T>>, untouched: T, value: T | undefined) => {
      if (value !== undefined) setter((current) => (Object.is(current, untouched) ? value : current));
    };
    unlessChanged(setWorkflow, initialWorkflow.current, saved.workflow);
    unlessChanged(setCaptionTemplate, "default", saved.captionTemplate);
    unlessChanged(setAddSubtitles, true, saved.addSubtitles);
    unlessChanged<OutputFormat>(setOutputFormat, "vertical", saved.outputFormat);
    unlessChanged(setIncludeBroll, false, saved.includeBroll);
    unlessChanged<EditStyle>(setEditStyle, DEFAULT_EDIT_STYLE, saved.editStyle && { ...DEFAULT_EDIT_STYLE, ...saved.editStyle });
    if (saved.lengths) setWorkflowLengths((current) => ({ ...saved.lengths, ...current }));
    if (saved.advanced) setAdvancedByWorkflow((current) => ({ ...saved.advanced, ...current }));
    setSettingsLoaded(true);
  }

  function setClipCount(count: number) {
    setAdvancedByWorkflow((current) => {
      const values = { ...(current[activeWorkflow] ?? {}) };
      if (count === DEFAULT_CLIP_COUNT) {
        delete values.max_clips;
      } else {
        values.max_clips = count;
      }
      return { ...current, [activeWorkflow]: values };
    });
  }

  function resetCreateSettings() {
    chooseClipLength("auto");
    setFontFamily(null);
    setFontSize(null);
    setFontColor(null);
    setCaptionTemplate("default");
    setAddSubtitles(true);
    setOutputFormat("vertical");
    setIncludeBroll(false);
    setEditStyle(DEFAULT_EDIT_STYLE);
    setWorkflowLengths({});
    setAdvancedByWorkflow({});
    setYoutubeCategoryId("");
    setYoutubeLanguage("");
  }

  function chooseClipLength(value: ClipLength) {
    clipLengthEdited.current = true;
    setClipLength(value);
    setIsClipLengthLoading(false);
    setClipLengthSaveError(false);
    // Serialize changes so a slow previous save cannot overwrite the latest choice.
    clipLengthSave.current = clipLengthSave.current.then(async () => {
      try {
        const response = await fetch("/api/preferences", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clipLength: value }),
        });
        setClipLengthSaveError(!response.ok);
      } catch {
        setClipLengthSaveError(true);
      }
    });
  }

  const fontsQuery = useQuery({ queryKey: createOptionKeys.fonts, queryFn: fetchFonts });
  const availableFonts = fontsQuery.data ?? NO_FONTS;
  const fontLoadError = fontsQuery.isError && !fontsQuery.isFetching ? t("errors.fonts") : null;
  useEffect(() => {
    if (fontsQuery.error) console.error("Failed to load fonts:", fontsQuery.error);
  }, [fontsQuery.error]);
  useEffect(() => {
    if (!fontsQuery.data) return;
    const styleElement = document.createElement("style");
    styleElement.id = "custom-fonts";
    styleElement.innerHTML = fontsQuery.data.map((font) => `
        @font-face {
          font-family: '${font.name}';
          src: url('/api/fonts/${font.name}') format('${font.format === "otf" ? "opentype" : "truetype"}');
          font-weight: normal;
          font-style: normal;
        }`).join("\n");
    document.getElementById("custom-fonts")?.remove();
    document.head.appendChild(styleElement);
  }, [fontsQuery.data]);

  // Animated templates are asked for only once dynamic edits are on, so nobody else ever sees their ids.
  const templatesQuery = useQuery({
    queryKey: createOptionKeys.captionTemplates(fxEnabled),
    queryFn: () => fetchCaptionTemplates(fxEnabled),
    // The standard list stays up while the one with animated templates loads.
    placeholderData: keepPreviousData,
  });
  const availableTemplates = templatesQuery.data ?? NO_TEMPLATES;
  useEffect(() => {
    if (templatesQuery.error) console.error("Failed to load caption templates:", templatesQuery.error);
  }, [templatesQuery.error]);

  // B-roll is only offered when the server has a stock footage provider.
  const { data: brollAvailable = false } = useQuery({
    queryKey: createOptionKeys.brollStatus,
    queryFn: fetchBrollConfigured,
  });

  const ytCategoriesQuery = useQuery({
    queryKey: ["youtube-categories-home"],
    enabled: Boolean(session?.user?.id),
    staleTime: 5 * 60 * 1000,
    retry: false,
    queryFn: async () => {
      const res = await fetch("/api/integrations/youtube/categories");
      if (!res.ok) return STANDARD_YOUTUBE_CATEGORIES;
      const data = (await res.json()) as { categories?: YoutubeCategory[] };
      return data.categories?.length ? data.categories : STANDARD_YOUTUBE_CATEGORIES;
    },
  });
  const youtubeCategories = ytCategoriesQuery.data ?? STANDARD_YOUTUBE_CATEGORIES;
  const selectedYoutubeCategory = youtubeCategories.find((c) => c.id === youtubeCategoryId);

  const attachFile = (next: File | null, queuedMore: File[] = []) => {
    if (next && !next.type.startsWith("video/") && !/\.(mp4|mov|avi|mkv|webm|m4v)$/i.test(next.name)) {
      setError(t("errors.notVideo"));
      return;
    }
    if (next && next.size > uploadLimitBytes) {
      setError(t("errors.fileTooLarge", {
        size: formatBytes(next.size),
        limit: formatUploadLimit(uploadLimitBytes),
      }));
      if (fileInputRef.current) fileInputRef.current.value = "";
      return;
    }
    setError(null);
    warningConfirmedRef.current = false;
    setFile(next);
    setExtraFiles(
      queuedMore.filter(
        (candidate) =>
          (candidate.type.startsWith("video/") || /\.(mp4|mov|avi|mkv|webm|m4v)$/i.test(candidate.name))
          && candidate.size <= uploadLimitBytes,
      ),
    );
    // The length is only used for a hint, so it is read in the background.
    durationFile.current = next;
    setSourceSeconds(null);
    if (next) {
      void readVideoDuration(next).then((seconds) => {
        if (durationFile.current !== next) return;
        setSourceSeconds(seconds);
        if (seconds) emitPebble("pebble:file", { durationSeconds: seconds });
      });
    }
    if (!next && fileInputRef.current) fileInputRef.current.value = "";
    if (!next) requestAnimationFrame(() => urlInputRef.current?.focus());
  };

  const attachFileList = (fileList: FileList | null) => {
    const items = fileList ? Array.from(fileList) : [];
    if (items.length === 0) return;
    attachFile(items[0] ?? null, items.slice(1));
  };

  // The tour shows each workflow on the real page, then puts back what was selected.
  const workflowBeforeTour = useRef<Workflow | null>(null);
  const previewWorkflow = useCallback((next: Workflow) => {
    setWorkflow((current) => {
      workflowBeforeTour.current ??= current;
      return next;
    });
  }, []);
  const endWorkflowPreview = useCallback(() => {
    if (workflowBeforeTour.current) setWorkflow(workflowBeforeTour.current);
    workflowBeforeTour.current = null;
  }, []);
  // A tour step about something inside the settings menu opens it on that section (idempotent: an open menu stays
  // open). The menu is the composer's own popover, driven through its trigger and tabs.
  const openSettingsSection = useCallback((id: string) => {
    const el = document.querySelector<HTMLElement>(`[data-settings-section="${id}"]`);
    el?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
  }, []);
  const endTour = useCallback(() => {
    endWorkflowPreview();
  }, [endWorkflowPreview]);

  const chooseWorkflow = (next: Workflow) => {
    setWorkflow(next);
    setShowTopicIssue(false);
    setError(null);
    setSuggestion((current) => (current?.workflow === next ? null : current));
  };

  /** The workflow a request reads like, when it differs from what is picked and the user may choose it. */
  const suggestionFor = (text: string): WorkflowIntent | null => {
    const intent = detectWorkflowIntent(text);
    if (!intent.workflow || !offeredWorkflows.has(intent.workflow)) return null;
    if (intent.workflow !== activeWorkflow) return intent;
    if (intent.workflow === "series" && intent.partCount && intent.partCount !== partCount) return intent;
    if (intent.workflow === "topic" && intent.topic && normalizeTopic(intent.topic) !== normalizeTopic(topic)) return intent;
    return null;
  };

  /**
   * Pulls a request out of the link box: "link + words" keeps the link and moves
   * the words to instructions; words alone get a prompt instead of a red error.
   * Returns what to submit, or null when the user should look first.
   */
  const rescueSource = (
    value: string,
    base: { instructions: string; open: boolean } = { instructions, open: instructionsOpen },
  ): { url: string; instructions: string } | null => {
    const unchanged = { url: value, instructions: base.instructions };
    if (!instructionsOffered || !value.trim() || value === keptAsTyped.current) return unchanged;
    const { url: link, rest } = splitSourceAndInstructions(value);
    if (link && rest) {
      const nextInstructions = appendInstruction(base.instructions, rest);
      const intent = suggestionFor(rest);
      setUrl(link);
      setInstructions(nextInstructions);
      setInstructionsOpen(true);
      setRescue({ kind: "moved", text: rest, undo: { url: value, instructions: base.instructions, open: base.open } });
      setSuggestion(intent);
      if (!intent) return { url: link, instructions: nextInstructions };
      heldAt.current = performance.now();
      return null;
    }
    if (!link && looksLikeInstruction(value)) {
      setRescue({ kind: "notALink", text: value.trim() });
      setSuggestion(suggestionFor(value));
      heldAt.current = performance.now();
      return null;
    }
    if (link && link !== value.trim()) {
      // Only punctuation around the link ("(https://youtu.be/…),"): keep the link.
      setUrl(link);
      return { url: link, instructions: base.instructions };
    }
    return unchanged;
  };

  /**
   * Edits to the link box. The "not a link" note promises to keep the request,
   * so a link that replaces it moves the request to instructions.
   */
  const changeUrl = (value: string) => {
    setUrl(value);
    heldAt.current = 0;
    let base = { instructions, open: instructionsOpen };
    if (rescue?.kind === "notALink" && !value.includes(rescue.text)) {
      if (splitSourceAndInstructions(value).url) {
        base = { instructions: appendInstruction(instructions, rescue.text), open: true };
        setInstructions(base.instructions);
        setInstructionsOpen(true);
        setRescue({ kind: "moved", text: rescue.text, undo: { url: null, instructions, open: instructionsOpen } });
      } else if (value.trim() && !isLinkInProgress(value)) {
        // A different request: the next blur reads it again.
        setRescue(null);
        setSuggestion(null);
      }
    }
    if (pastedIntoUrl.current) {
      pastedIntoUrl.current = false;
      rescueSource(value, base);
    }
  };

  const moveToInstructions = () => {
    if (rescue?.kind !== "notALink") return;
    heldAt.current = 0;
    setRescue({ kind: "moved", text: rescue.text, undo: { url, instructions, open: instructionsOpen } });
    setInstructions(appendInstruction(instructions, rescue.text));
    setInstructionsOpen(true);
    setUrl("");
    requestAnimationFrame(() => urlInputRef.current?.focus());
  };

  const undoRescue = () => {
    if (rescue?.kind !== "moved") return;
    heldAt.current = 0;
    if (rescue.undo.url !== null) {
      keptAsTyped.current = rescue.undo.url;
      setUrl(rescue.undo.url);
    }
    setInstructions(rescue.undo.instructions);
    setInstructionsOpen(rescue.undo.open);
    setRescue(null);
    setSuggestion(null);
  };

  const applySuggestion = (intent: WorkflowIntent) => {
    if (!intent.workflow) return;
    heldAt.current = 0;
    chooseWorkflow(intent.workflow);
    if (intent.partCount) setPartCount(intent.partCount);
    if (intent.topic) setTopic(intent.topic);
    setSuggestion(null);
    if (intent.workflow === "topic" && !intent.topic) requestAnimationFrame(() => topicInputRef.current?.focus());
  };

  const toggleInstructions = () => {
    const open = !instructionsOpen;
    setInstructionsOpen(open);
    if (open) requestAnimationFrame(() => instructionsRef.current?.focus());
  };

  const workflowErrorMessage = (info: ApiErrorInfo): string | null => {
    const code = info.code;
    if (!code || !Object.hasOwn(WORKFLOW_ERROR_CODES, code)) return null;
    if (code === "TOO_MANY_PARTS") {
      const maxParts = info.detail?.max_parts;
      return typeof maxParts === "number" ? t("workflowErrors.TOO_MANY_PARTS", { max_parts: maxParts }) : null;
    }
    return t(`workflowErrors.${code}`);
  };

  const handleFontUpload = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const fontFile = event.target.files?.[0];
    event.target.value = "";
    if (!fontFile) return;

    const lower = fontFile.name.toLowerCase();
    if (!lower.endsWith(".ttf") && !lower.endsWith(".otf")) {
      setError(t("errors.fontType"));
      return;
    }

    try {
      setIsUploadingFont(true);
      setError(null);
      const formData = new FormData();
      formData.append("file", fontFile);
      const response = await fetch("/api/fonts/upload", { method: "POST", body: formData });
      if (!response.ok) {
        setError(formatSupportMessage(await parseApiError(response, t("errors.uploadFont"))));
        return;
      }
      const data = await response.json();
      if (data?.font?.name) setFontFamily(data.font.name);
      await queryClient.invalidateQueries({ queryKey: createOptionKeys.fonts });
    } catch (uploadError) {
      console.error("Failed to upload font:", uploadError);
      setError(t("errors.uploadFontRetry"));
    } finally {
      setIsUploadingFont(false);
    }
  };

  const filteredFonts = availableFonts.filter((font) => {
    const keyword = fontSearch.toLowerCase().trim();
    return !keyword || font.display_name.toLowerCase().includes(keyword) || font.name.toLowerCase().includes(keyword);
  });

  const canUploadCustomFonts =
    !billingSummary?.monetization_enabled ||
    hasPaidAccess(billingSummary.plan, billingSummary.subscription_status, billingSummary.subscription_provider);

  // Effective values for the live preview only — the submitted payload keeps nulls.
  // A stored animated template while dynamic edits are off shows (and sends) its legacy fallback; the choice is kept.
  const shownTemplate = sendableCaptionTemplate(captionTemplate, fxEnabled);
  const legacyTemplates = availableTemplates.filter((template) => !template.fx && !isFxTemplate(template.id));
  const fxOffered = new Set(offeredFxTemplates(editStylesInfo));
  const fxTemplateOptions: CaptionStyleOption[] = availableTemplates.flatMap((template) =>
    isFxTemplate(template.id) && fxOffered.has(template.id) ? [{ id: template.id, name: template.name, description: template.description }] : []);
  const fxTemplateSelected = fxEnabled && isFxTemplate(shownTemplate);
  // One list: the classic styles from their own font and colours, then the animated ones drawn live.
  const captionOptions: CaptionStyleOption[] = [
    ...(legacyTemplates.length ? legacyTemplates : [{ id: "default", name: t("defaultTemplate"), description: t("defaultTemplateDescription"), animation: "" } as CaptionTemplate]).map((template) => ({
      id: template.id, name: template.name, description: template.description,
      classic: {
        font: template.font_family ?? "THEBOLDFONT", size: template.font_size ?? 32,
        color: template.font_color ?? "#FFFFFF", highlight: template.highlight_color ?? "#FFE000",
      },
    })),
    ...(fxEnabled ? fxTemplateOptions : []),
  ];
  const selectedTemplate = availableTemplates.find((template) => template.id === shownTemplate);
  const previewFontFamily = fontFamily ?? selectedTemplate?.font_family ?? "TikTokSans-Regular";
  const previewFontSize = fontSize ?? selectedTemplate?.font_size ?? 24;
  const previewFontColor = fontColor ?? selectedTemplate?.font_color ?? "#FFFFFF";
  const generationRequiresUpgrade = Boolean(billingSummary?.monetization_enabled && !billingSummary.can_create_task);
  const upgradeState = billingSummary?.monetization_enabled ? getUpgradeState(billingSummary) : null;
  const billingTeamId = billingSummary?.workspace_type === "team" ? billingSummary.team_id : null;
  const teamRole = useTeamRole(billingTeamId);
  // Users can explore every option; the plan prompt only appears when they hit Generate.
  const controlsDisabled = isLoading;
  const hasSource = sourceType === "upload" ? Boolean(file) : Boolean(url.trim());
  const customized = fontFamily !== null || fontSize !== null || fontColor !== null;
  // Series, recap and trailer lengths are per generation; only the clip length is saved.
  const lengthLoading = !usesWorkflowLength && isClipLengthLoading;
  const selectedLength = usesWorkflowLength ? workflowLength : clipLength;
  const lengthText = (key: "picker" | "title" | "hint" | ClipLength) =>
    usesWorkflowLength ? t(`lengthByWorkflow.${lengthWorkflow}.${key === "title" ? "picker" : key}`) : t(`clipLength.${key}`);
  const topicProblem = activeWorkflow === "topic" ? topicIssue(topic) : null;
  const instructionsUsed = instructionsOffered ? instructions.trim().length : 0;
  const instructionsTooLong = instructionsUsed > INSTRUCTIONS_MAX_CHARS;
  const workflowInfo = workflowsInfo?.workflows.find((entry) => entry.id === activeWorkflow);
  const minSourceSeconds = workflowInfo?.min_source_seconds ?? MIN_SOURCE_SECONDS[activeWorkflow];
  const uploadMaxSeconds = billingSummary?.max_upload_duration_seconds ?? null;
  useEffect(() => {
    if (sourceType !== "upload" || sourceSeconds === null || !uploadMaxSeconds || sourceSeconds <= uploadMaxSeconds) return;
    if (rangeOffer) return;
    offerRange({ durationSeconds: sourceSeconds, maxSeconds: uploadMaxSeconds, minSeconds: DEFAULT_MIN_RANGE_SECONDS });
  }, [sourceType, sourceSeconds, uploadMaxSeconds, rangeOffer, offerRange]);
  const rangeProblem = rangeOffer && sourceRange ? sourceRangeProblem(sourceRange, rangeOffer) : null;
  // The next plan's per-video cap as the server states it; the build-time copy only when it doesn't say.
  const nextPlanMaxSeconds = upgradeState?.nextPlan
    ? billingSummary?.plan_max_duration_seconds?.[upgradeState.nextPlan.id as "pro" | "scale"] ?? upgradeState.nextPlan.youtubeMaxMinutes * 60
    : null;
  // A team workspace's limits come from the team, so it never gets a personal plan offer.
  const tooLongUpgradePlan = rangeOffer && !billingTeamId && upgradeState?.nextPlan && nextPlanMaxSeconds !== null && nextPlanMaxSeconds > rangeOffer.maxSeconds
    ? upgradeState.nextPlan
    : null;
  // Clipping live is Creator's: straight to checkout from the live panel, coming back to this link.
  // App Store subscribers and team workspaces get the plans dialog instead.
  const creatorName = tCommon(`plans.${billingPlanMessageKey("scale")}`);
  const liveUpgrade: LiveUpgrade | null = liveOffer && !liveOffer.canClipLive && billingSummary?.monetization_enabled
    && !billingTeamId && !upgradeState?.managedByAppStore && !upgradeState?.needsPayment && billingSummary.plan !== "scale"
    ? {
      plan: "scale",
      planName: creatorName,
      showProratedPrice: Boolean(upgradeState?.isPaid && billingSummary.subscription_provider === "stripe"),
      start: async (priceShown) => {
        trackEvent("live_upgrade_clicked", { platform: liveOffer.platform, plan: billingSummary.plan ?? "unknown", price_shown: priceShown });
        savePendingGeneration({ url: url.trim(), fileName: null, durationSeconds: null, live: true, plan: "scale" });
        try {
          await startUpgrade("scale", "live_stream", billingSummary.billing_interval ?? "month", RESUME_RETURN_PATH);
        } catch (upgradeError) {
          clearPendingGeneration();
          throw upgradeError;
        }
      },
    }
    : null;
  const analyticsSourceKind = () => (file ? "upload" as const : validateVideoSourceUrl(url).source ?? "unknown");
  useEffect(() => {
    // A video whose length can't be read wasn't refused for being too long.
    if (!rangeOffer && lengthError?.kind !== "tooLongNoRange") return;
    trackEvent("video_too_long_shown", {
      source_kind: analyticsSourceKind(),
      plan: billingSummary?.plan ?? "unknown",
      duration_minutes: rangeOffer ? Math.round(rangeOffer.durationSeconds / 60) : 0,
      max_minutes: rangeOffer ? Math.round(rangeOffer.maxSeconds / 60) : lengthError?.kind === "tooLongNoRange" ? lengthError.minutes : 0,
      range_offered: Boolean(rangeOffer),
      upgrade_offered: Boolean(tooLongUpgradePlan),
      detected_on: lengthDetectedOn.current,
    });
    // Once per refusal; the plan and source are read as they were then.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rangeOffer, lengthError]);
  useEffect(() => {
    if (lengthError?.kind !== "live" && lengthError?.kind !== "processing") return;
    trackEvent("source_not_recording_shown", {
      source_kind: analyticsSourceKind(),
      state: lengthError.kind === "processing" ? "processing" : lengthError.videosUrl ? "channel" : lengthError.upcoming ? "upcoming" : "live",
      detected_on: lengthDetectedOn.current,
    });
    // Once per refusal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lengthError]);
  const sourceTooShort = activeWorkflow !== "highlights" && sourceType === "upload" && sourceSeconds !== null && sourceSeconds < minSourceSeconds;
  // An explicit part count needs room for every part at its shortest (backend: D ≥ N · min · 1.25).
  const partRange = workflowsInfo?.workflows.find((entry) => entry.id === "series")?.lengths?.[workflowLengths.series ?? "auto"];
  const maxPartsThatFit = activeWorkflow === "series" && sourceType === "upload" && sourceSeconds !== null && Array.isArray(partRange)
    ? Math.floor(sourceSeconds / (partRange[0] * 1.25))
    : null;
  const partOptions: PartCount[] = typeof partCount === "number" && !(PART_COUNT_OPTIONS as readonly PartCount[]).includes(partCount)
    ? ["auto", ...[...PART_COUNT_OPTIONS.filter((value): value is Exclude<typeof value, "auto"> => value !== "auto"), partCount].sort((a, b) => a - b)]
    : [...PART_COUNT_OPTIONS];
  const partLabel = partCount === "auto" ? t("parts.auto") : String(partCount);
  const fxTemplateName = fxTemplateSelected && t.has(`animatedCaptions.templates.${shownTemplate}.name`) ? t(`animatedCaptions.templates.${shownTemplate}.name`) : null;
  const captionSummary = addSubtitles ? fxTemplateName || selectedTemplate?.name || t("defaultTemplate") : t("noCaptions");
  const editsActive = fxEnabled && editStyle.intensity !== "off";
  const customCount = [fontFamily, fontSize, fontColor].filter((value) => value !== null).length;
  const captionDescription = fxTemplateSelected && t.has(`animatedCaptions.templates.${shownTemplate}.description`)
    ? t(`animatedCaptions.templates.${shownTemplate}.description`)
    : selectedTemplate?.description ?? "";
  // B-roll sits with the edits when they are offered, and keeps its own section otherwise.
  const brollInEdits = fxEnabled && editStylesInfo !== null;
  const brollRow = (
    <div className="flex items-center justify-between gap-4">
      <div>
        <label htmlFor="include-broll" className="text-sm font-medium">{t("broll")}</label>
        <p className="text-xs text-muted-foreground">{t("brollHint")}</p>
      </div>
      <Switch id="include-broll" checked={includeBroll} onCheckedChange={setIncludeBroll} disabled={controlsDisabled} />
    </div>
  );
  // Saved edits wait for the server's answer, like a saved workflow: sending them early would drop them.
  const awaitingEditStyles = editStylesInfo === null && (editStyle.intensity !== "off" || isFxTemplate(captionTemplate));
  const lengthSummary = activeWorkflow === "highlights"
    ? `${lengthText(selectedLength)} · ${t("clipCount.short", { count: clipCount })}`
    : lengthText(selectedLength);
  const settingsSummary = [
    lengthSummary,
    ...(activeWorkflow === "series" ? [t("parts.picker", { value: partLabel })] : []),
    addSubtitles ? `${t("captions")}: ${captionSummary}` : captionSummary,
    t(`framingOptions.${outputFormat}.label`),
    ...(editsActive ? [t(`edits.intensity.${editStyle.intensity}.label`)] : []),
  ].join(" · ");
  const hasCustomClipCount = activeWorkflow === "highlights" && clipCount !== DEFAULT_CLIP_COUNT;
  // Cleanup is on by default, so it isn't counted as a change here; its own section shows what's on.
  const changedCount = advancedCount + (hasCustomClipCount ? 1 : 0) + (includeBroll ? 1 : 0) + (editsActive ? 1 : 0);
  const settingsChanged = changedCount > 0 || selectedLength !== "auto" || partCount !== "auto" || customized || !addSubtitles;

  // Only what is valid is remembered, so a half-typed number never comes back to block the form.
  const settingsToSave = JSON.stringify({
    createSettings: {
      workflow,
      captionTemplate,
      addSubtitles,
      outputFormat,
      includeBroll,
      cutLongPauses: DEFAULT_CLEANUP_SETTINGS.cutLongPauses,
      pauseThresholdMs: DEFAULT_CLEANUP_SETTINGS.pauseThresholdMs,
      removeFillerWords: DEFAULT_CLEANUP_SETTINGS.removeFillerWords,
      filteredWords: "",
      lengths: workflowLengths,
      advanced: Object.fromEntries(Object.entries(advancedByWorkflow).map(([id, values]) => {
        const schema = workflowsInfo?.workflows.find((entry) => entry.id === id)?.settings;
        return [id, schema?.length ? changedSettings(schema, values) : values];
      })),
      // Kept while the feature is off for this account, so it comes back when the flag does.
      ...(Object.keys(editStylePreference(editStyle)).length ? { editStyle: editStylePreference(editStyle) } : {}),
    },
    // Back to the template's own look is stored as the stock defaults, which read back as "not customized".
    fontFamily: fontFamily ?? STOCK_FONT_DEFAULTS.fontFamily,
    ...(fontSize === null || (fontSize >= 12 && fontSize <= 48) ? { fontSize: fontSize ?? STOCK_FONT_DEFAULTS.fontSize } : {}),
    fontColor: /^#[0-9A-Fa-f]{6}$/.test(fontColor ?? "") ? fontColor : STOCK_FONT_DEFAULTS.fontColor,
  });
  // A setting's allowed range can change after it was saved: drop what no longer fits instead of blocking the form.
  useEffect(() => {
    if (!settingsLoaded || !workflowsInfo) return;
    setAdvancedByWorkflow((current) => Object.fromEntries(Object.entries(current).map(([id, values]) => {
      const schema = workflowsInfo.workflows.find((entry) => entry.id === id)?.settings;
      return [id, schema?.length ? changedSettings(schema, values) : values];
    })));
  }, [settingsLoaded, workflowsInfo]);
  const savedSettings = useRef<string | null>(null);
  const pendingSettings = useRef<string | null>(null);
  const saveSettings = useRef((body: string, keepalive = false) => {
    savedSettings.current = body;
    pendingSettings.current = null;
    void fetch("/api/preferences", { method: "PATCH", headers: { "Content-Type": "application/json" }, body, keepalive }).catch(() => { });
  });
  useEffect(() => {
    if (!settingsLoaded) {
      savedSettings.current = null;
      return;
    }
    // The first look after loading is what's already stored.
    if (savedSettings.current === null) {
      savedSettings.current = settingsToSave;
      return;
    }
    if (savedSettings.current === settingsToSave) {
      pendingSettings.current = null;
      return;
    }
    pendingSettings.current = settingsToSave;
    const timer = setTimeout(() => saveSettings.current(settingsToSave), SETTINGS_SAVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [settingsLoaded, settingsToSave]);
  // Generating navigates away straight after a change: don't lose it.
  useEffect(() => () => {
    if (pendingSettings.current) saveSettings.current(pendingSettings.current, true);
  }, []);
  const partsProblem = activeWorkflow === "series" && typeof partCount === "number" && maxPartsThatFit !== null && partCount > maxPartsThatFit
    ? maxPartsThatFit < 2 ? t("workflowErrors.SOURCE_TOO_SHORT_FOR_SERIES") : t("workflowErrors.TOO_MANY_PARTS", { max_parts: maxPartsThatFit })
    : null;

  /** `whole`: clip the whole over-limit video as a row of parts (Creator), not the picked part. */
  const handleSubmit = async (e?: React.FormEvent, whole = false) => {
    e?.preventDefault();
    if (!hasSource || isLoading || lengthLoading || !session?.user?.id || awaitingWorkflows || awaitingEditStyles) return;
    // Clicking Generate first blurs the link box; if that blur just held a request back, let the user see it.
    if (heldAt.current > 0 && performance.now() - heldAt.current < 800) return;
    const wholeInParts = whole && Boolean(rangeOffer?.partsOffer?.allowed);
    if (rangeOffer && rangeProblem && !wholeInParts) {
      rangePanelRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
      return;
    }
    let sourceUrl = url;
    let requestInstructions = instructions;
    if (sourceType !== "upload") {
      const rescued = rescueSource(url);
      if (!rescued) return;
      sourceUrl = rescued.url;
      requestInstructions = rescued.instructions;
    }
    if (topicProblem) {
      setShowTopicIssue(true);
      topicInputRef.current?.focus();
      return;
    }
    const sentInstructions = instructionsOffered ? requestInstructions.trim() : "";
    if (sentInstructions.length > INSTRUCTIONS_MAX_CHARS) {
      setInstructionsOpen(true);
      return;
    }
    // The server would refuse this upload for its length: say so before spending minutes uploading it.
    if (activeWorkflow !== "highlights" && (sourceTooShort || partsProblem)) {
      setError(sourceTooShort ? t(`workflowErrors.${SOURCE_TOO_SHORT_CODES[activeWorkflow]}`) : partsProblem);
      return;
    }
    trackEvent("generate_clicked", {
      workflow: activeWorkflow,
      source_kind: sourceType === "upload" ? "upload" : validateVideoSourceUrl(sourceUrl).source ?? "unknown",
      has_instructions: Boolean(sentInstructions),
      blocked_by_upgrade: generationRequiresUpgrade,
    });
    // The free preview: plain highlights of one linked video, nothing else on top.
    const freePreview = Boolean(preview?.active && generationRequiresUpgrade && activeWorkflow === "highlights" && !sentInstructions);
    if (generationRequiresUpgrade && !freePreview) {
      // A limit a team admin set for this member is not something a plan fixes.
      openUpgrade(memberLimitReason(billingSummary) ?? { kind: upgradeState?.isPaid ? "limit" : "start" });
      return;
    }
    if (sourceType !== "upload") {
      const validation = validateVideoSourceUrl(sourceUrl);
      if (validation.error) { setError(validation.error); return; }
    }

    const largeUrlWarning = Boolean(preflightInfo?.warnings?.requires_confirmation);
    const largeLocalWarning = Boolean(
      file && (
        file.size > warningThresholds.fileSizeMb * 1024 * 1024
        || (sourceSeconds !== null && sourceSeconds > warningThresholds.durationSeconds)
      ),
    );
    if (!warningConfirmedRef.current && (largeUrlWarning || largeLocalWarning)) {
      setLargeWarningOpen(true);
      return;
    }

    setIsLoading(true);
    setError(null);
    setStatusMessage("");

    const fontOptions = buildFontOptionsPayload(fontFamily, fontSize, fontColor);
    // Sanitised at send time (§15): no edit_style and no animated template unless the flag said enabled === true.
    const fxFields = fxCreateFields({ editStyle, captionTemplate }, editStylesInfo);

    try {
      let videoUrl = sourceUrl.trim();

      if (sourceType === "upload" && file) {
        if (rangeOffer?.uploadedUrl) {
          videoUrl = rangeOffer.uploadedUrl;
        } else {
          setStatusMessage(t("status.uploading"));
          videoUrl = await uploadVideoFile(file, uploadLimitBytes);
        }
      }

      const request: Record<string, unknown> = {
        source: {
          url: videoUrl,
          title: sourceType === "upload" && file?.name ? file.name.slice(0, 500) : null,
          // Only once a part was picked: a whole-video request stays exactly as before.
          ...(wholeInParts ? { parts: "all" } : sourceRangeFields(rangeOffer ? sourceRange : null)),
          // Only after the server said the link is live and the person chose what to clip.
          ...liveSourceFields(liveOffer?.canClipLive ? liveChoice : null),
        },
        font_options: fontOptions,
        caption_template: fxFields.caption_template,
        processing_mode: "fast",
        output_format: outputFormat,
        clip_length: selectedLength,
        add_subtitles: addSubtitles,
        include_broll: brollAvailable && includeBroll,
        cut_long_pauses: DEFAULT_CLEANUP_SETTINGS.cutLongPauses,
        pause_threshold_ms: DEFAULT_CLEANUP_SETTINGS.pauseThresholdMs,
        remove_filler_words: DEFAULT_CLEANUP_SETTINGS.removeFillerWords,
        filtered_words: [...DEFAULT_CLEANUP_SETTINGS.filteredWords],
        // Only when intensity isn't off: an off request stays exactly today's.
        ...(fxFields.edit_style && !freePreview ? { edit_style: fxFields.edit_style } : {}),
        ...(freePreview ? { preview: true } : {}),
      };
      // Plain highlights without instructions sends exactly the request it always has.
      const options: WorkflowOptions = {};
      if (activeWorkflow !== "highlights") {
        request.workflow = activeWorkflow;
        if (activeWorkflow === "topic") options.topic = normalizeTopic(topic);
        if (activeWorkflow === "series" && partCount !== "auto") options.part_count = partCount;
      }
      if (advancedCount > 0) options.advanced = { ...visibleAdvancedChanges };
      // Surface max_clips for highlights when changed from the default (5), even when workflows are disabled.
      if (hasCustomClipCount) {
        options.advanced = { ...(options.advanced ?? {}), max_clips: clipCount };
      }
      if (Object.keys(options).length > 0) request.workflow_options = options;
      if (sentInstructions) request.instructions = sentInstructions;
      if (youtubeCategoryId || youtubeLanguage) {
        request.youtube_publishing = {
          ...(youtubeCategoryId ? {
            category_id: youtubeCategoryId,
            category_name: selectedYoutubeCategory?.title ?? null,
          } : {}),
          ...(youtubeLanguage ? { language: youtubeLanguage } : {}),
        };
      }

      setStatusMessage(sourceType === "youtube" ? t("status.checkingLength") : t("status.starting"));
      const startResponse = await fetch("/api/tasks/create", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(request),
      });

      if (!startResponse.ok) {
        const info = await parseApiError(startResponse, t("errors.api", { status: startResponse.status }));
        if (freePreview && (info.code === "VIDEO_TOO_LONG" || info.code === "PREVIEW_UNAVAILABLE")) {
          // Agent explains (in the dock) and offers the plans; the form shows the same line.
          emitPebble("pebble:preview-error", { code: info.code ?? null, message: info.message });
          setError(info.message);
          setIsLoading(false);
          setStatusMessage("");
          return;
        }
        const live = liveOfferFromError(info);
        if (live) {
          setLiveOffer(live);
          setLiveChoice(defaultLiveChoice(live));
          trackEvent("live_stream_detected", { platform: live.platform, can_clip_live: live.canClipLive, plan: billingSummary?.plan ?? "unknown" });
          setIsLoading(false);
          setStatusMessage("");
          requestAnimationFrame(() => livePanelRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" }));
          return;
        }
        if (info.code === LIVE_REQUIRES_CREATOR) {
          openUpgrade({ kind: "live" });
          setIsLoading(false);
          setStatusMessage("");
          return;
        }
        const lengthProblem = lengthProblemForError(info);
        if (lengthProblem) {
          lengthDetectedOn.current = "generate";
          setLengthError(lengthProblem);
          setIsLoading(false);
          setStatusMessage("");
          return;
        }
        const tooLong = tooLongRangeOffer(info);
        if (!tooLong && info.code === "VIDEO_TOO_LONG" && (info.detail as Record<string, unknown> | undefined)?.range_allowed === false) {
          lengthDetectedOn.current = "generate";
          setLengthError({ kind: "tooLongNoRange", minutes: Math.round(Number((info.detail as Record<string, unknown>).max_duration_seconds) / 60) || 0 });
          setIsLoading(false);
          setStatusMessage("");
          return;
        }
        if (tooLong) {
          lengthDetectedOn.current = "generate";
          offerRange({ ...tooLong, ...(sourceType === "upload" ? { uploadedUrl: videoUrl } : {}) });
          setIsLoading(false);
          setStatusMessage("");
          return;
        }
        const upgradeForError = upgradeReasonForError(info.code, info.detail, nextPlanMaxSeconds !== null ? nextPlanMaxSeconds / 60 : undefined);
        if (upgradeForError) {
          openUpgrade(upgradeForError);
          setIsLoading(false);
          setStatusMessage("");
          return;
        }
        throw new Error(formatSupportMessage({ ...info, message: workflowErrorMessage(info) ?? info.message }));
      }

      const startResult = await startResponse.json();
      const alreadyProcessing = Boolean(startResult.duplicate) || startResult.code === "DUPLICATE_SOURCE"
        || Boolean(startResult.already_following) || Boolean(startResult.already_clipping);
      if (liveOffer && liveChoice && !alreadyProcessing) trackEvent("live_clip_started", {
        platform: liveOffer.platform,
        window_minutes: Math.round(liveChoice.windowSeconds / 60),
        follow: liveChoice.follow,
        elapsed_minutes: Math.round(liveOffer.elapsedSeconds / 60),
        plan: billingSummary?.plan ?? "unknown",
      });
      if (wholeInParts && rangeOffer?.partsOffer && !alreadyProcessing) trackEvent("whole_video_parts_chosen", {
        source_kind: analyticsSourceKind(),
        plan: billingSummary?.plan ?? "unknown",
        parts: rangeOffer.partsOffer.parts,
        duration_minutes: Math.round(rangeOffer.durationSeconds / 60),
      });
      if (rangeOffer && sourceRange && !wholeInParts && !alreadyProcessing) trackEvent("source_range_chosen", {
        source_kind: analyticsSourceKind(),
        plan: billingSummary?.plan ?? "unknown",
        range_minutes: Math.ceil((sourceRange.end - sourceRange.start) / 60),
        start_minutes: Math.floor(sourceRange.start / 60),
        duration_minutes: Math.round(rangeOffer.durationSeconds / 60),
      });
      if (!alreadyProcessing) track("task_created", {
        // Analytics keeps ten fields, so workflow runs lead with theirs; plain highlights reports as before.
        ...(activeWorkflow !== "highlights" || sentInstructions ? {
          workflow: activeWorkflow,
          has_instructions: Boolean(sentInstructions),
          part_count: activeWorkflow === "series" ? partCount : null,
        } : {}),
        source_type: sourceType,
        caption_template: fxFields.caption_template,
        output_format: outputFormat,
        add_subtitles: addSubtitles,
        include_broll: brollAvailable && includeBroll,
        cut_long_pauses: DEFAULT_CLEANUP_SETTINGS.cutLongPauses,
        pause_threshold_ms: DEFAULT_CLEANUP_SETTINGS.pauseThresholdMs,
        remove_filler_words: DEFAULT_CLEANUP_SETTINGS.removeFillerWords,
        filtered_words: [...DEFAULT_CLEANUP_SETTINGS.filteredWords],
        processing_mode: "fast",
      });
      if (freePreview && startResult.task_id && !alreadyProcessing) {
        trackTillyGoal("preview_task_created");
        emitPebble("pebble:preview-started", { taskId: String(startResult.task_id) });
      }
      if (sourceType === "upload" && extraFiles.length > 0) {
        for (const extra of extraFiles) {
          try {
            const extraUrl = await uploadVideoFile(extra, uploadLimitBytes);
            await fetch("/api/tasks/create", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                ...request,
                source: { url: extraUrl, title: extra.name.slice(0, 500) },
              }),
            });
          } catch {
            // Keep primary task navigation intact even if an extra queued upload fails.
          }
        }
      }
      window.location.href = taskPathFromCreate(startResult);
    } catch (error) {
      console.error("Error processing video:", error);
      setError(error instanceof Error ? error.message : t("errors.processVideo"));
      setIsLoading(false);
      setStatusMessage("");
    }
  };

  if (isPending || !session?.user) {
    return (
      <div className="flex min-h-screen items-center justify-center p-4">
        <DataFetchingLoader label="Fetching studio…" sublabel="Preparing your video workbench…" />
      </div>
    );
  }

  const limitNote = billingSummary?.max_youtube_duration_seconds
    ? t("limitNote", {
      plan: tCommon(`plans.${billingPlanMessageKey(billingSummary.plan)}`),
      minutes: billingSummary.max_youtube_duration_seconds / 60,
    })
    : null;

  return (
    <AppShell tour={{ busy: hasSource || isLoading || upgradeReason !== null, onWorkflow: previewWorkflow, onEnd: endTour, onSettingsSection: openSettingsSection }}>
      <main className="mx-auto w-full max-w-6xl px-4 pb-20 pt-8 sm:px-8 md:pt-10">
        {billingSummary?.cancel_at && billingSummary.subscription_provider === "stripe" && (
          <SubscriptionCancelBanner
            cancelAt={billingSummary.cancel_at}
            onRestarted={() => updateBillingSummary({ cancel_at: null })}
            className="mb-8"
          />
        )}
        {upgradeState?.needsPayment && <PaymentFailedBanner className="mb-8" teamId={billingTeamId} />}

        <div className="animate-rise">
          <div className="border-b border-border/60 pb-6">
            <div className="mb-2 inline-flex items-center gap-1.5 rounded-full border border-brand/25 bg-brand/8 px-2.5 py-0.5 text-[11px] font-semibold text-brand">
              <Clapperboard className="size-3.5" aria-hidden />
              Clips-Cast-YT Workbench
            </div>
            <h1 suppressHydrationWarning className="font-display text-3xl font-bold tracking-tight sm:text-4xl">
              {greetingText(t, session.user.name)}
            </h1>
            <p className="mt-1.5 max-w-2xl text-sm text-muted-foreground">
              {t(`subtitleByWorkflow.${activeWorkflow}`)}
            </p>
          </div>

          {/* While the first clip is free, Agent offers the plans when it's ready; no upsell here. */}
          {upgradeState && billingSummary && !preview?.active && (billingTeamId
            ? <div className="mt-4"><TeamStatusNudge state={upgradeState} billing={billingSummary} teamRole={teamRole} /></div>
            : <div className="mt-4"><PlanStatusNudge state={upgradeState} onUpgrade={openUpgrade} /></div>)}

          <VideoDownloadStatus />

          {workflowsEnabled && (
            <section className="mt-6 animate-rise" aria-labelledby="what-to-make">
              <p id="what-to-make" className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("whatToMake")}</p>
              <WorkflowPicker value={activeWorkflow} onChange={chooseWorkflow} disabled={controlsDisabled} available={offeredWorkflows} labelId="what-to-make" />
              {sourceTooShort && sourceSeconds !== null && (
                <p role="status" className="mt-2 text-xs text-muted-foreground">
                  {t(`tooShort.${activeWorkflow}`, { duration: formatDuration(sourceSeconds) })}{" "}
                  <button type="button" onClick={() => chooseWorkflow("highlights")} className="font-medium text-foreground underline-offset-2 hover:underline">
                    {t("tooShort.useHighlights")}
                  </button>
                </p>
              )}
              {!sourceTooShort && partsProblem && <p role="status" className="mt-2 text-xs text-muted-foreground">{partsProblem}</p>}
            </section>
          )}

          <div className={cn("w-full", workflowsEnabled ? "mt-5" : "mt-7")}>
              <form
                data-tour="composer"
                noValidate
                onSubmit={handleSubmit}
                onDragOver={(event) => { event.preventDefault(); if (!controlsDisabled) setIsDragging(true); }}
                onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setIsDragging(false); }}
                onDrop={(event) => {
                  event.preventDefault();
                  setIsDragging(false);
                  if (!controlsDisabled) attachFileList(event.dataTransfer.files);
                }}
                className="space-y-5"
              >
                <input
                  id="video-upload"
                  type="file"
                  accept="video/*"
                  multiple
                  ref={fileInputRef}
                  aria-describedby="source-limits"
                  onChange={(event) => attachFileList(event.target.files)}
                  disabled={controlsDisabled}
                  className="hidden"
                />

                {/* Zone 1: Source Input Card */}
                <div
                  className={cn(
                    "relative rounded-2xl border border-border/80 bg-background/95 shadow-[0_2px_10px_rgb(0_0_0/0.04),0_14px_36px_-16px_rgb(0_0_0/0.12)] transition-[border-color,box-shadow] duration-200 focus-within:border-brand/50",
                    isDragging && "border-brand ring-4 ring-brand/15",
                  )}
                >
                  {isDragging && (
                    <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 rounded-2xl bg-background/95 text-sm font-medium">
                      <Upload className="size-6 text-brand" />{t("drop")}
                    </div>
                  )}

                  <div data-tour="composer-source" className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
                    {file ? (
                      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                        <div className="flex min-w-0 flex-1 items-center gap-3 rounded-xl bg-muted/60 p-2.5 pr-3">
                          <span className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-foreground text-background"><FileVideo className="size-5" /></span>
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-medium">{file.name}</p>
                            <p className="text-xs text-muted-foreground">
                              {t("readyToUpload", { size: formatBytes(file.size) })}
                              {extraFiles.length > 0 ? ` · +${extraFiles.length} queued` : ""}
                            </p>
                          </div>
                          <button type="button" onClick={() => attachFile(null, [])} disabled={isLoading} aria-label={t("removeFile")} className="rounded-md p-1 text-muted-foreground hover:bg-background hover:text-foreground">
                            <X className="size-4" />
                          </button>
                        </div>
                        {extraFiles.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 px-1">
                            {extraFiles.map((queued, qIdx) => (
                              <span key={`${queued.name}-${qIdx}`} className="inline-flex items-center gap-1 rounded-full border bg-muted/50 px-2 py-0.5 text-[11px] text-muted-foreground">
                                <span className="max-w-[140px] truncate">{queued.name}</span>
                                <button
                                  type="button"
                                  aria-label={`Remove queued file ${queued.name}`}
                                  onClick={() => setExtraFiles((curr) => curr.filter((_, i) => i !== qIdx))}
                                  className="hover:text-foreground"
                                >
                                  <X className="size-3" />
                                </button>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="flex min-w-0 flex-1 items-center gap-3 rounded-xl border border-border/60 bg-muted/30 px-3 py-1.5 focus-within:border-brand/50 focus-within:bg-background">
                        {youtubeThumbnailUrl ? (
                          // eslint-disable-next-line @next/next/no-img-element
                          <img src={youtubeThumbnailUrl} alt="" className="hidden h-10 w-[70px] shrink-0 rounded-lg object-cover sm:block" />
                        ) : (
                          <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-background text-muted-foreground shadow-2xs">
                            {urlSource ? <VideoSourceIcon source={urlSource} className="size-4 text-[10px]" aria-hidden /> : <Link2 className="size-4" aria-hidden />}
                          </span>
                        )}
                        <div className="min-w-0 flex-1">
                          <label htmlFor="youtube-url" className="sr-only">{t("youtubeUrl")}</label>
                          <input
                            id="youtube-url"
                            ref={urlInputRef}
                            type="url"
                            autoFocus
                            autoComplete="off"
                            placeholder={t("urlPlaceholder")}
                            aria-describedby="source-limits"
                            value={url}
                            onPaste={() => {
                              pastedIntoUrl.current = true;
                              requestAnimationFrame(() => { pastedIntoUrl.current = false; });
                            }}
                            onChange={(e) => changeUrl(e.target.value)}
                            onBlur={(e) => { rescueSource(e.target.value); }}
                            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void handleSubmit(); }}
                            disabled={controlsDisabled}
                            className="h-10 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground/80 disabled:cursor-not-allowed sm:text-base"
                          />
                        </div>
                      </div>
                    )}

                    <div className="flex shrink-0 items-center gap-2">
                      {!file && (
                        <Button
                          type="button"
                          variant="outline"
                          onClick={() => fileInputRef.current?.click()}
                          disabled={controlsDisabled}
                          aria-label={t("uploadFile")}
                          aria-describedby="source-limits"
                          className="h-11 gap-1.5 rounded-xl px-3.5 text-sm font-medium"
                        >
                          <Paperclip className="size-4" />
                          <span>{t("upload")}</span>
                        </Button>
                      )}
                      {instructionsOffered && (
                        <Button
                          type="button"
                          variant={instructions.trim().length > 0 || instructionsOpen ? "secondary" : "outline"}
                          data-tour="instructions"
                          onClick={toggleInstructions}
                          disabled={controlsDisabled}
                          aria-expanded={instructionsOpen}
                          aria-controls={instructionsOpen ? "workflow-instructions" : undefined}
                          aria-label={t("instructions.chip")}
                          title={t("instructions.chip")}
                          className="h-11 w-11 rounded-xl p-0"
                        >
                          <MessageSquareText className="size-4" />
                        </Button>
                      )}
                      <Button
                        type="submit"
                        data-tour="composer-generate"
                        aria-label={liveSubmitLabel ?? t(`generateByWorkflow.${activeWorkflow}`)}
                        title={liveSubmitLabel ?? undefined}
                        disabled={!hasSource || isLoading || lengthLoading || awaitingWorkflows || awaitingEditStyles || topicProblem !== null || instructionsTooLong || advancedProblem !== null}
                        className="h-11 gap-2 rounded-xl bg-brand px-5 text-sm font-semibold text-brand-foreground shadow-sm transition-[transform,background-color,box-shadow] duration-150 ease-out enabled:hover:-translate-y-px enabled:hover:shadow-md hover:bg-brand/90 active:scale-[0.96] disabled:bg-muted disabled:text-muted-foreground disabled:opacity-100"
                      >
                        {isLoading ? <Loader2 className="size-4 animate-spin" /> : <><span>Start</span><ArrowUp className="size-4" /></>}
                      </Button>
                    </div>
                  </div>

                  {liveOffer && liveChoice && (
                    <div ref={(node) => { livePanelRef.current = node; }} className="relative flex items-start gap-2 border-t border-border/50 px-4 py-3">
                      <span className="mt-1 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted"><span aria-hidden className="size-2 rounded-full bg-red-500" /></span>
                      <LiveStreamPanel
                        offer={liveOffer}
                        choice={liveChoice}
                        onChoiceChange={setLiveChoice}
                        onUpgrade={() => openUpgrade({ kind: "live" })}
                        upgrade={liveUpgrade}
                        pastBroadcastsUrl={liveChannelVideosUrl(url)}
                        busy={isLoading}
                      />
                    </div>
                  )}

                  {activeWorkflow === "topic" && (
                    <div className="relative flex items-start gap-2.5 border-t border-border/50 px-4 py-2.5">
                      <span className="mt-1 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"><Target className="size-4" aria-hidden /></span>
                      <div className="min-w-0 flex-1">
                        <label htmlFor="workflow-topic" className="sr-only">{t("topic.label")}</label>
                        <input
                          id="workflow-topic"
                          ref={topicInputRef}
                          type="text"
                          autoComplete="off"
                          maxLength={TOPIC_MAX_CHARS}
                          placeholder={t("topic.placeholder")}
                          value={topic}
                          onChange={(e) => setTopic(e.target.value)}
                          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void handleSubmit(); } }}
                          aria-invalid={showTopicIssue && topicProblem ? true : undefined}
                          aria-describedby={showTopicIssue && topicProblem ? "workflow-topic-issue" : undefined}
                          disabled={controlsDisabled}
                          className="h-10 w-full bg-transparent text-sm outline-none placeholder:text-muted-foreground/80 disabled:cursor-not-allowed sm:text-base"
                        />
                        {showTopicIssue && topicProblem && (
                          <p id="workflow-topic-issue" role="alert" className="pb-1 text-xs text-destructive">
                            {topicProblem === "TOPIC_TOO_LONG" ? t("workflowErrors.TOPIC_TOO_LONG") : t("topic.required")}
                          </p>
                        )}
                      </div>
                    </div>
                  )}

                  {instructionsOffered && instructionsOpen && (
                    <div className="relative flex items-start gap-2.5 border-t border-border/50 px-4 py-2.5">
                      <span className="mt-1 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground"><MessageSquareText className="size-4" aria-hidden /></span>
                      <div className="min-w-0 flex-1">
                        <Textarea
                          id="workflow-instructions"
                          ref={instructionsRef}
                          rows={1}
                          aria-label={t("instructions.chip")}
                          maxLength={INSTRUCTIONS_MAX_CHARS}
                          placeholder={t(`instructions.placeholder.${activeWorkflow}`)}
                          value={instructions}
                          onChange={(e) => setInstructions(e.target.value)}
                          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); void handleSubmit(); } }}
                          disabled={controlsDisabled}
                          className="min-h-10 resize-none rounded-none border-0 bg-transparent px-0 py-2 text-sm shadow-none focus-visible:ring-0 sm:text-base dark:bg-transparent"
                        />
                        {instructionsUsed >= INSTRUCTIONS_COUNTER_FROM && (
                          <p className={cn("pb-1 text-right text-xs tabular-nums", instructionsTooLong ? "text-destructive" : "text-muted-foreground")}>
                            {t("instructions.counter", { used: instructionsUsed, max: INSTRUCTIONS_MAX_CHARS })}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          setInstructions("");
                          setInstructionsOpen(false);
                          if (rescue?.kind === "moved") { setRescue(null); setSuggestion(null); }
                        }}
                        disabled={controlsDisabled}
                        aria-label={t("instructions.remove")}
                        className="mt-2 rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                      >
                        <X className="size-4" />
                      </button>
                    </div>
                  )}

                  {(rescue || suggestion?.workflow) && (
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-border/50 px-4 py-2.5 text-xs text-muted-foreground">
                      {rescue?.kind === "moved" && (
                        <span role="status">
                          {t("urlRescue.moved", { text: excerpt(rescue.text) })}{" "}
                          <button type="button" onClick={undoRescue} className="font-medium text-foreground underline-offset-2 hover:underline">{t("urlRescue.undo")}</button>
                        </span>
                      )}
                      {rescue?.kind === "notALink" && (
                        <>
                          <span role="status">{t("urlRescue.notALink")}</span>
                          <Chip onClick={moveToInstructions} disabled={controlsDisabled}>
                            <MessageSquareText className="size-3.5" />{t("urlRescue.moveToInstructions")}
                          </Chip>
                        </>
                      )}
                      {suggestion?.workflow && (
                        <Chip onClick={() => applySuggestion(suggestion)} disabled={controlsDisabled}>
                          <Sparkles className="size-3.5" />
                          {suggestion.workflow === "series" && suggestion.partCount
                            ? t("suggestWorkflow.seriesCount", { count: suggestion.partCount })
                            : suggestion.workflow === "topic" && suggestion.topic
                              ? t("suggestWorkflow.topic", { topic: excerpt(suggestion.topic, 40) })
                              : t(`suggestWorkflow.${suggestion.workflow}`)}
                        </Chip>
                      )}
                    </div>
                  )}

                  {hasSource && (
                    <div className="flex flex-wrap items-center gap-2 border-t border-border/50 px-4 py-2.5 text-xs">
                      <span className="inline-flex items-center gap-1.5 font-medium text-muted-foreground">
                        <Youtube className="size-3.5 text-red-500" aria-hidden />
                        YouTube Category
                      </span>
                      <select
                        aria-label="YouTube category"
                        value={youtubeCategoryId}
                        onChange={(e) => setYoutubeCategoryId(e.target.value)}
                        disabled={controlsDisabled}
                        className="h-7 rounded-full border border-border bg-background px-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <option value="">Choose category (optional)</option>
                        {youtubeCategories.map((cat) => (
                          <option key={cat.id} value={cat.id}>
                            {cat.title}
                          </option>
                        ))}
                      </select>
                      <select
                        aria-label="Video language"
                        value={youtubeLanguage}
                        onChange={(e) => setYoutubeLanguage(e.target.value)}
                        disabled={controlsDisabled}
                        className="h-7 rounded-full border border-border bg-background px-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                      >
                        <option value="">Language (auto)</option>
                        {YOUTUBE_LANGUAGES.map((lang) => (
                          <option key={lang.code} value={lang.code}>
                            {lang.label}
                          </option>
                        ))}
                      </select>
                      {selectedYoutubeCategory && (
                        <span className="text-[11px] text-emerald-700 dark:text-emerald-400">
                          Clips will schedule directly in {selectedYoutubeCategory.title}
                        </span>
                      )}
                    </div>
                  )}

                  {isLoading && (
                    <div className="flex items-center justify-between border-t border-border/50 px-4 py-2 text-xs text-muted-foreground">
                      <span role="status">{statusMessage || t("status.working")}</span>
                      <Loader2 className="size-3.5 animate-spin" />
                    </div>
                  )}
                </div>

                {/* Zone 2: Inline Studio Configuration Workbench */}
                <section aria-label={t("composerSettings.chip")} className="rounded-2xl border border-border/70 bg-background/80 p-4 shadow-2xs sm:p-5">
                  <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-border/50 pb-3">
                    <div className="flex items-center gap-2">
                      <SlidersHorizontal className="size-4 text-brand" aria-hidden />
                      <h2 className="font-display text-sm font-semibold leading-snug tracking-tight py-0.5">{t("composerSettings.chip")}</h2>
                      <span className="text-xs text-muted-foreground">· {settingsSummary}</span>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={controlsDisabled}
                      onClick={resetCreateSettings}
                      className="h-7 gap-1.5 rounded-lg px-2.5 text-xs text-muted-foreground hover:text-foreground"
                    >
                      {t("composerSettings.reset")}
                    </Button>
                  </div>

                  <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                    {/* Left Column: Duration, Clip Count / Parts, Framing, Edits & Output Tagging */}
                    <div className="flex flex-col gap-5 lg:col-span-5">
                      <div data-settings-section="length" className="space-y-3 rounded-xl border border-border/50 bg-muted/20 p-3.5">
                        <div>
                          <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">{lengthText("title")}</p>
                          <div role="radiogroup" aria-label={lengthText("title")} className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-2">
                            {CLIP_LENGTHS.map((length, index) => {
                              const fullLabel = lengthText(length);
                              const checked = selectedLength === length;
                              const { title, detail } = splitOptionLabel(
                                fullLabel,
                                length === "auto" ? t("clipLength.autoDetail") : undefined,
                              );
                              const selectLength = (target: ClipLength) => (usesWorkflowLength ? setWorkflowLength(target) : chooseClipLength(target));
                              return (
                                <button
                                  type="button"
                                  role="radio"
                                  aria-checked={checked}
                                  aria-label={fullLabel}
                                  disabled={controlsDisabled}
                                  key={length}
                                  onClick={() => selectLength(length)}
                                  onKeyDown={(event) => {
                                    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1 : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
                                    if (!step) return;
                                    event.preventDefault();
                                    const nextIdx = (index + step + CLIP_LENGTHS.length) % CLIP_LENGTHS.length;
                                    selectLength(CLIP_LENGTHS[nextIdx]);
                                    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIdx]?.focus();
                                  }}
                                  className={cn(
                                    "relative flex min-h-[60px] flex-col items-center justify-center rounded-xl border bg-background px-2.5 py-2 text-center transition-[color,background-color,border-color,box-shadow,transform] duration-150 ease-out hover:border-foreground/25 hover:bg-accent active:scale-[0.97] disabled:opacity-50",
                                    checked && "border-brand bg-brand/8 ring-1 ring-brand/40 shadow-2xs",
                                  )}
                                >
                                  {checked && (
                                    <Check className="absolute right-2 top-2 size-3.5 text-brand" aria-hidden />
                                  )}
                                  <span className="max-w-full truncate text-xs font-semibold leading-tight">
                                    {title}
                                  </span>
                                  {detail && (
                                    <span className="mt-1 max-w-full truncate text-[11px] leading-tight text-muted-foreground">
                                      {detail}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                          {!usesWorkflowLength && clipLengthSaveError && <p role="status" className="mt-2 text-xs text-destructive">{t("clipLength.saveError")}</p>}
                        </div>

                        {activeWorkflow === "highlights" && (
                          <div className="space-y-3 border-t border-border/50 pt-3">
                            <div className="flex items-center justify-between gap-2">
                              <p id="clip-count-label" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                                {t("clipCount.label")}
                              </p>
                              <span
                                data-testid="clip-count-value"
                                className="inline-flex min-w-[3.75rem] items-center justify-center rounded-lg bg-brand px-2.5 py-0.5 text-xs font-bold text-brand-foreground tabular-nums shadow-2xs"
                              >
                                {t("clipCount.short", { count: clipCount })}
                              </span>
                            </div>
                            <Slider
                              aria-labelledby="clip-count-label"
                              min={MIN_CLIP_COUNT}
                              max={MAX_CLIP_COUNT}
                              step={1}
                              value={[clipCount]}
                              disabled={controlsDisabled}
                              onValueChange={(values) => {
                                const next = values[0];
                                if (typeof next === "number" && Number.isFinite(next)) {
                                  setClipCount(Math.min(MAX_CLIP_COUNT, Math.max(MIN_CLIP_COUNT, Math.round(next))));
                                  setError(null);
                                }
                              }}
                              className="py-1"
                            />
                            <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground tabular-nums">
                              <span>{MIN_CLIP_COUNT}</span>
                              <span>5</span>
                              <span>10</span>
                              <span>{MAX_CLIP_COUNT}</span>
                            </div>
                          </div>
                        )}

                        {activeWorkflow === "series" && (
                          <div data-settings-section="parts" className="border-t border-border/50 pt-3">
                            <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("parts.title")}</p>
                            <div role="radiogroup" aria-label={t("parts.title")} className="grid grid-cols-4 gap-1.5">
                              {partOptions.map((option) => {
                                const checked = partCount === option;
                                const tooMany = typeof option === "number" && maxPartsThatFit !== null && option > maxPartsThatFit;
                                return (
                                  <button
                                    key={option}
                                    type="button"
                                    role="radio"
                                    aria-checked={checked}
                                    aria-label={option === "auto" ? t("parts.auto") : t("parts.count", { count: option })}
                                    disabled={controlsDisabled || tooMany}
                                    onClick={() => { setPartCount(option); setError(null); }}
                                    className={cn(
                                      "flex h-8 items-center justify-center rounded-lg border bg-background text-xs tabular-nums hover:bg-muted disabled:opacity-40",
                                      option === "auto" && "col-span-4 justify-between px-3",
                                      checked && "border-brand bg-brand/10 font-semibold text-foreground",
                                    )}
                                  >
                                    {option === "auto" ? <><span>{t("parts.auto")}</span>{checked && <Check className="size-3.5 text-brand" />}</> : option}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>

                      <div data-settings-section="framing" className="rounded-xl border border-border/50 bg-muted/20 p-3.5">
                        <p className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("framing")}</p>
                        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label={t("framing")}>
                          {FRAMING_IDS.map((id) => (
                            <button
                              key={id}
                              type="button"
                              role="radio"
                              aria-checked={outputFormat === id}
                              disabled={controlsDisabled}
                              onClick={() => setOutputFormat(id)}
                              className={cn(
                                "rounded-xl border bg-background p-2.5 text-left transition-colors hover:bg-accent disabled:opacity-50",
                                outputFormat === id && "border-brand bg-brand/8 ring-1 ring-brand/40",
                              )}
                            >
                              <FramingGlyph kind={id} />
                              <span className="mt-2 block text-xs font-semibold">{t(`framingOptions.${id}.label`)}</span>
                              <span className="block truncate text-[11px] text-muted-foreground">{t(`framingOptions.${id}.hint`)}</span>
                            </button>
                          ))}
                        </div>
                      </div>

                      {fxEnabled && editStylesInfo && (
                        <div data-settings-section="edits" className="rounded-xl border border-border/50 bg-muted/20 p-3.5">
                          <EditIntensity value={editStyle} onChange={setEditStyle} info={editStylesInfo} disabled={controlsDisabled}>
                            {brollAvailable && brollRow}
                          </EditIntensity>
                        </div>
                      )}

                      {brollAvailable && !brollInEdits && (
                        <div data-settings-section="broll" className="rounded-xl border border-border/50 bg-muted/20 p-3.5">
                          {brollRow}
                        </div>
                      )}

                      {workflowsEnabled && visibleAdvancedSchema.length > 0 && (
                        <div data-settings-section="advanced" className="rounded-xl border border-border/50 bg-muted/20 p-3.5">
                          <WorkflowAdvancedSettings
                            schema={visibleAdvancedSchema}
                            values={advancedValues}
                            onChange={(values) => setAdvancedByWorkflow((current) => ({ ...current, [activeWorkflow]: values }))}
                            disabled={controlsDisabled}
                          />
                        </div>
                      )}

                      <div className="flex flex-1 flex-col justify-between gap-4 rounded-xl border border-border/50 bg-muted/20 p-4">
                        <div className="space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                              <Youtube className="size-3.5 text-red-500" aria-hidden />
                              Output &amp; YouTube Tagging
                            </p>
                            <span className="text-[11px] text-muted-foreground">
                              Applied to generated clips
                            </span>
                          </div>
                          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2">
                            <div className="space-y-1.5">
                              <label htmlFor="home-yt-category" className="text-xs font-medium text-muted-foreground">
                                YouTube Category
                              </label>
                              <select
                                id="home-yt-category"
                                value={youtubeCategoryId}
                                onChange={(e) => setYoutubeCategoryId(e.target.value)}
                                disabled={controlsDisabled}
                                className="flex h-9 w-full rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <option value="">Auto / Choose later</option>
                                {youtubeCategories.map((cat) => (
                                  <option key={cat.id} value={cat.id}>
                                    {cat.title}
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div className="space-y-1.5">
                              <label htmlFor="home-yt-language" className="text-xs font-medium text-muted-foreground">
                                Video Language
                              </label>
                              <select
                                id="home-yt-language"
                                value={youtubeLanguage}
                                onChange={(e) => setYoutubeLanguage(e.target.value)}
                                disabled={controlsDisabled}
                                className="flex h-9 w-full rounded-lg border border-border bg-background px-2.5 text-xs font-medium text-foreground outline-none transition-colors hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                              >
                                <option value="">Auto-detect</option>
                                {YOUTUBE_LANGUAGES.map((lang) => (
                                  <option key={lang.code} value={lang.code}>
                                    {lang.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        </div>
                        {selectedYoutubeCategory && (
                          <div className="border-t border-border/50 pt-3">
                            <p className="text-[11px] text-emerald-700 dark:text-emerald-400">
                              Ready to publish under {selectedYoutubeCategory.title}
                            </p>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Right Column: Captions & Visual Customization */}
                    <div className="flex flex-col gap-5 lg:col-span-7">
                    <div data-settings-section="captions" className="space-y-3 rounded-xl border border-border/50 bg-muted/20 p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <p id="captions-toggle-label" className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("captions")}</p>
                        <div role="radiogroup" aria-labelledby="captions-toggle-label" className="inline-flex rounded-lg border bg-background p-0.5">
                          {[
                            { value: true, label: t("composerSettings.on"), Icon: Captions },
                            { value: false, label: t("composerSettings.off"), Icon: CaptionsOff },
                          ].map(({ value, label, Icon }) => {
                            const checked = addSubtitles === value;
                            return (
                              <button
                                key={String(value)}
                                type="button"
                                role="radio"
                                aria-checked={checked}
                                disabled={controlsDisabled}
                                onClick={() => setAddSubtitles(value)}
                                className={cn(
                                  "inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors",
                                  checked ? "bg-foreground text-background shadow-2xs" : "text-muted-foreground hover:text-foreground",
                                )}
                              >
                                <Icon className="size-3.5" aria-hidden />
                                <span>{label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className={cn("space-y-3 transition-opacity duration-200", !addSubtitles && "pointer-events-none opacity-45")} inert={!addSubtitles}>
                        <CaptionStyleTiles options={captionOptions} value={shownTemplate} onChange={setCaptionTemplate} disabled={controlsDisabled} />
                        {captionDescription && <p className="text-xs text-muted-foreground">{captionDescription}</p>}
                        <Disclosure label={t("customize")} count={customCount} open={customizeOpen ?? customized} onOpenChange={setCustomizeOpen} className="border-t border-border/50 pt-2">
                          <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_132px]">
                            <div className="min-w-0 space-y-3">
                              <div className="space-y-2">
                                <div className="flex items-center justify-between gap-2">
                                  <label className="text-sm">{t("font")}</label>
                                  <input ref={fontUploadInputRef} type="file" accept=".ttf,.otf" onChange={handleFontUpload} className="hidden" />
                                  <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" disabled={controlsDisabled || isUploadingFont} onClick={() => canUploadCustomFonts ? fontUploadInputRef.current?.click() : openUpgrade({ kind: "custom_fonts" })}>
                                    <Upload className="size-3" />{isUploadingFont ? t("status.uploadingFont") : t("uploadFont")}
                                  </Button>
                                </div>
                                {!canUploadCustomFonts && (
                                  <button type="button" onClick={() => openUpgrade({ kind: "custom_fonts" })} className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground">
                                    {t("customFontsPaid")}
                                  </button>
                                )}
                                {availableFonts.length > FONT_SEARCH_THRESHOLD && (
                                  <Input value={fontSearch} onChange={(e) => setFontSearch(e.target.value)} placeholder={t("searchFonts")} className="h-8" />
                                )}
                                <Select value={fontFamily ?? FONT_TEMPLATE_DEFAULT_VALUE} onValueChange={(value) => setFontFamily(value === FONT_TEMPLATE_DEFAULT_VALUE ? null : value)}>
                                  <SelectTrigger className="w-full"><SelectValue placeholder={t("templateDefault")} /></SelectTrigger>
                                  <SelectContent>
                                    <SelectItem value={FONT_TEMPLATE_DEFAULT_VALUE}>{t("templateDefault")}</SelectItem>
                                    {filteredFonts.map((font) => (
                                      <FontSelectOption key={font.name} font={font} />
                                    ))}
                                    {availableFonts.length > 0 && filteredFonts.length === 0 && <SelectItem value="__no_match__" disabled>{t("noFontMatch")}</SelectItem>}
                                  </SelectContent>
                                </Select>
                                {fontLoadError && <p className="text-xs text-amber-700 dark:text-amber-400">{fontLoadError}</p>}
                              </div>
                              <CaptionSizeControl value={fontSize} onChange={setFontSize} disabled={controlsDisabled} />
                              <div className="space-y-2">
                                <p className="text-sm">{t("color")}</p>
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <button type="button" onClick={() => setFontColor(null)} className={cn("h-7 rounded-full border px-2.5 text-xs", fontColor === null ? "border-foreground bg-foreground text-background" : "hover:bg-accent")}>{t("template")}</button>
                                  {COLOR_SWATCHES.map((color) => (
                                    <button key={color} type="button" onClick={() => setFontColor(color)} title={color} aria-label={t("captionColor", { color })}
                                      className={cn("size-7 rounded-full border-2 transition-transform hover:scale-110", fontColor === color ? "border-foreground" : "border-border")}
                                      style={{ backgroundColor: color }} />
                                  ))}
                                  <label className="relative size-7 cursor-pointer overflow-hidden rounded-full border-2 border-dashed border-border" title={t("customColor")}>
                                    <input type="color" value={fontColor ?? "#FFFFFF"} onChange={(e) => setFontColor(e.target.value)} className="absolute inset-0 cursor-pointer opacity-0" aria-label={t("customCaptionColor")} />
                                    <span className="absolute inset-1 rounded-full bg-[conic-gradient(red,yellow,lime,cyan,blue,magenta,red)]" />
                                  </label>
                                </div>
                              </div>
                              {customized && (
                                <button type="button" className="text-xs text-muted-foreground underline-offset-2 hover:underline" onClick={() => { setFontFamily(null); setFontSize(null); setFontColor(null); }}>
                                  {t("resetTemplate")}
                                </button>
                              )}
                            </div>
                            <div className="hidden sm:block">
                              {fxTemplateSelected && isFxTemplate(shownTemplate) ? (
                                <div className="overflow-hidden rounded-xl shadow-inner">
                                  <CaptionStyleCanvas template={shownTemplate} line={t("animatedCaptions.demoLine")} sticker={t("animatedCaptions.demoSticker")} />
                                </div>
                              ) : (
                                <CaptionPreview
                                  thumbnail={youtubeThumbnailUrl}
                                  template={shownTemplate}
                                  fontFamily={previewFontFamily}
                                  fontSize={previewFontSize}
                                  color={previewFontColor}
                                />
                              )}
                              <p className="mt-2 text-center text-[11px] text-muted-foreground">{t("livePreview")}</p>
                            </div>
                          </div>
                        </Disclosure>
                      </div>
                    </div>
                    </div>
                  </div>
                </section>
              </form>

          {liveClippingOn && billingSummary?.can_clip_live && !url.trim() && !file && (
            <p data-tour="live-hint" className="mt-3 flex items-center justify-center gap-1.5 text-center text-xs text-muted-foreground">
              <span aria-hidden className="relative inline-flex size-2 shrink-0 items-center justify-center">
                <span className="absolute inline-flex h-full w-full rounded-full bg-red-500 opacity-60 motion-safe:animate-ping" />
                <span className="relative inline-flex size-1.5 rounded-full bg-red-500" />
              </span>
              {t("liveHint")}
            </p>
          )}
          {agentLink && (
            <p className="mt-3 text-center text-xs text-muted-foreground">
              <Link href={agentLink} className="inline-flex items-center gap-1 underline-offset-2 hover:text-foreground hover:underline">
                <PebbleIcon className="size-3.5" />{t("askAgentInstead")}
              </Link>
            </p>
          )}
          {agentLocked && (
            <p className="mt-3 flex flex-wrap items-center justify-center gap-x-1.5 gap-y-1 text-center text-xs text-muted-foreground">
              {agentLocked.lapsed && <span>{t(agentLocked.reason === "trial_used" ? "agentTrialEnded" : "agentLapsed")}</span>}
              <button
                type="button"
                onClick={() => openUpgrade({ kind: "agent", trialUsed: agentLocked.reason === "trial_used" })}
                className="group inline-flex items-center gap-1.5 underline-offset-2 hover:text-foreground"
              >
                <PebbleIcon className="size-3.5" />
                <span className="group-hover:underline">{t(agentLocked.lapsed ? "agentBackWithCreator" : "askAgentInstead")}</span>
                <span className="rounded-full border border-brand/25 bg-brand/5 px-1.5 py-px text-[10px] font-medium leading-4 text-brand">{t("creatorTag")}</span>
              </button>
            </p>
          )}

          {isLoading && statusMessage && <p role="status" className="mt-3 text-center text-sm text-muted-foreground sm:hidden">{statusMessage}</p>}

          {resumed && resumeState && (
            <ResumeBanner
              state={resumeState}
              pending={resumed.pending}
              coversWhole={coversWholeVideo(resumed.pending, billingSummary)}
              onDismiss={() => setResumed(null)}
            />
          )}

          {rangeOffer && sourceRange && (
            <TooLongPanel
              ref={rangePanelRef}
              offer={rangeOffer}
              range={sourceRange}
              onRangeChange={setSourceRange}
              nextPlan={tooLongUpgradePlan}
              nextPlanMaxSeconds={nextPlanMaxSeconds}
              // Only an existing Stripe subscription changes plans with a prorated difference to show.
              showProratedPrice={Boolean(upgradeState?.isPaid && billingSummary?.subscription_provider === "stripe")}
              onUpgrade={async (nextPlan, priceShown) => {
                trackEvent("video_too_long_upgrade_clicked", {
                  plan: billingSummary?.plan ?? "unknown",
                  target_plan: nextPlan.id,
                  duration_minutes: Math.round(rangeOffer.durationSeconds / 60),
                  covers_whole_video: nextPlanMaxSeconds !== null && rangeOffer.durationSeconds <= nextPlanMaxSeconds,
                  price_shown: priceShown,
                });
                // Checkout comes back here with this link in the form, on the same billing period.
                savePendingGeneration({
                  url: file ? null : url.trim(),
                  fileName: file?.name ?? null,
                  durationSeconds: rangeOffer.durationSeconds,
                  live: false,
                  plan: nextPlan.id,
                });
                try {
                  await startUpgrade(nextPlan.id, "video_too_long", billingSummary?.billing_interval ?? "month", RESUME_RETURN_PATH);
                } catch (upgradeError) {
                  clearPendingGeneration();
                  throw upgradeError;
                }
              }}
              onSubmit={() => void handleSubmit()}
              onSubmitWhole={() => void handleSubmit(undefined, true)}
              onCancel={() => { setUrl(""); attachFile(null); }}
              busy={isLoading}
              problem={rangeProblem}
            />
          )}

          {lengthError && <LengthProblemAlert problem={lengthError} />}

          {error && (
            <Alert className="mt-4 border-red-200 bg-red-50 dark:border-red-900/60 dark:bg-red-950/40">
              <AlertCircle className="h-4 w-4 text-red-500" />
              <AlertDescription className="text-sm text-red-700 dark:text-red-300">{error}</AlertDescription>
            </Alert>
          )}

          <p id="source-limits" className="sr-only">
            {t("uploadLimits", { size: formatUploadLimit(uploadLimitBytes) })}{limitNote ? ` ${limitNote}` : ""}
          </p>
          </div>
        </div>

        <section className="mt-14 md:mt-16" aria-labelledby="recent-heading">
          <div className="mb-4 flex items-end justify-between border-b border-border/50 pb-3">
            <div>
              <h2 id="recent-heading" className="font-display text-lg font-bold tracking-tight">{t("recent")}</h2>
              <p className="text-xs text-muted-foreground">Latest rendered jobs ready to inspect or batch-schedule</p>
            </div>
            {recent && recent.length > 0 && (
              <Link href="/list" className="group flex items-center gap-1 text-sm font-medium text-brand hover:underline">
                {t("viewLibrary")}<ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
              </Link>
            )}
          </div>
          {recent === null ? (
            <DataFetchingLoader compact label="Fetching recent clips…" sublabel="Syncing latest renders…" />
          ) : recent.length === 0 ? (
            <div className="rounded-2xl border border-dashed p-10 text-center text-sm text-muted-foreground">
              {t("recentEmpty")}
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-x-4 gap-y-6 sm:grid-cols-3 lg:grid-cols-4">
              {recent.map((generation) => <GenerationCard key={generation.id} generation={generation} />)}
            </div>
          )}
        </section>
      </main>
      <AlertDialog open={largeWarningOpen} onOpenChange={setLargeWarningOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Large video detected</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">
                <p>
                  Processing this source may take substantial download, transcription, and disk resources.
                </p>
                <div className="rounded-xl border bg-muted/40 p-3 text-xs text-foreground space-y-1">
                  {(preflightInfo?.duration_seconds || sourceSeconds) && (
                    <p>
                      Duration: {Math.max(1, Math.round((preflightInfo?.duration_seconds ?? sourceSeconds ?? 0) / 60))} minute(s)
                    </p>
                  )}
                  {file ? (
                    <p>Confirmed upload size: {formatBytes(file.size)}</p>
                  ) : (
                    <p>
                      {preflightInfo?.size_is_estimated ? "Estimated" : "Confirmed"} download size:{" "}
                      {preflightInfo?.estimated_size_bytes
                        ? formatBytes(preflightInfo.estimated_size_bytes)
                        : "Unknown"}
                    </p>
                  )}
                  {preflightInfo?.quality && <p>Selected quality: {preflightInfo.quality}</p>}
                  {preflightInfo?.warnings?.messages?.map((msg, i) => (
                    <p key={i} className="text-amber-700 dark:text-amber-300">{msg}</p>
                  ))}
                </div>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel onClick={() => setLargeWarningOpen(false)}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                warningConfirmedRef.current = true;
                setLargeWarningOpen(false);
                void handleSubmit();
              }}
            >
              Continue anyway
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <UpgradeDialog
        open={upgradeReason !== null}
        onOpenChange={(open) => { if (!open) setUpgradeReason(null); }}
        reason={upgradeReason ?? lastUpgradeReason}
        billing={billingSummary}
        source="home"
        // From a live link: checkout comes back here with the link, like the live panel's own button.
        returnTo={(upgradeReason ?? lastUpgradeReason).kind === "live" && url.trim() ? RESUME_RETURN_PATH : undefined}
        onCheckoutStart={(plan) => {
          if ((upgradeReason ?? lastUpgradeReason).kind !== "live" || !url.trim()) return;
          savePendingGeneration({ url: url.trim(), fileName: null, durationSeconds: null, live: true, plan });
        }}
        onCheckoutFailed={clearPendingGeneration}
      />
    </AppShell>
  );
}

/** Shown when a source is over the plan's per-video limit: pick a part of it to clip, or compare plans. */
function TooLongPanel({ ref, offer, range, onRangeChange, nextPlan, nextPlanMaxSeconds, showProratedPrice, onUpgrade, onSubmit, onSubmitWhole, onCancel, busy, problem }: {
  ref: React.Ref<HTMLElement>;
  offer: { durationSeconds: number; maxSeconds: number; minSeconds: number; partsOffer?: PartsOffer };
  range: SourceRange;
  onRangeChange: (range: SourceRange) => void;
  nextPlan: PublicBillingPlan | null;
  /** The next plan's per-video cap in seconds, as the server states it. */
  nextPlanMaxSeconds: number | null;
  /** Ask Stripe what the plan change costs for the rest of this billing period. */
  showProratedPrice: boolean;
  onUpgrade: (plan: PublicBillingPlan, priceShown: boolean) => Promise<void>;
  onSubmit: () => void;
  /** Clip the whole video in parts (only offered when `offer.partsOffer.allowed`). */
  onSubmitWhole: () => void;
  onCancel: () => void;
  busy: boolean;
  problem: string | null;
}) {
  const t = useTranslations("home.tooLongPanel");
  const plans = useBillingPlanText();
  const locale = useLocale();
  const headingId = useId();
  const [upgrading, setUpgrading] = useState(false);
  const [upgradeFailed, setUpgradeFailed] = useState(false);
  const prorated = useProratedUpgradePrice(nextPlan && showProratedPrice ? nextPlan.id : null);
  const upgrade = async (plan: PublicBillingPlan) => {
    setUpgrading(true);
    setUpgradeFailed(false);
    try {
      await onUpgrade(plan, prorated !== null);
    } catch {
      setUpgradeFailed(true);
      setUpgrading(false);
    }
  };
  const nextMinutes = nextPlanMaxSeconds !== null ? Math.round(nextPlanMaxSeconds / 60) : nextPlan?.youtubeMaxMinutes ?? 0;
  // The next plan takes this whole video: say so, it's the reason to upgrade.
  const coversWhole = Boolean(nextPlan && nextPlanMaxSeconds !== null && offer.durationSeconds <= nextPlanMaxSeconds);
  const values = {
    runtime: plans.formatRuntime(offer.durationSeconds),
    minutes: Math.round(offer.maxSeconds / 60),
    plan: nextPlan ? plans.planName(nextPlan.id) : "",
    nextMinutes,
  };
  const price = prorated ? formatMoney(prorated.prorated_amount, prorated.currency, locale) : null;
  const parts = offer.partsOffer;
  const partsValues = parts ? {
    runtime: values.runtime,
    parts: parts.parts,
    partMinutes: Math.round(parts.partSeconds / 60),
    totalMinutes: parts.minutes,
    plan: plans.planName("scale"),
  } : null;
  return (
    <section ref={ref} aria-labelledby={headingId} data-testid="source-range-panel" className="mt-4 rounded-2xl border bg-background p-4 shadow-sm sm:p-5">
      <h2 id={headingId} className="font-display text-base font-bold tracking-tight">{t("title", values)}</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {nextPlan ? t(coversWhole ? "bodyUpgradeWhole" : "bodyUpgrade", values) : t("body", values)}
        {parts && partsValues && !parts.allowed && nextPlan?.id === "scale" && ` ${t("wholeOnCreator", partsValues)}`}
      </p>
      {parts?.allowed && partsValues && (
        <div data-testid="whole-video-parts" className="mt-4 flex flex-col gap-3 rounded-xl border bg-muted/30 p-3 sm:flex-row sm:items-center">
          <div className="min-w-0 text-sm">
            <p className="font-medium">{t("wholeTitle", partsValues)}</p>
            <p className="mt-0.5 text-muted-foreground">{t("wholeBody", partsValues)}</p>
          </div>
          <Button type="button" variant="outline" onClick={onSubmitWhole} disabled={busy} className="h-auto min-h-9 shrink-0 whitespace-normal py-2 sm:ml-auto">
            {busy ? <Loader2 className="size-4 animate-spin" /> : null}
            {t("wholeSubmit", partsValues)}
          </Button>
        </div>
      )}
      <SourceRangePicker
        className="mt-4"
        durationSeconds={offer.durationSeconds}
        maxSeconds={offer.maxSeconds}
        minSeconds={offer.minSeconds}
        value={range}
        onChange={onRangeChange}
        disabled={busy}
      />
      <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={busy} className="sm:mr-auto">{t("cancel")}</Button>
        {nextPlan && (
          <Button type="button" variant="outline" onClick={() => void upgrade(nextPlan)} disabled={busy || upgrading} className="h-auto min-h-9 whitespace-normal py-2 text-center" data-testid="too-long-upgrade">
            {upgrading ? <Loader2 className="size-4 animate-spin" /> : <Sparkles className="size-4" />}
            {coversWhole
              ? t("upgradeWhole", { plan: plans.planName(nextPlan.id), runtime: values.runtime })
              : t("upgradeTo", { plan: plans.planName(nextPlan.id), minutes: nextMinutes })}
          </Button>
        )}
        <Button type="button" onClick={onSubmit} disabled={busy || problem !== null} className="bg-brand text-brand-foreground hover:bg-brand/90">
          {busy ? <Loader2 className="size-4 animate-spin" /> : null}
          {t("submit")}
        </Button>
      </div>
      {nextPlan && price && (
        <p data-testid="too-long-prorated" className="mt-2 text-right text-xs text-muted-foreground">
          {t("prorated", { amount: price, plan: plans.planName(nextPlan.id) })}
        </p>
      )}
      {upgradeFailed && <p role="alert" className="mt-2 text-right text-xs text-red-600 dark:text-red-400">{t("checkoutFailed")}</p>}
    </section>
  );
}

/** A link that can't be clipped as it is, and what to do instead. */
function LengthProblemAlert({ problem }: { problem: LengthProblem }) {
  const t = useTranslations("home.lengthErrors");
  const platform = "platform" in problem && problem.platform ? problem.platform : t("thePlatform");
  const key = problem.kind === "live"
    ? problem.videosUrl ? "liveChannel" : problem.upcoming ? "upcoming" : "live"
    : problem.kind;
  return (
    <Alert role="alert" data-testid="length-error" data-kind={key} className="mt-4">
      <AlertCircle className="h-4 w-4" />
      <AlertDescription className="text-sm">
        <p className="font-medium text-foreground">
          {problem.kind === "tooLongNoRange" ? t("tooLongNoRange.title", { minutes: problem.minutes }) : t(`${key}.title`, { platform })}
        </p>
        <p className="mt-1 text-muted-foreground">{t(`${key}.body`, { platform })}</p>
        {problem.kind === "live" && problem.videosUrl && (
          <a
            href={problem.videosUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-2 inline-flex items-center gap-1 font-medium text-foreground underline-offset-4 hover:underline"
          >
            {t("liveChannel.open", { platform })} <ArrowRight className="size-3.5" />
          </a>
        )}
      </AlertDescription>
    </Alert>
  );
}

/** Back from checkout with the link that sent them there: waiting for the plan, then ready to clip it whole. */
function ResumeBanner({ state, pending, coversWhole, onDismiss }: {
  state: "waiting" | "ready" | "pending";
  pending: PendingGeneration;
  /** The plan now takes the whole video; otherwise the part picker below takes over. */
  coversWhole: boolean;
  onDismiss: () => void;
}) {
  const t = useTranslations("home.resume");
  const plans = useBillingPlanText();
  const values = {
    plan: plans.planName(pending.plan),
    runtime: pending.durationSeconds ? plans.formatRuntime(pending.durationSeconds) : "",
    file: pending.fileName ?? "",
  };
  const body = state === "ready"
    ? pending.live ? t("readyLive", values)
      : pending.url ? (coversWhole && pending.durationSeconds ? t("readyLink", values) : t("readyLinkNoRuntime", values)) : t("readyUpload", values)
    : state === "waiting" ? t("waitingBody", values) : t("pendingBody", values);
  return (
    <div role="status" data-testid="resume-banner" data-state={state} className="mt-4 flex items-start gap-3 rounded-2xl border bg-background p-4 shadow-sm">
      {state === "waiting"
        ? <Loader2 className="mt-0.5 size-4 shrink-0 animate-spin text-muted-foreground" />
        : <Check className="mt-0.5 size-4 shrink-0 text-brand" />}
      <div className="min-w-0 flex-1 text-sm">
        <p className="font-medium">{state === "ready" ? t("readyTitle", values) : state === "waiting" ? t("waitingTitle", values) : t("pendingTitle", values)}</p>
        <p className="mt-0.5 text-muted-foreground">{body}</p>
      </div>
      <button type="button" onClick={onDismiss} className="rounded-md p-1 text-muted-foreground hover:bg-accent hover:text-foreground" aria-label={t("dismiss")}>
        <X className="size-4" />
      </button>
    </div>
  );
}

/** Ties a detail row to the source above it, like a branch: down from the source icon, then across to this row's icon. */
function SourceBranch({ continues = false }: { continues?: boolean }) {
  return (
    <span aria-hidden className="pointer-events-none absolute inset-y-0 left-[2.125rem] sm:left-[2.375rem]">
      {continues && <span className="absolute inset-y-0 left-0 w-px bg-border" />}
      <span className="absolute -top-3 left-0 h-[2.125rem] w-[1.375rem] rounded-bl-lg border-b border-l border-border" />
    </span>
  );
}

function Chip({ active, className, children, ...props }: React.ComponentProps<"button"> & { active?: boolean }) {
  return (
    <button
      type="button"
      className={cn(
        "inline-flex h-8 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium text-foreground/80 transition-[color,background-color,border-color,transform] duration-150 ease-out hover:bg-accent hover:text-foreground active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 data-[state=open]:bg-accent",
        active && "border-foreground/30 bg-accent text-foreground",
        className,
      )}
      {...props}
    >
      {children}
    </button>
  );
}

function CaptionPreview({ thumbnail, template, fontFamily, fontSize, color }: { thumbnail: string | null; template: string; fontFamily: string; fontSize: number; color: string }) {
  const t = useTranslations("home");
  const bg = thumbnail || getCaptionBgUrl(template);
  return (
    <div className="relative mx-auto aspect-[9/16] w-full overflow-hidden rounded-xl bg-stone-900 shadow-inner">
      <div className="absolute inset-0 bg-cover bg-center" style={{ backgroundImage: `url(${bg})` }} />
      <div className="absolute inset-0 bg-gradient-to-b from-black/40 via-transparent to-black/60" />
      <p className="absolute inset-x-2 top-[10%] text-center text-[10px] font-bold leading-tight text-white drop-shadow">{t("previewHook")}</p>
      <p
        className="absolute inset-x-2 top-[72%] text-center font-bold leading-snug"
        style={{
          color,
          fontFamily: `'${fontFamily}', system-ui, sans-serif`,
          fontSize: `${Math.max(Math.min(fontSize * 0.5, 18), 10)}px`,
          textShadow: "0 2px 6px rgba(0,0,0,0.8), 0 0 2px rgba(0,0,0,0.9)",
        }}
      >
        {t("previewCaptions")}
      </p>
    </div>
  );
}

function FramingGlyph({ kind }: { kind: OutputFormat }) {
  return (
    <span className="flex h-12 items-center justify-center rounded-lg bg-muted" aria-hidden>
      {kind === "original" ? (
        <span className="h-6 w-10 rounded-[3px] border-2 border-foreground/70" />
      ) : kind === "vertical_fit" ? (
        <span className="flex h-9 w-5 items-center rounded-[3px] border-2 border-foreground/70"><span className="h-3 w-full bg-foreground/30" /></span>
      ) : kind === "vertical_split" ? (
        <span className="flex h-9 w-5 flex-col gap-0.5 rounded-[3px] border-2 border-foreground/70 p-0.5"><span className="flex-1 rounded-[1px] bg-foreground/30" /><span className="flex-1 rounded-[1px] bg-foreground/30" /></span>
      ) : kind === "vertical_podcast" ? (
        <span className="relative flex h-9 w-5 flex-col justify-between rounded-[3px] border-2 border-foreground/70 p-0.5">
          <span className="flex flex-1 items-center justify-center rounded-[1px] bg-brand/25">
            <span className="size-1.5 rounded-full bg-brand" />
          </span>
          <span className="mt-0.5 h-2 rounded-[1px] bg-foreground/25" />
        </span>
      ) : (
        <span className="relative flex h-9 w-5 items-center justify-center rounded-[3px] border-2 border-foreground/70">
          <span className={cn("size-2 rounded-full bg-brand", kind === "vertical_pan" && "motion-safe:animate-[pulse_1.4s_ease-in-out_infinite]")} />
        </span>
      )}
    </span>
  );
}

function PlanStatusNudge({
  state,
  onUpgrade,
}: {
  state: NonNullable<ReturnType<typeof getUpgradeState>>;
  onUpgrade: (reason: UpgradeReason) => void;
}) {
  const t = useTranslations("home");
  const tCommon = useTranslations("common");
  const { formatMinutes } = useBillingPlanText();
  const { nextPlan, resetsOn } = state;
  const refreshes = resetsOn ? t("nudge.refreshesOn", { date: resetsOn }) : t("nudge.refreshesNext");
  const nextPlanName = nextPlan ? tCommon(`plans.${billingPlanMessageKey(nextPlan.id)}`) : "";

  if (state.needsPayment) return null;

  if (!state.isPaid) {
    const entry = getPublicBillingPlans()[0];
    return (
      <StartPlanCard
        description={entry ? t("nudge.startDescription", { price: `$${entry.priceMonthly}`, length: formatMinutes(entry.minuteLimit) }) : undefined}
        onStart={() => onUpgrade({ kind: "start" })}
      />
    );
  }

  if (state.atLimit) {
    return (
      <UpgradeNudge
        className="mt-6"
        title={state.limit ? t("nudge.limitTitle", { length: formatMinutes(state.limit) }) : t("nudge.limitTitleAll")}
        description={nextPlan ? t("nudge.limitWithPlan", { refreshes, plan: nextPlanName, limit: formatMinutes(nextPlan.minuteLimit) }) : state.managedByAppStore ? t("nudge.limitAppStore", { refreshes }) : refreshes}
        action={nextPlan ? t("nudge.getPlan", { plan: nextPlanName }) : undefined}
        onAction={nextPlan ? () => onUpgrade({ kind: "limit" }) : undefined}
      />
    );
  }

  if (state.nearLimit && state.remaining !== null) {
    return (
      <UpgradeNudge
        className="mt-6"
        title={t("nudge.remaining", { count: state.remaining })}
        description={nextPlan ? t("nudge.nearWithPlan", { refreshes, plan: nextPlanName, limit: formatMinutes(nextPlan.minuteLimit) }) : refreshes}
        action={nextPlan ? t("nudge.upgrade") : undefined}
        onAction={nextPlan ? () => onUpgrade({ kind: "explore" }) : undefined}
      />
    );
  }

  return null;
}

/**
 * The same row in a team workspace, where the plan is the team's: the owner is sent to
 * team settings, everyone else is told who can help. No solo plan is offered here.
 */
function TeamStatusNudge({
  state,
  billing,
  teamRole,
}: {
  state: NonNullable<ReturnType<typeof getUpgradeState>>;
  billing: BillingSummary;
  teamRole: TeamRole | null;
}) {
  const t = useTranslations("home");
  const tCommon = useTranslations("common");
  const router = useRouter();
  const { formatMinutes } = useBillingPlanText();
  const refreshes = state.resetsOn ? t("nudge.refreshesOn", { date: state.resetsOn }) : t("nudge.refreshesNext");
  // Only the owner starts the plan or adds seats. Until the role has loaded, keep the link.
  const ownerAction = teamRole === null || teamRole === "owner" ? () => router.push("/settings/team") : undefined;

  if (state.needsPayment) return null;

  if (!state.isPaid) {
    return (
      <UpgradeNudge
        className="mt-6"
        title={t("nudge.teamStartTitle", { team: billing.team_name || tCommon("plans.team") })}
        description={ownerAction ? t("nudge.teamStartOwner") : t("nudge.teamStartMember")}
        action={ownerAction ? t("nudge.teamSettings") : undefined}
        onAction={ownerAction}
      />
    );
  }

  const allowance = workspaceAllowance(billing);
  if (allowance.paused) {
    return <UpgradeNudge className="mt-6" title={t("nudge.memberPausedTitle")} description={t("nudge.memberPausedBody")} />;
  }

  if (state.atLimit) {
    return (
      <UpgradeNudge
        className="mt-6"
        title={state.limit ? t("nudge.limitTitle", { length: formatMinutes(state.limit) }) : t("nudge.limitTitleAll")}
        description={ownerAction ? t("nudge.teamLimitOwner", { refreshes }) : t("nudge.teamLimitMember", { refreshes })}
        action={ownerAction ? t("nudge.manageSeats") : undefined}
        onAction={ownerAction}
      />
    );
  }

  if (billing.member_limit_reached && allowance.memberLimit !== null) {
    return (
      <UpgradeNudge
        className="mt-6"
        title={t("nudge.memberLimitTitle", { limit: allowance.memberLimit })}
        description={t("nudge.memberLimitBody", { refreshes })}
      />
    );
  }

  if (allowance.low && allowance.left !== null && allowance.left > 0) {
    return (
      <UpgradeNudge
        className="mt-6"
        title={t("nudge.remaining", { count: allowance.left })}
        description={allowance.binding === "member" && allowance.memberLimit !== null ? t("nudge.memberNearBody", { refreshes, limit: allowance.memberLimit }) : refreshes}
      />
    );
  }

  return null;
}

const START_PERKS = ["ai", "captions", "formats"] as const;
const START_MEDIA = { poster: "/billing/start-plan.webp", webm: "/billing/start-plan.webm", mp4: "/billing/start-plan.mp4" };

/** The rendered loop; reduced motion keeps the poster still. */
function StartPlanVideo({ className }: { className?: string }) {
  return (
    <video
      className={className}
      poster={START_MEDIA.poster}
      autoPlay
      loop
      muted
      playsInline
      preload="metadata"
      aria-hidden
      ref={(node) => { if (node && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) node.pause(); }}
    >
      <source src={START_MEDIA.webm} type="video/webm" />
      <source src={START_MEDIA.mp4} type="video/mp4" />
    </video>
  );
}

/** What a free account sees above the composer: what a plan gets them, and the way in. */
function StartPlanCard({ description, onStart }: { description?: string; onStart: () => void }) {
  const t = useTranslations("home");
  return (
    <div className="relative isolate mt-6">
      {/* The render's colours glow out around the card's edge and drift. */}
      <div
        aria-hidden
        className="pointer-events-none absolute -inset-0.5 -z-10 rounded-[1.1rem] bg-[linear-gradient(100deg,#ff5200,#ff0552,#7305ff,#0052ff,#00d98c,#7305ff,#ff5200)] bg-[length:300%_100%] opacity-60 blur-xl animate-[start-plan-glow_9s_ease-in-out_infinite_alternate] motion-reduce:animate-none dark:opacity-45"
      />
      <section data-testid="start-plan-card" className="relative overflow-hidden rounded-2xl bg-[#08060c] text-white ring-1 ring-white/10">
        {/* The render fades into the card: no edge between picture and text. */}
        <div className="relative h-44 [mask-image:linear-gradient(to_bottom,black_55%,transparent)] sm:absolute sm:inset-y-0 sm:left-0 sm:h-auto sm:w-[19rem] sm:[mask-image:linear-gradient(to_right,black_50%,transparent)]">
          <StartPlanVideo className="absolute inset-0 size-full object-cover" />
        </div>
        <div aria-hidden className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,rgba(115,5,255,0.22),transparent_55%)]" />
        <div className="relative min-w-0 p-5 pt-1 sm:py-6 sm:pl-[16.5rem] sm:pr-6">
          <h2 className="font-display text-xl font-bold tracking-tight">{t("nudge.startTitle")}</h2>
          {description && <p className="mt-1 text-sm text-white/65">{description}</p>}
          <ul className="mt-4 space-y-1.5">
            {START_PERKS.map((perk) => (
              <li key={perk} className="flex items-start gap-2 text-sm text-white/90">
                <Check className="mt-0.5 size-3.5 shrink-0 text-brand" strokeWidth={2.5} />
                {t(`nudge.startPerks.${perk}`)}
              </li>
            ))}
          </ul>
          <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2">
            <Button type="button" onClick={onStart} className="rounded-full bg-white px-5 text-black hover:bg-white/90">
              {t("nudge.startAction")}
              <ArrowRight className="size-4" />
            </Button>
            <span className="text-xs text-white/50">{t("nudge.startFootnote")}</span>
          </div>
        </div>
      </section>
    </div>
  );
}

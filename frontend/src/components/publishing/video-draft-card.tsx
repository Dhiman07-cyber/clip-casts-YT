"use client";

import { useRef, useState } from "react";
import {
  AlertTriangle,
  CalendarClock,
  Captions,
  Check,
  ChevronDown,
  ChevronUp,
  FileText,
  Film,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";

import { ClipCover } from "@/components/app/clip-cover";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { clipFileUrl } from "@/lib/agent";
import { cn } from "@/lib/utils";
import {
  YOUTUBE_LANGUAGES,
  buildSrtFromTranscript,
  type ReadyClip,
  type YoutubeCategory,
  type YoutubeChannel,
  type YoutubePublishMode,
} from "@/lib/youtube-publishing";

export interface VideoDraftItem {
  key: string;
  kind: "clip" | "upload";
  clip?: ReadyClip;
  uploadUrl?: string;
  sourceTitle: string;
  duration: number;
  title: string;
  description: string;
  tags: string;
  categoryId: string;
  language: string;
  channelIds: string[];
  includeSubtitles: boolean;
  subtitleContent: string;
  subtitleLanguage: string;
  subtitleName: string;
  paidPromotion: boolean | null;
  containsSyntheticMedia: boolean | null;
  madeForKids: boolean | null;
  customScheduledAt: string;
}

export function channelSupportsCaptions(channel: YoutubeChannel): boolean {
  if (typeof channel.has_caption_scope === "boolean") {
    return channel.has_caption_scope;
  }
  const scopes = channel.scopes || "";
  return (
    scopes.includes("youtube.force-ssl") ||
    scopes.includes("auth/youtube ") ||
    scopes.endsWith("auth/youtube") ||
    scopes.includes("youtubepartner")
  );
}

function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

export function VideoDraftCard({
  item,
  index,
  channels,
  categories,
  publishMode,
  estimatedSlotByChannel,
  onChange,
  onRemove,
}: {
  item: VideoDraftItem;
  index: number;
  channels: YoutubeChannel[];
  categories: YoutubeCategory[];
  publishMode: YoutubePublishMode;
  estimatedSlotByChannel: Record<string, string>;
  onChange: (patch: Partial<VideoDraftItem>) => void;
  onRemove: () => void;
}) {
  const subtitleInputRef = useRef<HTMLInputElement | null>(null);
  const [showSubtitleEditor, setShowSubtitleEditor] = useState(false);
  const [showAdvancedFields, setShowAdvancedFields] = useState(false);

  const toggleChannel = (accountId: string) => {
    const exists = item.channelIds.includes(accountId);
    onChange({
      channelIds: exists
        ? item.channelIds.filter((id) => id !== accountId)
        : [...item.channelIds, accountId],
    });
  };

  const handleSubtitleFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) return;
    const text = await file.text();
    onChange({
      includeSubtitles: true,
      subtitleContent: text,
      subtitleName: file.name.replace(/\.(srt|vtt|sbv)$/i, "").slice(0, 100) || "Subtitles",
    });
    setShowSubtitleEditor(true);
  };

  const handleToggleSubtitles = (enabled: boolean) => {
    if (enabled && !item.subtitleContent.trim() && item.clip?.text) {
      onChange({
        includeSubtitles: true,
        subtitleContent: buildSrtFromTranscript(item.clip.text, item.duration),
        subtitleLanguage: item.subtitleLanguage || item.language || "en",
      });
    } else {
      onChange({ includeSubtitles: enabled });
    }
  };

  const assignedChannels = channels.filter((c) => item.channelIds.includes(c.id));
  const missingCaptionScope =
    item.includeSubtitles &&
    assignedChannels.some((c) => !channelSupportsCaptions(c));

  const titleId = `draft-title-${index}`;
  const descId = `draft-desc-${index}`;
  const catId = `draft-cat-${index}`;
  const langId = `draft-lang-${index}`;
  const tagsId = `draft-tags-${index}`;
  const subSwitchId = `draft-sub-${index}`;
  const subLangId = `draft-sub-lang-${index}`;
  const subTextId = `draft-sub-text-${index}`;
  const customTimeId = `draft-time-${index}`;

  return (
    <article className="rounded-2xl border border-border/70 bg-card/90 p-4 shadow-2xs sm:p-5 transition-colors hover:border-brand/30">
      {/* Header row */}
      <div className="flex items-start gap-3">
        <div className="h-16 w-12 shrink-0 overflow-hidden rounded-lg border bg-muted">
          {item.clip?.task_id ? (
            <ClipCover src={clipFileUrl(item.clip.task_id, item.clip.id)} className="h-full w-full" />
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <Film className="size-4 text-muted-foreground" aria-hidden />
            </div>
          )}
        </div>

        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="text-[11px]">
              {item.kind === "upload" ? "Uploaded Video" : "Generated Clip"}
            </Badge>
            {item.duration > 0 && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {formatDuration(item.duration)}
              </span>
            )}
            {item.clip?.youtube_category_name && (
              <Badge variant="secondary" className="text-[11px]">
                Pre-set: {item.clip.youtube_category_name}
              </Badge>
            )}
          </div>
          <p className="truncate text-xs text-muted-foreground">{item.sourceTitle}</p>
        </div>

        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="size-9 shrink-0 text-muted-foreground hover:text-destructive"
          aria-label={`Remove ${item.title || item.sourceTitle}`}
          onClick={onRemove}
        >
          <Trash2 className="size-4" />
        </Button>
      </div>

      {/* Editable Title + Description */}
      <div className="mt-4 grid gap-3">
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={titleId} className="text-xs font-medium">
              Video Title <span aria-hidden="true">*</span>
            </Label>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {item.title.length}/100
            </span>
          </div>
          <Input
            id={titleId}
            value={item.title}
            onChange={(e) => onChange({ title: e.target.value })}
            maxLength={100}
            placeholder="Enter YouTube title"
            required
          />
        </div>

        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor={descId} className="text-xs font-medium">
              Description
            </Label>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              {item.description.length}/5000
            </span>
          </div>
          <Textarea
            id={descId}
            value={item.description}
            onChange={(e) => onChange({ description: e.target.value })}
            rows={2}
            maxLength={5000}
            placeholder="Add description, links, or #Shorts…"
            className="min-h-[64px] resize-y"
          />
        </div>
      </div>

      {/* Channel Assignment Pills */}
      <div className="mt-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-muted-foreground">
            Publish to Channel(s)
          </span>
          {item.channelIds.length === 0 && (
            <span className="text-xs text-amber-700 dark:text-amber-400">
              Select at least 1 channel
            </span>
          )}
        </div>

        <div className="flex flex-wrap gap-2">
          {channels.map((ch) => {
            const selected = item.channelIds.includes(ch.id);
            const slotLabel = estimatedSlotByChannel[ch.id];
            return (
              <button
                key={ch.id}
                type="button"
                aria-pressed={selected}
                onClick={() => toggleChannel(ch.id)}
                className={cn(
                  "inline-flex min-h-9 items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "border-brand bg-brand text-brand-foreground shadow-xs"
                    : "bg-background hover:border-brand/40 hover:bg-brand/5",
                )}
              >
                <Avatar className="size-4">
                  <AvatarImage src={ch.thumbnail_url ?? undefined} alt="" />
                  <AvatarFallback className="text-[9px]">
                    {(ch.channel_title || "YT").slice(0, 2).toUpperCase()}
                  </AvatarFallback>
                </Avatar>
                <span>{ch.channel_title || ch.channel_id}</span>
                {selected && publishMode === "scheduled" && slotLabel && (
                  <span className="rounded-full bg-background/15 px-1.5 py-0.5 text-[10px] tabular-nums opacity-90">
                    {slotLabel}
                  </span>
                )}
                {selected && <Check className="size-3.5 shrink-0" aria-hidden />}
              </button>
            );
          })}
        </div>
      </div>

      {/* Category, Language & Subtitles row */}
      <div className="mt-4 grid gap-3 border-t pt-4 sm:grid-cols-2 lg:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor={catId} className="text-xs font-medium">
            YouTube Category
          </Label>
          <select
            id={catId}
            value={item.categoryId}
            onChange={(e) => onChange({ categoryId: e.target.value })}
            className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
          >
            <option value="">Channel Default</option>
            {categories.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {cat.title}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <Label htmlFor={langId} className="text-xs font-medium">
            Video Language
          </Label>
          <select
            id={langId}
            value={item.language}
            onChange={(e) => onChange({ language: e.target.value })}
            className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
          >
            <option value="">Auto / Channel Default</option>
            {YOUTUBE_LANGUAGES.map((lang) => (
              <option key={lang.code} value={lang.code}>
                {lang.label} ({lang.code})
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-end justify-between gap-3 sm:col-span-2 lg:col-span-1">
          <div className="flex min-h-10 items-center gap-2.5">
            <Switch
              id={subSwitchId}
              checked={item.includeSubtitles}
              onCheckedChange={handleToggleSubtitles}
            />
            <Label htmlFor={subSwitchId} className="flex cursor-pointer items-center gap-1.5 text-xs font-medium">
              <Captions className="size-4 text-muted-foreground" aria-hidden />
              Subtitles (CC)
            </Label>
          </div>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-9 text-xs text-muted-foreground"
            aria-expanded={showAdvancedFields}
            onClick={() => setShowAdvancedFields((v) => !v)}
          >
            {showAdvancedFields ? "Fewer fields" : "Tags & time"}
            {showAdvancedFields ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
          </Button>
        </div>
      </div>

      {/* Expandable Tags & Custom Slot Time */}
      {showAdvancedFields && (
        <div className="mt-3 grid gap-3 rounded-lg border bg-muted/20 p-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={tagsId} className="text-xs font-medium">
              Tags (comma-separated)
            </Label>
            <Input
              id={tagsId}
              value={item.tags}
              onChange={(e) => onChange({ tags: e.target.value })}
              placeholder="Shorts, gaming, highlights"
            />
          </div>
          {publishMode === "scheduled" && (
            <div className="space-y-1">
              <Label htmlFor={customTimeId} className="flex items-center gap-1.5 text-xs font-medium">
                <CalendarClock className="size-3.5 text-muted-foreground" aria-hidden />
                Custom Schedule Time (optional)
              </Label>
              <Input
                id={customTimeId}
                type="datetime-local"
                value={item.customScheduledAt}
                onChange={(e) => onChange({ customScheduledAt: e.target.value })}
              />
            </div>
          )}
        </div>
      )}

      {/* Per-video YouTube policy & disclosure fields (tri-state: Yes / No / Not decided) */}
      <div className="mt-3 grid gap-3 border-t pt-3 sm:grid-cols-3">
        <div className="space-y-1">
          <Label htmlFor={`draft-paid-${index}`} className="text-xs font-medium">
            Paid product placement?
          </Label>
          <select
            id={`draft-paid-${index}`}
            value={
              item.paidPromotion === true ? "yes" : item.paidPromotion === false ? "no" : "not_decided"
            }
            onChange={(e) =>
              onChange({
                paidPromotion:
                  e.target.value === "yes" ? true : e.target.value === "no" ? false : null,
              })
            }
            className="flex h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs"
          >
            <option value="not_decided">Not decided</option>
            <option value="no">No</option>
            <option value="yes">Yes</option>
          </select>
        </div>

        <div className="space-y-1">
          <Label htmlFor={`draft-synth-${index}`} className="text-xs font-medium">
            Altered / synthetic media?
          </Label>
          <select
            id={`draft-synth-${index}`}
            value={
              item.containsSyntheticMedia === true
                ? "yes"
                : item.containsSyntheticMedia === false
                  ? "no"
                  : "not_decided"
            }
            onChange={(e) =>
              onChange({
                containsSyntheticMedia:
                  e.target.value === "yes" ? true : e.target.value === "no" ? false : null,
              })
            }
            className="flex h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs"
          >
            <option value="not_decided">Not decided</option>
            <option value="no">No</option>
            <option value="yes">Yes</option>
          </select>
        </div>

        <div className="space-y-1">
          <Label htmlFor={`draft-kids-${index}`} className="text-xs font-medium">
            Made for Kids audience?
          </Label>
          <select
            id={`draft-kids-${index}`}
            value={
              item.madeForKids === true ? "yes" : item.madeForKids === false ? "no" : "not_decided"
            }
            onChange={(e) =>
              onChange({
                madeForKids:
                  e.target.value === "yes" ? true : e.target.value === "no" ? false : null,
              })
            }
            className="flex h-9 w-full rounded-md border border-input bg-background px-2.5 text-xs"
          >
            <option value="not_decided">Not decided</option>
            <option value="no">No, not made for kids</option>
            <option value="yes">Yes, made for kids</option>
          </select>
        </div>
      </div>

      {/* Subtitles / CC Editor Panel */}
      {item.includeSubtitles && (
        <div className="mt-3 space-y-3 rounded-lg border bg-muted/20 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <input
                ref={subtitleInputRef}
                type="file"
                accept=".srt,.vtt,.sbv,text/plain"
                className="hidden"
                onChange={(e) => void handleSubtitleFile(e)}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => subtitleInputRef.current?.click()}
              >
                <Upload className="size-3.5" />
                Upload .srt / .vtt
              </Button>
              {item.clip?.text && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    onChange({
                      subtitleContent: buildSrtFromTranscript(item.clip!.text, item.duration),
                    });
                    setShowSubtitleEditor(true);
                  }}
                >
                  <Sparkles className="size-3.5" />
                  Auto-fill from Transcript
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => setShowSubtitleEditor((v) => !v)}
              >
                <FileText className="size-3.5" />
                {showSubtitleEditor ? "Hide SRT Editor" : "Edit Subtitles"}
              </Button>
            </div>

            <div className="flex items-center gap-2">
              <Label htmlFor={subLangId} className="text-xs text-muted-foreground">
                CC Lang
              </Label>
              <select
                id={subLangId}
                value={item.subtitleLanguage || item.language || "en"}
                onChange={(e) => onChange({ subtitleLanguage: e.target.value })}
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
              >
                {YOUTUBE_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {missingCaptionScope && (
            <p className="flex items-center gap-1.5 text-xs text-amber-700 dark:text-amber-400">
              <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
              Selected channel(s) do not have optional YouTube CC permission yet. Video uploads still work normally; click Grant CC Permission in Channels to enable separate CC tracks.
            </p>
          )}

          {showSubtitleEditor && (
            <div className="space-y-1">
              <Label htmlFor={subTextId} className="text-xs font-medium">
                Subtitle Track (.srt or .vtt)
              </Label>
              <Textarea
                id={subTextId}
                value={item.subtitleContent}
                onChange={(e) => onChange({ subtitleContent: e.target.value })}
                rows={4}
                placeholder={"1\n00:00:00,000 --> 00:00:04,000\nYour subtitle text here"}
                className="font-mono text-xs"
              />
            </div>
          )}
        </div>
      )}
    </article>
  );
}

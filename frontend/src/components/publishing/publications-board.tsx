"use client";

import { useMemo, useState } from "react";
import {
  ExternalLink,
  Loader2,
  Pause,
  Pencil,
  Play,
  RotateCcw,
  Trash2,
  XCircle,
} from "lucide-react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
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
import { Progress } from "@/components/ui/progress";
import { Textarea } from "@/components/ui/textarea";
import {
  formatInTimezone,
  STANDARD_YOUTUBE_CATEGORIES,
  type YoutubeCategory,
  type YoutubePrivacyStatus,
  type YoutubePublicationItem,
  type YoutubePublishMode,
  ytApi,
} from "@/lib/youtube-publishing";
import { PublicationStatusBadge } from "./status-pill";

function toDatetimeLocalInput(isoValue: string | null): string {
  if (!isoValue) return "";
  const date = new Date(isoValue);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

type GroupBy = "none" | "video" | "channel";

export function PublicationsBoard({
  mode,
  items,
  categories = STANDARD_YOUTUBE_CATEGORIES,
  onChanged,
  onGoToChannels,
}: {
  mode: "draft" | "queue" | "scheduled" | "history" | "failed";
  items: YoutubePublicationItem[];
  categories?: YoutubeCategory[];
  onChanged: () => Promise<void>;
  onGoToChannels: () => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingItem, setEditingItem] = useState<YoutubePublicationItem | null>(null);
  const [groupBy, setGroupBy] = useState<GroupBy>("video");
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editTags, setEditTags] = useState("");
  const [editCategoryId, setEditCategoryId] = useState("");
  const [editLanguage, setEditLanguage] = useState("en");
  const [editPrivacy, setEditPrivacy] = useState<YoutubePrivacyStatus>("private");
  const [editPublishMode, setEditPublishMode] = useState<YoutubePublishMode>("scheduled");
  const [editScheduledAt, setEditScheduledAt] = useState("");
  const [editSubtitleLang, setEditSubtitleLang] = useState("");
  const [editSubtitleContent, setEditSubtitleContent] = useState("");
  const [editPaidPromo, setEditPaidPromo] = useState<"not_decided" | "yes" | "no">("not_decided");
  const [editSyntheticMedia, setEditSyntheticMedia] = useState<"not_decided" | "yes" | "no">("not_decided");
  const [editMadeForKids, setEditMadeForKids] = useState<"not_decided" | "yes" | "no">("not_decided");
  const [isSavingEdit, setIsSavingEdit] = useState(false);

  const openEdit = (item: YoutubePublicationItem) => {
    setEditingItem(item);
    setEditTitle(item.title || "");
    setEditDescription(item.description || "");
    setEditTags((item.tags || []).join(", "));
    setEditCategoryId(item.category_id || "");
    setEditLanguage(item.language || "en");
    setEditPrivacy(item.privacy_status || "private");
    setEditPublishMode(item.publish_mode || "scheduled");
    setEditScheduledAt(toDatetimeLocalInput(item.scheduled_at));
    setEditSubtitleLang(item.subtitle_language || item.language || "en");
    setEditSubtitleContent(item.subtitle_content || "");
    setEditPaidPromo(
      item.paid_promotion === true ? "yes" : item.paid_promotion === false ? "no" : "not_decided",
    );
    setEditSyntheticMedia(
      item.contains_synthetic_media === true
        ? "yes"
        : item.contains_synthetic_media === false
          ? "no"
          : "not_decided",
    );
    setEditMadeForKids(
      item.made_for_kids === true ? "yes" : item.made_for_kids === false ? "no" : "not_decided",
    );
  };

  const handleSaveEdit = async () => {
    if (!editingItem) return;
    setIsSavingEdit(true);
    try {
      const selectedCat = categories.find((c) => c.id === editCategoryId);
      const parsedTags = editTags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const isPublished = editingItem.status === "published" || editingItem.status === "scheduled";

      // For published/scheduled items, subtitle changes go through the captions endpoint
      if (isPublished && (editSubtitleContent || editSubtitleLang)) {
        const captionPayload: Record<string, unknown> = {
          subtitle_content: editSubtitleContent,
          language: editSubtitleLang.trim() || editLanguage.trim() || "en",
          name: editSubtitleLang.trim() || "Subtitles",
        };
        await ytApi(`/items/${editingItem.id}/captions`, {
          method: "POST",
          body: JSON.stringify(captionPayload),
        });
        toast.success("Captions uploaded to YouTube");
      }

      // Non-subtitle fields via PATCH (only allowed for draft/paused/queued items)
      if (!isPublished) {
        const payload: Record<string, unknown> = {
          title: editTitle.trim(),
          description: editDescription,
          tags: parsedTags,
          category_id: editCategoryId || null,
          category_name: selectedCat?.title || editingItem.category_name || null,
          language: editLanguage.trim() || "en",
          publish_mode: editPublishMode,
          privacy_status: editPublishMode === "scheduled" ? "private" : editPrivacy,
          paid_promotion:
            editPaidPromo === "yes" ? true : editPaidPromo === "no" ? false : null,
          contains_synthetic_media:
            editSyntheticMedia === "yes" ? true : editSyntheticMedia === "no" ? false : null,
          made_for_kids:
            editMadeForKids === "yes" ? true : editMadeForKids === "no" ? false : null,
        };
        if (editPublishMode === "scheduled" && editScheduledAt.trim()) {
          const dt = new Date(editScheduledAt.trim());
          payload.scheduled_at = Number.isNaN(dt.getTime()) ? editScheduledAt.trim() : dt.toISOString();
        }
        await ytApi(`/items/${editingItem.id}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
      }

      toast.success("Publication updated");
      setEditingItem(null);
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update item");
    } finally {
      setIsSavingEdit(false);
    }
  };

  const runItemAction = async (
    item: YoutubePublicationItem,
    action: "pause" | "resume" | "cancel" | "retry" | "delete",
  ) => {
    setBusyId(item.id);
    try {
      if (action === "delete") {
        await ytApi(`/items/${item.id}`, { method: "DELETE" });
        toast.success("Publication item removed");
      } else {
        await ytApi(`/items/${item.id}/${action}`, { method: "POST" });
        toast.success(
          action === "retry"
            ? "Queued upload for retry"
            : action === "pause"
              ? "Paused pending upload"
              : action === "resume"
                ? "Resumed upload"
                : "Cancelled upload",
        );
      }
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Action failed");
    } finally {
      setBusyId(null);
    }
  };

  // Group items by video (clip_id) or by channel (social_account_id)
  const groupedItems = useMemo(() => {
    if (groupBy === "none") return null;

    const groups = new Map<
      string,
      { key: string; label: string; items: YoutubePublicationItem[] }
    >();

    for (const item of items) {
      if (groupBy === "video") {
        const key = item.clip_id || item.id;
        const existing = groups.get(key);
        if (existing) {
          existing.items.push(item);
        } else {
          groups.set(key, {
            key,
            label: item.clip?.filename || item.title,
            items: [item],
          });
        }
      } else {
        // Group by channel
        const key = item.social_account_id || item.expected_channel_id;
        const existing = groups.get(key);
        if (existing) {
          existing.items.push(item);
        } else {
          groups.set(key, {
            key,
            label: item.channel.title || item.expected_channel_id,
            items: [item],
          });
        }
      }
    }

    return Array.from(groups.values());
  }, [items, groupBy]);

  const itemActions = (
    item: YoutubePublicationItem,
    busy: boolean,
  ) => {
    const canEdit =
      item.status === "draft" ||
      item.status === "paused" ||
      item.status === "queued";
    const canPause = item.status === "queued";
    const canResume = item.status === "paused";
    const canCancel =
      item.status === "draft" ||
      item.status === "queued" ||
      item.status === "paused";
    const canRetry =
      item.status === "failed" ||
      item.status === "needs_attention" ||
      item.status === "connection_expired" ||
      item.status === "cancelled";
    const canDelete = ![
      "queued",
      "uploading",
      "uploaded",
      "processing",
      "publishing",
    ].includes(item.status);

    return (
      <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
        {item.youtube_video_url && (
          <Button asChild size="sm" variant="outline">
            <a href={item.youtube_video_url} target="_blank" rel="noreferrer">
              <ExternalLink className="size-3.5" />
              YouTube
            </a>
          </Button>
        )}
        {item.status === "connection_expired" && (
          <Button type="button" size="sm" variant="outline" onClick={onGoToChannels}>
            Reconnect Channel
          </Button>
        )}
        {canEdit && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => openEdit(item)}
            aria-label={`Edit ${item.title}`}
          >
            <Pencil className="size-3.5" />
            Edit
          </Button>
        )}
        {canPause && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void runItemAction(item, "pause")}
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Pause className="size-3.5" />}
            Pause
          </Button>
        )}
        {canResume && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void runItemAction(item, "resume")}
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Play className="size-3.5" />}
            Resume
          </Button>
        )}
        {canRetry && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void runItemAction(item, "retry")}
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : <RotateCcw className="size-3.5" />}
            Retry
          </Button>
        )}
        {canCancel && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void runItemAction(item, "cancel")}
            aria-label={`Cancel ${item.title}`}
          >
            <XCircle className="size-4" />
          </Button>
        )}
        {canDelete && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            disabled={busy}
            onClick={() => void runItemAction(item, "delete")}
            aria-label={`Delete ${item.title}`}
          >
            <Trash2 className="size-4" />
          </Button>
        )}
      </div>
    );
  };

  const renderItemRow = (item: YoutubePublicationItem, busy: boolean) => {
    return (
      <tr key={item.id} className="align-top hover:bg-muted/20">
        <td className="px-4 py-2">
          <p className="max-w-[260px] truncate font-medium">{item.title}</p>
          <p className="text-xs text-muted-foreground">
            {item.clip.filename || item.clip_id}
            {item.attempt_count > 0 ? ` · Attempt ${item.attempt_count}` : ""}
          </p>
          {item.status === "uploading" && (
            <div className="mt-2 w-48 space-y-1">
              <Progress value={item.upload_progress} className="h-1.5" />
              <p className="text-[11px] tabular-nums text-muted-foreground">
                {item.upload_progress}% uploaded
              </p>
            </div>
          )}
          {item.last_error && (
            <p className="mt-1 max-w-md text-xs text-destructive">{item.last_error}</p>
          )}
        </td>
        {groupBy !== "channel" && (
          <td className="px-4 py-2">
            <p className="font-medium">{item.channel.title || item.expected_channel_id}</p>
            {item.channel.handle && (
              <p className="text-xs text-muted-foreground">{item.channel.handle}</p>
            )}
          </td>
        )}
        <td className="px-4 py-2 text-muted-foreground">
          <p>{item.category_name || (item.category_id ? `ID ${item.category_id}` : "Default")}</p>
          {(item.language || item.has_subtitles) && (
            <p className="mt-0.5 text-xs">
              {item.language ? item.language.toUpperCase() : ""}
              {item.language && item.has_subtitles ? " · " : ""}
              {item.has_subtitles
                ? item.subtitle_status === "uploaded"
                  ? "CC Uploaded"
                  : item.subtitle_status === "permission_required"
                    ? "CC needs Reconnect"
                    : item.subtitle_status === "failed"
                      ? "CC Failed"
                      : "CC Attached"
                : ""}
            </p>
          )}
        </td>
        <td className="px-4 py-2 tabular-nums">
          {item.published_at ? (
            <div>
              <p>{formatInTimezone(item.published_at, item.display_timezone)}</p>
              <p className="text-xs text-muted-foreground">{item.display_timezone}</p>
            </div>
          ) : item.publish_mode === "scheduled" ? (
            <div>
              <p>{formatInTimezone(item.scheduled_at, item.display_timezone)}</p>
              <p className="text-xs text-muted-foreground">{item.display_timezone}</p>
            </div>
          ) : (
            <span className="text-muted-foreground">Immediate</span>
          )}
        </td>
        <td className="px-4 py-2">
          <PublicationStatusBadge status={item.status} />
          {item.held && (
            <span className="ml-2 inline-flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 font-medium text-amber-800 text-[10px] dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-300" title="Pinned — do not schedule">
              Held
            </span>
          )}
        </td>
        <td className="px-4 py-2 text-right">{itemActions(item, busy)}</td>
      </tr>
    );
  };

  return (
    <div className="space-y-6">
      {/* Group By selector */}
      {items.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-4">
          <Label htmlFor="group-by-select" className="text-xs font-medium text-muted-foreground">
            Group by:
          </Label>
          <select
            id="group-by-select"
            value={groupBy}
            onChange={(e) => setGroupBy(e.target.value as GroupBy)}
            className="flex h-9 rounded-md border border-input bg-background px-3 text-sm"
          >
            <option value="none">None (flat list)</option>
            <option value="video">Group by Video</option>
            <option value="channel">Group by Channel</option>
          </select>
        </div>
      )}

      {items.length === 0 ? (
        <div className="rounded-xl border border-dashed bg-muted/20 p-10 text-center">
          <p className="text-base font-medium">
            {mode === "draft"
              ? "No drafted YouTube uploads"
              : mode === "queue"
                ? "Publishing queue is empty"
                : mode === "scheduled"
                  ? "No scheduled YouTube videos yet"
                  : mode === "history"
                    ? "No publishing history yet"
                    : "No failed uploads"}
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            {mode === "draft"
              ? "Drafted batches from AI or the Schedule builder appear here for review and editing before upload."
              : mode === "queue"
                ? "Confirmed batches appear here while clips upload to YouTube."
                : mode === "scheduled"
                  ? "Videos confirmed by YouTube with a future publishAt time appear here."
                  : mode === "history"
                    ? "Published and cancelled uploads appear here."
                    : "Uploads needing retry or reconnection appear here."}
          </p>
        </div>
      ) : (
        <div
          tabIndex={0}
          role="region"
          aria-label={`${mode} YouTube publications`}
          className="overflow-x-auto rounded-xl border bg-card"
        >
          {groupBy !== "none" && groupedItems ? (
            <div className="divide-y">
              {groupedItems.map((group) => (
                <section key={group.key} className="p-4">
                  <div className="flex items-center justify-between gap-2 mb-3">
                    <h3 className="text-sm font-semibold text-foreground">
                      {group.label}
                    </h3>
                    <Badge variant="outline" className="text-xs">
                      {group.items.length} item{group.items.length !== 1 ? "s" : ""}
                    </Badge>
                  </div>
                  <table className="w-full text-left text-sm">
                    <thead className="border-b bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
                      <tr>
                        <th scope="col" className="px-4 py-2 font-medium">Video</th>
                        {groupBy === "channel" && (
                          <th scope="col" className="px-4 py-2 font-medium">Channel</th>
                        )}
                        <th scope="col" className="px-4 py-2 font-medium">Category</th>
                        <th scope="col" className="px-4 py-2 font-medium">Schedule / Published</th>
                        <th scope="col" className="px-4 py-2 font-medium">Status</th>
                        <th scope="col" className="px-4 py-2 text-right font-medium">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y">
                      {group.items.map((item) => {
                        const busy = busyId === item.id;
                        return renderItemRow(item, busy);
                      })}
                    </tbody>
                  </table>
                </section>
              ))}
            </div>
          ) : (
            <table className="w-full min-w-[820px] border-collapse text-left text-sm">
              <thead className="border-b bg-muted/40 text-xs uppercase tracking-wide text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-3 font-medium">Video</th>
                  <th scope="col" className="px-4 py-3 font-medium">Channel</th>
                  <th scope="col" className="px-4 py-3 font-medium">Category</th>
                  <th scope="col" className="px-4 py-3 font-medium">Schedule / Published</th>
                  <th scope="col" className="px-4 py-3 font-medium">Status</th>
                  <th scope="col" className="px-4 py-3 text-right font-medium">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {items.map((item) => {
                  const busy = busyId === item.id;
                  return renderItemRow(item, busy);
                })}
              </tbody>
            </table>
          )}
        </div>
      )}

      <Dialog open={Boolean(editingItem)} onOpenChange={(open) => { if (!open) setEditingItem(null); }}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSaveEdit();
            }}
          >
            <DialogHeader>
              <DialogTitle>Edit YouTube Draft / Publication</DialogTitle>
              <DialogDescription>
                Customize title, description, tags, category, language, schedule, and subtitles before publishing.
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-1.5">
              <Label htmlFor="yt-edit-title">Title</Label>
              <Input
                id="yt-edit-title"
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                maxLength={100}
                required
                disabled={isSavingEdit}
              />
            </div>

            <div className="grid gap-1.5">
              <Label htmlFor="yt-edit-desc">Description</Label>
              <Textarea
                id="yt-edit-desc"
                rows={4}
                value={editDescription}
                onChange={(e) => setEditDescription(e.target.value)}
                disabled={isSavingEdit}
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="grid gap-1.5">
                <Label htmlFor="yt-edit-tags">Tags (comma-separated)</Label>
                <Input
                  id="yt-edit-tags"
                  value={editTags}
                  onChange={(e) => setEditTags(e.target.value)}
                  placeholder="Shorts, Gaming, Highlights"
                  disabled={isSavingEdit}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="yt-edit-category">Category / Genre</Label>
                <select
                  id="yt-edit-category"
                  value={editCategoryId}
                  onChange={(e) => setEditCategoryId(e.target.value)}
                  disabled={isSavingEdit}
                  className="h-9 rounded-md border bg-background px-3 text-sm"
                >
                  <option value="">Channel default</option>
                  {categories.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.title} ({cat.id})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div className="grid gap-1.5">
                <Label htmlFor="yt-edit-lang">Video Language (BCP-47)</Label>
                <Input
                  id="yt-edit-lang"
                  value={editLanguage}
                  onChange={(e) => setEditLanguage(e.target.value)}
                  placeholder="en, en-IN, hi"
                  disabled={isSavingEdit}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="yt-edit-mode">Publish Mode</Label>
                <select
                  id="yt-edit-mode"
                  value={editPublishMode}
                  onChange={(e) => setEditPublishMode(e.target.value as YoutubePublishMode)}
                  disabled={isSavingEdit}
                  className="h-9 rounded-md border bg-background px-3 text-sm"
                >
                  <option value="scheduled">Scheduled</option>
                  <option value="immediate">Immediate</option>
                </select>
              </div>
              <div className="grid gap-1.5">
                {editPublishMode === "scheduled" ? (
                  <>
                    <Label htmlFor="yt-edit-sched">Scheduled Time</Label>
                    <Input
                      id="yt-edit-sched"
                      type="datetime-local"
                      value={editScheduledAt}
                      onChange={(e) => setEditScheduledAt(e.target.value)}
                      required
                      disabled={isSavingEdit}
                    />
                  </>
                ) : (
                  <>
                    <Label htmlFor="yt-edit-privacy">Visibility</Label>
                    <select
                      id="yt-edit-privacy"
                      value={editPrivacy}
                      onChange={(e) => setEditPrivacy(e.target.value as YoutubePrivacyStatus)}
                      disabled={isSavingEdit}
                      className="h-9 rounded-md border bg-background px-3 text-sm"
                    >
                      <option value="private">Private</option>
                      <option value="unlisted">Unlisted</option>
                      <option value="public">Public</option>
                    </select>
                  </>
                )}
              </div>
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div className="grid gap-1.5">
                <Label htmlFor="yt-edit-paid">Paid Product Placement</Label>
                <select
                  id="yt-edit-paid"
                  value={editPaidPromo}
                  onChange={(e) =>
                    setEditPaidPromo(e.target.value as "not_decided" | "yes" | "no")}
                  disabled={isSavingEdit}
                  className="h-9 rounded-md border bg-background px-3 text-sm"
                >
                  <option value="not_decided">Not decided</option>
                  <option value="no">No</option>
                  <option value="yes">Yes</option>
                </select>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="yt-edit-synth">Altered / Synthetic Media</Label>
                <select
                  id="yt-edit-synth"
                  value={editSyntheticMedia}
                  onChange={(e) =>
                    setEditSyntheticMedia(e.target.value as "not_decided" | "yes" | "no")}
                  disabled={isSavingEdit}
                  className="h-9 rounded-md border bg-background px-3 text-sm"
                >
                  <option value="not_decided">Not decided</option>
                  <option value="no">No</option>
                  <option value="yes">Yes</option>
                </select>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="yt-edit-kids">Audience (Made for Kids)</Label>
                <select
                  id="yt-edit-kids"
                  value={editMadeForKids}
                  onChange={(e) =>
                    setEditMadeForKids(e.target.value as "not_decided" | "yes" | "no")}
                  disabled={isSavingEdit}
                  className="h-9 rounded-md border bg-background px-3 text-sm"
                >
                  <option value="not_decided">Not decided</option>
                  <option value="no">No</option>
                  <option value="yes">Yes</option>
                </select>
              </div>
            </div>

            <div className="grid gap-3 rounded-lg border bg-muted/30 p-3">
              <div className="grid gap-1.5 sm:max-w-xs">
                <Label htmlFor="yt-edit-sub-lang">Subtitle Language</Label>
                <Input
                  id="yt-edit-sub-lang"
                  value={editSubtitleLang}
                  onChange={(e) => setEditSubtitleLang(e.target.value)}
                  placeholder="en-IN, en, hi"
                  disabled={isSavingEdit}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="yt-edit-sub-content">Subtitles (.srt / .vtt)</Label>
                <Textarea
                  id="yt-edit-sub-content"
                  rows={4}
                  value={editSubtitleContent}
                  onChange={(e) => setEditSubtitleContent(e.target.value)}
                  placeholder="1\n00:00:00,000 --> 00:00:03,000\nCaption text..."
                  className="font-mono text-xs"
                  disabled={isSavingEdit}
                />
              </div>
            </div>

            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setEditingItem(null)} disabled={isSavingEdit}>
                Cancel
              </Button>
              <Button type="submit" disabled={isSavingEdit}>
                {isSavingEdit ? "Saving…" : "Save Changes"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </div>
  );
}

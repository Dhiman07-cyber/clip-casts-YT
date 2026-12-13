"use client";

import { useState } from "react";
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
  type YoutubePublicationBatch,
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

export function PublicationsBoard({
  mode,
  items,
  batches,
  categories = STANDARD_YOUTUBE_CATEGORIES,
  onChanged,
  onGoToChannels,
}: {
  mode: "draft" | "queue" | "scheduled" | "history" | "failed";
  items: YoutubePublicationItem[];
  batches: YoutubePublicationBatch[];
  categories?: YoutubeCategory[];
  onChanged: () => Promise<void>;
  onGoToChannels: () => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [busyBatchId, setBusyBatchId] = useState<string | null>(null);
  const [editingItem, setEditingItem] = useState<YoutubePublicationItem | null>(null);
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
      const payload: Record<string, unknown> = {
        title: editTitle.trim(),
        description: editDescription,
        tags: parsedTags,
        category_id: editCategoryId || null,
        category_name: selectedCat?.title || editingItem.category_name || null,
        language: editLanguage.trim() || "en",
        publish_mode: editPublishMode,
        privacy_status: editPublishMode === "scheduled" ? "private" : editPrivacy,
        subtitle_content: editSubtitleContent,
        subtitle_language: editSubtitleLang.trim() || editLanguage.trim() || "en",
      };
      if (editPublishMode === "scheduled" && editScheduledAt.trim()) {
        const dt = new Date(editScheduledAt.trim());
        payload.scheduled_at = Number.isNaN(dt.getTime()) ? editScheduledAt.trim() : dt.toISOString();
      }
      await ytApi(`/items/${editingItem.id}`, {
        method: "PATCH",
        body: JSON.stringify(payload),
      });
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

  const runBatchAction = async (
    batchId: string,
    action: "pause" | "resume" | "cancel" | "confirm",
  ) => {
    setBusyBatchId(batchId);
    try {
      await ytApi(`/batches/${batchId}/${action}`, { method: "POST" });
      toast.success(`Batch ${action}ed`);
      await onChanged();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Batch action failed");
    } finally {
      setBusyBatchId(null);
    }
  };

  const activeBatches =
    mode === "draft" || mode === "queue"
      ? batches.filter((b) => b.counts && (b.counts.active > 0 || b.counts.paused > 0 || b.counts.draft > 0))
      : [];

  return (
    <div className="space-y-6">
      {activeBatches.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-medium uppercase tracking-wide text-muted-foreground">
            Active & Draft Batches
          </h2>
          <div className="grid gap-3 md:grid-cols-2">
            {activeBatches.map((batch) => {
              const busy = busyBatchId === batch.id;
              return (
                <div key={batch.id} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-4">
                  <div className="space-y-0.5">
                    <p className="text-sm font-semibold">
                      {batch.name || `Batch ${batch.id.slice(0, 8)}`}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {batch.counts?.active ?? 0} uploading/queued · {batch.counts?.paused ?? 0} paused ·{" "}
                      {batch.counts?.scheduled ?? 0} scheduled · {batch.counts?.failed ?? 0} failed
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {(batch.counts?.draft ?? 0) > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        disabled={busy}
                        onClick={() => void runBatchAction(batch.id, "confirm")}
                      >
                        Confirm Draft
                      </Button>
                    )}
                    {(batch.counts?.active ?? 0) > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void runBatchAction(batch.id, "pause")}
                      >
                        <Pause className="size-3.5" /> Pause
                      </Button>
                    )}
                    {(batch.counts?.paused ?? 0) > 0 && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy}
                        onClick={() => void runBatchAction(batch.id, "resume")}
                      >
                        <Play className="size-3.5" /> Resume
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="text-destructive hover:text-destructive"
                      disabled={busy}
                      onClick={() => void runBatchAction(batch.id, "cancel")}
                    >
                      Cancel Pending
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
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
                const canEdit = item.status === "draft" || item.status === "paused" || item.status === "queued";
                const canPause = item.status === "queued";
                const canResume = item.status === "paused";
                const canCancel = item.status === "draft" || item.status === "queued" || item.status === "paused";
                const canRetry =
                  item.status === "failed" ||
                  item.status === "needs_attention" ||
                  item.status === "connection_expired" ||
                  item.status === "cancelled";
                const canDelete = !["queued", "uploading", "uploaded", "processing", "publishing"].includes(
                  item.status,
                );

                return (
                  <tr key={item.id} className="align-top hover:bg-muted/20">
                    <td className="px-4 py-3">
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
                    <td className="px-4 py-3">
                      <p className="font-medium">{item.channel.title || item.expected_channel_id}</p>
                      {item.channel.handle && (
                        <p className="text-xs text-muted-foreground">{item.channel.handle}</p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">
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
                    <td className="px-4 py-3 tabular-nums">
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
                    <td className="px-4 py-3">
                      <PublicationStatusBadge status={item.status} />
                    </td>
                    <td className="px-4 py-3 text-right">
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
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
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
                  placeholder="1&#10;00:00:00,000 --> 00:00:03,000&#10;Caption text..."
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

"use client";

import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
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
import {
  COMMON_TIMEZONES,
  INTERVAL_PRESETS,
  YOUTUBE_LANGUAGES,
  type PendingChannelSelection,
  type YoutubeCategory,
  type YoutubeChannel,
  type YoutubeIntegrationStatus,
  type YoutubePrivacyStatus,
  type YoutubeSchedulingMode,
  ytApi,
} from "@/lib/youtube-publishing";

interface ChannelsManagerProps {
  channels: YoutubeChannel[];
  categories: YoutubeCategory[];
  categoriesRegion: string;
  integrationStatus: YoutubeIntegrationStatus | null;
  pendingSelectionId: string | null;
  onClearPendingSelection: () => void;
  onRefreshAll: () => Promise<void>;
  onRefreshCategories: (regionCode?: string) => Promise<void>;
}

export function ChannelsManager({
  channels,
  categories,
  categoriesRegion,
  integrationStatus,
  pendingSelectionId,
  onClearPendingSelection,
  onRefreshAll,
  onRefreshCategories,
}: ChannelsManagerProps) {
  const [connecting, setConnecting] = useState(false);
  const [reconnectingId, setReconnectingId] = useState<string | null>(null);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<YoutubeChannel | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [pendingSelection, setPendingSelection] = useState<PendingChannelSelection | null>(null);
  const [selectedPendingIds, setSelectedPendingIds] = useState<string[]>([]);
  const [completingSelection, setCompletingSelection] = useState(false);
  const [refreshingCats, setRefreshingCats] = useState(false);

  useEffect(() => {
    if (!pendingSelectionId) {
      setPendingSelection(null);
      return;
    }
    let active = true;
    ytApi<PendingChannelSelection>(`/oauth/pending/${encodeURIComponent(pendingSelectionId)}`)
      .then((data) => {
        if (!active) return;
        setPendingSelection(data);
        setSelectedPendingIds(data.channels.map((c) => c.channel_id));
      })
      .catch((err) => {
        if (!active) return;
        toast.error(err instanceof Error ? err.message : "Pending channel selection expired");
        onClearPendingSelection();
      });
    return () => {
      active = false;
    };
  }, [pendingSelectionId, onClearPendingSelection]);

  const startConnect = async (
    mode: "connect" | "reconnect" | "caption_scope",
    targetAccountId?: string,
  ) => {
    if ((mode === "reconnect" || mode === "caption_scope") && targetAccountId) {
      setReconnectingId(targetAccountId);
    } else {
      setConnecting(true);
    }
    try {
      const data = await ytApi<{ authorize_url: string }>("/oauth/start", {
        method: "POST",
        body: JSON.stringify({
          mode,
          include_caption_scope: mode === "caption_scope",
          target_account_id: targetAccountId ?? null,
          return_to: "/publishing",
        }),
      });
      window.location.assign(data.authorize_url);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to start YouTube OAuth");
      setConnecting(false);
      setReconnectingId(null);
    }
  };

  const handleVerify = async (channel: YoutubeChannel) => {
    setVerifyingId(channel.id);
    try {
      await ytApi(`/channels/${channel.id}/verify`, { method: "POST" });
      toast.success(`Verified ${channel.channel_title || channel.channel_id}`);
      await onRefreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Channel verification failed");
      await onRefreshAll();
    } finally {
      setVerifyingId(null);
    }
  };

  const handleConfirmDisconnect = async () => {
    if (!disconnectTarget) return;
    setDisconnecting(true);
    try {
      await ytApi(`/channels/${disconnectTarget.id}`, { method: "DELETE" });
      toast.success(`Disconnected ${disconnectTarget.channel_title || disconnectTarget.channel_id}`);
      setDisconnectTarget(null);
      await onRefreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to disconnect channel");
    } finally {
      setDisconnecting(false);
    }
  };

  const handleCompleteSelection = async () => {
    if (!pendingSelection) return;
    if (selectedPendingIds.length === 0) {
      toast.error("Select at least one YouTube channel to connect.");
      return;
    }
    setCompletingSelection(true);
    try {
      const res = await ytApi<{ channels: YoutubeChannel[] }>(
        `/oauth/pending/${encodeURIComponent(pendingSelection.id)}/select`,
        {
          method: "POST",
          body: JSON.stringify({ channel_ids: selectedPendingIds }),
        },
      );
      toast.success(`Connected ${res.channels.length} YouTube channel${res.channels.length === 1 ? "" : "s"}`);
      setPendingSelection(null);
      onClearPendingSelection();
      await onRefreshAll();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not complete channel selection");
    } finally {
      setCompletingSelection(false);
    }
  };

  const handleRefreshCategories = async () => {
    setRefreshingCats(true);
    try {
      await onRefreshCategories(categoriesRegion);
      toast.success(`Refreshed YouTube categories (${categoriesRegion})`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to refresh categories");
    } finally {
      setRefreshingCats(false);
    }
  };

  const oauthReady = Boolean(
    integrationStatus?.oauth_configured && integrationStatus?.encryption_configured,
  );

  return (
    <div className="space-y-6">
      {/* Header toolbar */}
      <div className="flex flex-col gap-4 rounded-xl border bg-card p-5 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 space-y-1.5">
          <h2 className="text-lg font-semibold">Connected YouTube Channels</h2>
          <p className="text-sm text-muted-foreground">
            Connect as many YouTube channels as you run. Each channel persists its verified OAuth
            credentials, custom label, default category, and publishing schedule in PostgreSQL.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void handleRefreshCategories()}
            disabled={refreshingCats}
          >
            {refreshingCats ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <RefreshCw className="size-4" />
            )}
            Refresh Categories ({categoriesRegion})
          </Button>
        </div>
      </div>

      {integrationStatus && !oauthReady && (
        <Alert variant="destructive">
          <AlertCircle className="size-4" />
          <AlertDescription>
            {!integrationStatus.oauth_configured
              ? "YouTube OAuth is not configured yet. Set YOUTUBE_GOOGLE_CLIENT_ID, YOUTUBE_GOOGLE_CLIENT_SECRET, and YOUTUBE_OAUTH_REDIRECT_URI in the backend environment."
              : "YOUTUBE_TOKEN_ENCRYPTION_KEY is missing in the backend environment. Set a dedicated 32-byte key before connecting channels."}
          </AlertDescription>
        </Alert>
      )}

      {channels.length === 0 ? (
        <div className="rounded-xl border border-dashed bg-card/60 p-8 sm:p-10">
          <div className="mx-auto max-w-xl text-center">
            <p className="text-base font-semibold">No YouTube channels connected yet</p>
            <p className="mt-1.5 text-sm text-muted-foreground">
              Connect a channel via Google OAuth 2.0. When prompted by Google, choose the exact
              YouTube channel or Brand Account you want to publish Shorts to.
            </p>
            <div className="mt-6 grid gap-3 text-left sm:grid-cols-3">
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs font-semibold">1. Authorize Google</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Sign in securely with offline access and PKCE.
                </p>
              </div>
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs font-semibold">2. Pick Channel</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Verified directly via YouTube Data API v3.
                </p>
              </div>
              <div className="rounded-lg border bg-background p-3">
                <p className="text-xs font-semibold">3. Auto-Schedule</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Defaults & encrypted tokens persist across restarts.
                </p>
              </div>
            </div>
          </div>
        </div>
        ) : (
        <div className="space-y-4">
          {channels.map((channel) => (
            <ChannelCard
              key={channel.id}
              channel={channel}
              categories={categories}
              categoriesRegion={categoriesRegion}
              editing={editingId === channel.id}
              verifying={verifyingId === channel.id}
              reconnecting={reconnectingId === channel.id}
              onToggleEdit={() =>
                setEditingId((current) => (current === channel.id ? null : channel.id))
              }
              onVerify={() => void handleVerify(channel)}
              onReconnect={() => void startConnect("reconnect", channel.id)}
              onGrantCaptions={() => void startConnect("caption_scope", channel.id)}
              onDisconnect={() => setDisconnectTarget(channel)}
              onSaved={onRefreshAll}
            />
          ))}
        </div>
      )}

      {/* Multi-channel selection modal when Google OAuth grant exposes multiple channels */}
      <Dialog
        open={Boolean(pendingSelection)}
        onOpenChange={(open) => {
          if (!open) {
            setPendingSelection(null);
            onClearPendingSelection();
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Select Verified YouTube Channels</DialogTitle>
            <DialogDescription>
              Google returned multiple YouTube channels for this authorization. Choose which verified
              channel(s) to connect to Clips-Cast-YT.
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-72 space-y-2 overflow-y-auto py-2">
            {pendingSelection?.channels.map((ch) => {
              const checked = selectedPendingIds.includes(ch.channel_id);
              return (
                <label
                  key={ch.channel_id}
                  className="flex cursor-pointer items-center gap-3 rounded-lg border p-3 hover:bg-muted/40"
                >
                  <Checkbox
                    checked={checked}
                    onCheckedChange={(val) => {
                      setSelectedPendingIds((prev) =>
                        val
                          ? [...new Set([...prev, ch.channel_id])]
                          : prev.filter((id) => id !== ch.channel_id),
                      );
                    }}
                  />
                  <Avatar className="size-9">
                    <AvatarImage src={ch.thumbnail_url ?? undefined} alt="" />
                    <AvatarFallback>{(ch.title || "YT").slice(0, 2).toUpperCase()}</AvatarFallback>
                  </Avatar>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{ch.title}</p>
                    <p className="truncate text-xs text-muted-foreground">
                      {ch.custom_url ? `${ch.custom_url} · ` : ""}
                      {ch.channel_id}
                    </p>
                  </div>
                </label>
              );
            })}
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setPendingSelection(null);
                onClearPendingSelection();
              }}
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={() => void handleCompleteSelection()}
              disabled={completingSelection || selectedPendingIds.length === 0}
            >
              {completingSelection && <Loader2 className="size-4 animate-spin" />}
              Connect Selected ({selectedPendingIds.length})
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Disconnect confirmation dialog */}
      <Dialog
        open={Boolean(disconnectTarget)}
        onOpenChange={(open) => {
          if (!open && !disconnecting) setDisconnectTarget(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Disconnect YouTube Channel?</DialogTitle>
            <DialogDescription>
              Disconnecting{" "}
              <span className="font-medium text-foreground">
                {disconnectTarget?.channel_title || disconnectTarget?.channel_id}
              </span>{" "}
              revokes stored OAuth credentials and cancels pending queued/draft items for this
              channel. Videos already published or scheduled on YouTube are not deleted.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setDisconnectTarget(null)}
              disabled={disconnecting}
            >
              Keep Connected
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => void handleConfirmDisconnect()}
              disabled={disconnecting}
            >
              {disconnecting && <Loader2 className="size-4 animate-spin" />}
              Disconnect Channel
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ChannelCard({
  channel,
  categories,
  categoriesRegion,
  editing,
  verifying,
  reconnecting,
  onToggleEdit,
  onVerify,
  onReconnect,
  onGrantCaptions,
  onDisconnect,
  onSaved,
}: {
  channel: YoutubeChannel;
  categories: YoutubeCategory[];
  categoriesRegion: string;
  editing: boolean;
  verifying: boolean;
  reconnecting: boolean;
  onToggleEdit: () => void;
  onVerify: () => void;
  onReconnect: () => void;
  onGrantCaptions: () => void;
  onDisconnect: () => void;
  onSaved: () => Promise<void>;
}) {
  const prefs = channel.preferences;
  const [accountLabel, setAccountLabel] = useState(channel.account_label ?? "");
  const [categoryId, setCategoryId] = useState(prefs.default_category_id ?? "");
  const [privacy, setPrivacy] = useState<YoutubePrivacyStatus>(prefs.default_privacy_status);
  const [tz, setTz] = useState(prefs.default_timezone || "Asia/Kolkata");
  const [mode, setMode] = useState<YoutubeSchedulingMode>(prefs.default_scheduling_mode);
  const [intervalMinutes, setIntervalMinutes] = useState(String(prefs.default_interval_minutes || 120));
  const [windowStart, setWindowStart] = useState(prefs.default_window_start || "08:00");
  const [windowEnd, setWindowEnd] = useState(prefs.default_window_end || "22:00");
  const [maxPerDay, setMaxPerDay] = useState(
    prefs.default_max_uploads_per_day ? String(prefs.default_max_uploads_per_day) : "",
  );
  const [notifySubscribers, setNotifySubscribers] = useState(prefs.notify_subscribers);
  const [defaultLanguage, setDefaultLanguage] = useState(prefs.default_language ?? "");
  const [defaultSubtitles, setDefaultSubtitles] = useState(Boolean(prefs.default_subtitles_enabled));
  const [defaultPaidPromo, setDefaultPaidPromo] = useState<"not_decided" | "yes" | "no">(
    prefs.default_paid_promotion === true
      ? "yes"
      : prefs.default_paid_promotion === false
        ? "no"
        : "not_decided",
  );
  const [defaultSynthetic, setDefaultSynthetic] = useState<"not_decided" | "yes" | "no">(
    prefs.default_contains_synthetic_media === true
      ? "yes"
      : prefs.default_contains_synthetic_media === false
        ? "no"
        : "not_decided",
  );
  const [defaultMadeForKids, setDefaultMadeForKids] = useState<"not_decided" | "yes" | "no">(
    prefs.default_made_for_kids === true
      ? "yes"
      : prefs.default_made_for_kids === false
        ? "no"
        : "not_decided",
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setAccountLabel(channel.account_label ?? "");
    setCategoryId(prefs.default_category_id ?? "");
    setPrivacy(prefs.default_privacy_status);
    setTz(prefs.default_timezone || "Asia/Kolkata");
    setMode(prefs.default_scheduling_mode);
    setIntervalMinutes(String(prefs.default_interval_minutes || 120));
    setWindowStart(prefs.default_window_start || "08:00");
    setWindowEnd(prefs.default_window_end || "22:00");
    setMaxPerDay(prefs.default_max_uploads_per_day ? String(prefs.default_max_uploads_per_day) : "");
    setNotifySubscribers(prefs.notify_subscribers);
    setDefaultLanguage(prefs.default_language ?? "");
    setDefaultSubtitles(Boolean(prefs.default_subtitles_enabled));
    setDefaultPaidPromo(
      prefs.default_paid_promotion === true
        ? "yes"
        : prefs.default_paid_promotion === false
          ? "no"
          : "not_decided",
    );
    setDefaultSynthetic(
      prefs.default_contains_synthetic_media === true
        ? "yes"
        : prefs.default_contains_synthetic_media === false
          ? "no"
          : "not_decided",
    );
    setDefaultMadeForKids(
      prefs.default_made_for_kids === true
        ? "yes"
        : prefs.default_made_for_kids === false
          ? "no"
          : "not_decided",
    );
  }, [channel.account_label, prefs]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const matchedCat = categories.find((c) => c.id === categoryId);
      await ytApi(`/channels/${channel.id}/preferences`, {
        method: "PATCH",
        body: JSON.stringify({
          account_label: accountLabel.trim() || null,
          default_category_id: categoryId || null,
          default_category_name: matchedCat?.title ?? (categoryId ? prefs.default_category_name : null),
          default_privacy_status: privacy,
          default_timezone: tz,
          default_scheduling_mode: mode,
          default_interval_minutes: Number(intervalMinutes) || 120,
          default_window_start: windowStart,
          default_window_end: windowEnd,
          default_max_uploads_per_day: maxPerDay.trim() ? Number(maxPerDay) : null,
          notify_subscribers: notifySubscribers,
          default_language: defaultLanguage || null,
          default_subtitles_enabled: defaultSubtitles,
          default_paid_promotion:
            defaultPaidPromo === "yes" ? true : defaultPaidPromo === "no" ? false : null,
          default_contains_synthetic_media:
            defaultSynthetic === "yes" ? true : defaultSynthetic === "no" ? false : null,
          default_made_for_kids:
            defaultMadeForKids === "yes" ? true : defaultMadeForKids === "no" ? false : null,
        }),
      });
      toast.success(`Saved preferences for ${channel.channel_title || channel.channel_id}`);
      await onSaved();
      onToggleEdit();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to save channel preferences");
    } finally {
      setSaving(false);
    }
  };

  const isActive = channel.status === "active";
  const hasCaptionScope = Boolean(
    channel.scopes &&
      (channel.scopes.includes("youtube.force-ssl") ||
        channel.scopes.includes("auth/youtube ") ||
        channel.scopes.endsWith("auth/youtube") ||
        channel.scopes.includes("youtubepartner")),
  );
  const channelUrl = `https://www.youtube.com/channel/${encodeURIComponent(channel.channel_id)}`;

  return (
    <div className="rounded-2xl border border-border/70 bg-card/90 p-5 shadow-2xs">
      <div className="flex flex-wrap items-start gap-4">
        <Avatar className="size-12 border">
          <AvatarImage src={channel.thumbnail_url ?? undefined} alt="" />
          <AvatarFallback>
            {(channel.channel_title || "YT").slice(0, 2).toUpperCase()}
          </AvatarFallback>
        </Avatar>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={channelUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 text-base font-semibold hover:underline"
            >
              <span>{channel.channel_title || channel.channel_id}</span>
              <ExternalLink className="size-3.5 text-muted-foreground" aria-hidden="true" />
            </a>
            {isActive ? (
              <Badge variant="secondary" className="inline-flex items-center gap-1">
                <CheckCircle2 className="size-3 text-emerald-600" aria-hidden="true" />
                Connected
              </Badge>
            ) : (
              <Badge variant="destructive">Reconnect Required</Badge>
            )}
            {prefs.default_category_name && (
              <Badge variant="outline">{prefs.default_category_name}</Badge>
            )}
            {prefs.default_language && (
              <Badge variant="outline" className="uppercase">{prefs.default_language}</Badge>
            )}
            {isActive && !(channel.has_caption_scope ?? hasCaptionScope) && (
              <Badge variant="outline" className="text-amber-700 dark:text-amber-300">
                CC Permission Needed
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {channel.custom_url ? `${channel.custom_url} · ` : ""}
            Channel ID: <code className="rounded bg-muted px-1 py-0.5">{channel.channel_id}</code>
            {channel.account_label ? ` · Account: ${channel.account_label}` : ""}
          </p>
          <p className="text-xs text-muted-foreground">
            Default schedule:{" "}
            {prefs.default_scheduling_mode === "daily_window"
              ? `Daily window ${prefs.default_window_start}–${prefs.default_window_end}`
              : "Continuous 24h"}{" "}
            · Every {prefs.default_interval_minutes} min · {prefs.default_timezone}
          </p>
          {channel.last_error && (
            <p className="text-xs text-destructive">{channel.last_error}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onToggleEdit}>
            {editing ? "Close Defaults" : "Defaults & Category"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onVerify}
            disabled={verifying}
          >
            {verifying ? (
              <Loader2 className="size-4 animate-spin" />
            ) : (
              <ShieldCheck className="size-4" />
            )}
            Verify
          </Button>
          {isActive && !(channel.has_caption_scope ?? hasCaptionScope) && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={onGrantCaptions}
              disabled={reconnecting}
              title="Requests only additional YouTube captions permission (youtube.force-ssl) without disconnecting uploads."
            >
              Grant CC Permission
            </Button>
          )}
          <Button
            type="button"
            size="sm"
            variant={isActive ? "outline" : "default"}
            onClick={onReconnect}
            disabled={reconnecting}
          >
            {reconnecting && <Loader2 className="size-4 animate-spin" />}
            Reconnect
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            onClick={onDisconnect}
            aria-label={`Disconnect ${channel.channel_title || channel.channel_id}`}
          >
            <Trash2 className="size-4" />
          </Button>
        </div>
      </div>

      {editing && (
        <form onSubmit={handleSave} className="mt-5 grid gap-4 border-t pt-5 sm:grid-cols-2 lg:grid-cols-3">
          <div className="space-y-1.5">
            <Label htmlFor={`cat-${channel.id}`}>Default Category ({categoriesRegion})</Label>
            <select
              id={`cat-${channel.id}`}
              value={categoryId}
              onChange={(e) => setCategoryId(e.target.value)}
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="">No default category</option>
              {categories.map((cat) => (
                <option key={cat.id} value={cat.id}>
                  {cat.title} (ID {cat.id})
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`label-${channel.id}`}>Google Account Label (optional)</Label>
            <Input
              id={`label-${channel.id}`}
              value={accountLabel}
              onChange={(e) => setAccountLabel(e.target.value)}
              placeholder="e.g. creator@example.com"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`tz-${channel.id}`}>Default Timezone</Label>
            <select
              id={`tz-${channel.id}`}
              value={tz}
              onChange={(e) => setTz(e.target.value)}
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              {COMMON_TIMEZONES.map((zone) => (
                <option key={zone} value={zone}>
                  {zone}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`mode-${channel.id}`}>Default Scheduling Mode</Label>
            <select
              id={`mode-${channel.id}`}
              value={mode}
              onChange={(e) => setMode(e.target.value as YoutubeSchedulingMode)}
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="daily_window">Mode A — Daily publishing window</option>
              <option value="continuous">Mode B — Continuous interval (24h)</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`interval-${channel.id}`}>Default Interval (minutes)</Label>
            <div className="flex gap-2">
              <select
                aria-label="Interval preset"
                value={
                  INTERVAL_PRESETS.some((p) => String(p.minutes) === intervalMinutes)
                    ? intervalMinutes
                    : "custom"
                }
                onChange={(e) => {
                  if (e.target.value !== "custom") setIntervalMinutes(e.target.value);
                }}
                className="flex h-10 flex-1 rounded-md border border-input bg-background px-3 text-sm"
              >
                {INTERVAL_PRESETS.map((preset) => (
                  <option key={preset.minutes} value={String(preset.minutes)}>
                    {preset.label}
                  </option>
                ))}
                <option value="custom">Custom</option>
              </select>
              <Input
                id={`interval-${channel.id}`}
                type="number"
                min={1}
                max={10080}
                value={intervalMinutes}
                onChange={(e) => setIntervalMinutes(e.target.value)}
                className="w-24"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`privacy-${channel.id}`}>Default Immediate Privacy</Label>
            <select
              id={`privacy-${channel.id}`}
              value={privacy}
              onChange={(e) => setPrivacy(e.target.value as YoutubePrivacyStatus)}
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="private">Private</option>
              <option value="unlisted">Unlisted</option>
              <option value="public">Public</option>
            </select>
          </div>

          {mode === "daily_window" && (
            <>
              <div className="space-y-1.5">
                <Label htmlFor={`wstart-${channel.id}`}>Daily Window Start</Label>
                <Input
                  id={`wstart-${channel.id}`}
                  type="time"
                  value={windowStart}
                  onChange={(e) => setWindowStart(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`wend-${channel.id}`}>Daily Window End</Label>
                <Input
                  id={`wend-${channel.id}`}
                  type="time"
                  value={windowEnd}
                  onChange={(e) => setWindowEnd(e.target.value)}
                />
              </div>
            </>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={`maxday-${channel.id}`}>Max Uploads / Day (optional)</Label>
            <Input
              id={`maxday-${channel.id}`}
              type="number"
              min={1}
              max={100}
              value={maxPerDay}
              onChange={(e) => setMaxPerDay(e.target.value)}
              placeholder="Unlimited within window"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`lang-${channel.id}`}>Default Video Language</Label>
            <select
              id={`lang-${channel.id}`}
              value={defaultLanguage}
              onChange={(e) => setDefaultLanguage(e.target.value)}
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="">Auto / Not set</option>
              {YOUTUBE_LANGUAGES.map((lang) => (
                <option key={lang.code} value={lang.code}>
                  {lang.label} ({lang.code})
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-3 pt-6">
            <Switch
              id={`notify-${channel.id}`}
              checked={notifySubscribers}
              onCheckedChange={setNotifySubscribers}
            />
            <Label htmlFor={`notify-${channel.id}`}>Notify subscribers</Label>
          </div>

          <div className="flex items-center gap-3 pt-6">
            <Switch
              id={`subs-${channel.id}`}
              checked={defaultSubtitles}
              onCheckedChange={setDefaultSubtitles}
            />
            <Label htmlFor={`subs-${channel.id}`}>Auto-include clip subtitles (CC)</Label>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`paid-${channel.id}`}>Default Paid Promotion</Label>
            <select
              id={`paid-${channel.id}`}
              value={defaultPaidPromo}
              onChange={(e) => setDefaultPaidPromo(e.target.value as "not_decided" | "yes" | "no")}
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="not_decided">Not decided (ask per video)</option>
              <option value="no">No</option>
              <option value="yes">Yes</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`synth-${channel.id}`}>Default Altered / Synthetic Media</Label>
            <select
              id={`synth-${channel.id}`}
              value={defaultSynthetic}
              onChange={(e) => setDefaultSynthetic(e.target.value as "not_decided" | "yes" | "no")}
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="not_decided">Not decided (ask per video)</option>
              <option value="no">No</option>
              <option value="yes">Yes</option>
            </select>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`kids-${channel.id}`}>Default Audience (Made for Kids)</Label>
            <select
              id={`kids-${channel.id}`}
              value={defaultMadeForKids}
              onChange={(e) =>
                setDefaultMadeForKids(e.target.value as "not_decided" | "yes" | "no")
              }
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            >
              <option value="not_decided">Not decided (ask per video)</option>
              <option value="no">No, not made for kids</option>
              <option value="yes">Yes, made for kids</option>
            </select>
          </div>

          <div className="flex items-end justify-end gap-2 sm:col-span-2 lg:col-span-3">
            <Button type="button" variant="outline" onClick={onToggleEdit} disabled={saving}>
              Cancel
            </Button>
            <Button type="submit" disabled={saving}>
              {saving && <Loader2 className="size-4 animate-spin" />}
              Save Channel Defaults
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

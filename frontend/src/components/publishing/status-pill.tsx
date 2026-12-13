"use client";

import { AlertCircle, CheckCircle2, Clock, Loader2, PauseCircle, XCircle } from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { STATUS_META, type YoutubePublicationStatus } from "@/lib/youtube-publishing";
import { cn } from "@/lib/utils";

export function PublicationStatusBadge({ status }: { status: YoutubePublicationStatus }) {
  const meta = STATUS_META[status] ?? { label: status, tone: "neutral" as const };
  const toneClass = {
    neutral: "border-border bg-muted/60 text-muted-foreground",
    active: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300",
    success: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    warning: "border-orange-500/40 bg-orange-500/10 text-orange-700 dark:text-orange-300",
    danger: "border-destructive/40 bg-destructive/10 text-destructive",
  }[meta.tone];

  const Icon =
    status === "uploading" || status === "processing" || status === "publishing" || status === "queued" || status === "uploaded"
      ? Loader2
      : status === "scheduled"
        ? Clock
        : status === "published"
          ? CheckCircle2
          : status === "paused"
            ? PauseCircle
            : status === "cancelled"
              ? XCircle
              : status === "failed" || status === "connection_expired" || status === "needs_attention"
                ? AlertCircle
                : Clock;

  const spinning = status === "uploading" || status === "processing" || status === "publishing";

  return (
    <Badge variant="outline" className={cn("inline-flex items-center gap-1.5 font-medium", toneClass)}>
      <Icon className={cn("size-3.5", spinning && "animate-spin")} aria-hidden="true" />
      <span>{meta.label}</span>
    </Badge>
  );
}

"use client";

import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export function DataFetchingLoader({
  label = "Fetching data…",
  sublabel = "Syncing studio workspace",
  compact = false,
  className,
}: {
  label?: string;
  sublabel?: string;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={label}
      className={cn(
        "flex w-full flex-col items-center justify-center text-center",
        compact ? "min-h-[200px] py-8" : "min-h-[52vh] px-4 py-16",
        className,
      )}
    >
      <div className="relative flex size-16 items-center justify-center">
        <span
          aria-hidden
          className="absolute inset-0 rounded-full border-2 border-brand/20"
        />
        <span
          aria-hidden
          className="absolute inset-0 animate-spin rounded-full border-2 border-transparent border-t-brand border-r-brand/60 motion-reduce:animate-none"
        />
        <span
          aria-hidden
          className="flex size-10 items-center justify-center rounded-full bg-brand/10 ring-1 ring-brand/25"
        >
          <span className="flex items-end gap-1">
            <span className="h-3 w-1 animate-pulse rounded-full bg-brand [animation-delay:0ms] motion-reduce:animate-none" />
            <span className="h-4.5 w-1 animate-pulse rounded-full bg-brand [animation-delay:150ms] motion-reduce:animate-none" />
            <span className="h-2.5 w-1 animate-pulse rounded-full bg-brand [animation-delay:300ms] motion-reduce:animate-none" />
          </span>
        </span>
      </div>
      <p className="mt-4 text-sm font-semibold tracking-tight text-foreground">{label}</p>
      {sublabel && <p className="mt-1 text-xs text-muted-foreground">{sublabel}</p>}
    </div>
  );
}

export function PageLoading({ label }: { label?: string } = {}) {
  const t = useTranslations("library");
  return (
    <DataFetchingLoader
      label={label ?? t("loadingEllipsis")}
      sublabel="Loading studio data…"
    />
  );
}

export function PageError({ message, retry }: { message: string; retry?: () => void }) {
  const t = useTranslations("library");
  return <div role="alert" className="mx-auto max-w-xl space-y-4 px-4 py-12 text-center">
    <h1 className="text-2xl font-semibold">{t("somethingWrong")}</h1>
    <p className="text-muted-foreground">{message}</p>
    {retry && <Button variant="outline" onClick={retry}>{t("tryAgain")}</Button>}
  </div>;
}

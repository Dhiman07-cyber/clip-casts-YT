"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2, CircleAlert, Download, HardDrive, Loader2, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";

type CheckResult = {
  component: string;
  ok: boolean;
  optional?: boolean;
  status: string;
  detail: string;
};

type SetupStatus = {
  ready_for_clipping: boolean;
  setup_completed: boolean;
  checks: Record<string, CheckResult>;
  hardware?: {
    cpu_count?: number;
    ram_total_bytes?: number | null;
    ram_available_bytes?: number | null;
    ram_used_percent?: number | null;
    disk_total_bytes?: number | null;
    disk_available_bytes?: number | null;
  };
};

type ResourceSummary = {
  hardware: {
    cpu_count?: number;
    cpu_load_1m?: number | null;
    cpu_load_per_core?: number | null;
    ram_total_bytes?: number | null;
    ram_available_bytes?: number | null;
    ram_used_percent?: number | null;
    container_memory_limit_bytes?: number | null;
    container_memory_used_bytes?: number | null;
    container_memory_used_percent?: number | null;
    ram_scope?: string;
    disk_total_bytes?: number | null;
    disk_available_bytes?: number | null;
    disk_used_bytes?: number | null;
    disk_scope?: string;
  };
  measurement_scope?: {
    ram?: string;
    disk?: string;
    host_drive?: string;
    wsl2_virtual_disk?: string;
    docker_virtual_disk?: string;
    container_filesystem?: string;
    docker_volume?: string;
    host_drive_capacity?: string;
    docker_virtual_disk_line?: string;
    display_lines?: string[];
  };
  disk_measurements?: Record<
    string,
    {
      scope?: string;
      label?: string;
      path?: string;
      total_bytes?: number | null;
      available_bytes?: number | null;
      used_bytes?: number | null;
      detail?: string;
    }
  >;
  pipeline: {
    active_jobs: number;
    queued_jobs: number;
    current_stages: string[];
    worker_max_jobs: number;
    worker_cpu_limit: string;
  };
  storage: {
    temp_storage_bytes: number;
    managed_bytes: number;
    pending_deletions: number;
    pending_cleanup_tasks: number;
    cleanup_status: string;
  };
  warnings: string[];
  status: string;
};

type StorageSummary = {
  managed_bytes: number;
  pending_deletions: number;
  disk: { total_bytes?: number | null; available_bytes?: number | null };
  categories: Record<string, { bytes: number; files: number }>;
};

const LABELS: Record<string, string> = {
  database: "Database (PostgreSQL)",
  redis: "Queue & Cache (Redis)",
  worker: "Video Worker",
  ffmpeg: "FFmpeg / FFprobe",
  yt_dlp: "Source Downloader (yt-dlp)",
  transcription: "Transcription (faster-whisper / Provider)",
  ai: "AI Analysis Provider",
  storage: "Storage & Disk Capacity",
  youtube: "YouTube Publishing (Optional)",
  mcp: "MCP Automation Server (Optional)",
};

function formatBytes(value?: number | null): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "Unknown";
  if (value < 1024) return `${value} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let num = value / 1024;
  let idx = 0;
  while (num >= 1024 && idx < units.length - 1) {
    num /= 1024;
    idx += 1;
  }
  return `${num.toFixed(1)} ${units[idx]}`;
}

export function SystemHealthPanel() {
  const [statusData, setStatusData] = useState<SetupStatus | null>(null);
  const [storageData, setStorageData] = useState<StorageSummary | null>(null);
  const [resourceData, setResourceData] = useState<ResourceSummary | null>(null);
  const [auditResult, setAuditResult] = useState<{ orphan_count: number; reclaimable_bytes: number; dry_run: boolean } | null>(null);
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [downloadingDiag, setDownloadingDiag] = useState(false);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [statusRes, storageRes, resourceRes] = await Promise.all([
        fetch("/api/system/setup/status", { cache: "no-store" }),
        fetch("/api/system/storage", { cache: "no-store" }).catch(() => null),
        fetch("/api/system/resources", { cache: "no-store" }).catch(() => null),
      ]);
      if (statusRes.ok) {
        setStatusData(await statusRes.json());
      }
      if (storageRes && storageRes.ok) {
        setStorageData(await storageRes.json());
      }
      if (resourceRes && resourceRes.ok) {
        setResourceData(await resourceRes.json());
      }
    } catch {
      // Non-fatal: static SSR page continues showing component state.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // Modest 15s refresh ONLY while a heavy job is actively processing and tab is visible.
  const activeJobCount = resourceData?.pipeline.active_jobs ?? 0;
  useEffect(() => {
    if (activeJobCount <= 0) return;
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void loadAll();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [activeJobCount, loadAll]);

  async function retestComponent(comp: string) {
    setTestingKey(comp);
    try {
      const res = await fetch(`/api/system/setup/test/${encodeURIComponent(comp)}`, {
        method: "POST",
      });
      if (res.ok) {
        const result: CheckResult = await res.json();
        setStatusData((prev) =>
          prev
            ? {
                ...prev,
                checks: { ...prev.checks, [comp]: result },
              }
            : prev,
        );
      }
    } finally {
      setTestingKey(null);
    }
  }

  async function handleExportDiagnostics() {
    setDownloadingDiag(true);
    try {
      const res = await fetch("/api/system/diagnostics", { cache: "no-store" });
      if (!res.ok) return;
      const json = await res.json();
      const blob = new Blob([JSON.stringify(json, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `clipscast-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } finally {
      setDownloadingDiag(false);
    }
  }

  async function runOrphanAudit(apply = false) {
    const res = await fetch(`/api/system/storage/reconcile?apply=${apply ? "true" : "false"}`, {
      method: "POST",
    });
    if (res.ok) {
      setAuditResult(await res.json());
      if (apply) {
        void loadAll();
      }
    }
  }

  if (loading && !statusData) {
    return (
      <section aria-label="Live runtime diagnostics" className="mt-8 rounded-2xl border bg-background p-6">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />
          Checking live runtime services...
        </div>
      </section>
    );
  }

  if (!statusData) {
    return null;
  }

  return (
    <section aria-label="Live runtime diagnostics" className="mt-8 space-y-6">
      {resourceData && (
        <div className="rounded-2xl border bg-background p-6 sm:p-8">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-semibold">System Resources &amp; Pipeline</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Conservative hardware headroom ({resourceData.pipeline.worker_max_jobs} worker slot,{" "}
                {resourceData.pipeline.worker_cpu_limit} CPU limit).
              </p>
            </div>
            <span
              className={`rounded-full px-3 py-1 text-xs font-semibold capitalize ${
                resourceData.status === "healthy"
                  ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200"
                  : "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200"
              }`}
            >
              {resourceData.status}
            </span>
          </div>

          {resourceData.warnings.length > 0 && (
            <div className="mt-4 rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
              {resourceData.warnings.join(" ")}
            </div>
          )}

          <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-6">
            <div className="rounded-xl border p-3">
              <div className="text-xs text-muted-foreground">Active Jobs</div>
              <div className="mt-1 text-base font-semibold">{resourceData.pipeline.active_jobs}</div>
              <div className="text-[11px] text-muted-foreground">
                Queued: {resourceData.pipeline.queued_jobs}
              </div>
            </div>
            <div className="rounded-xl border p-3">
              <div className="text-xs text-muted-foreground">Current Stage</div>
              <div className="mt-1 text-sm font-semibold capitalize truncate">
                {resourceData.pipeline.current_stages.length > 0
                  ? resourceData.pipeline.current_stages.join(", ")
                  : "Idle"}
              </div>
              <div className="text-[11px] text-muted-foreground">
                Load: {resourceData.hardware.cpu_load_1m ?? "—"} / {resourceData.hardware.cpu_count ?? "—"} CPU
              </div>
            </div>
            <div className="rounded-xl border p-3">
              <div className="text-xs text-muted-foreground">Host VM RAM Free</div>
              <div className="mt-1 text-base font-semibold">
                {formatBytes(resourceData.hardware.ram_available_bytes)}
              </div>
              <div className="text-[11px] text-muted-foreground">
                Host VM used: {resourceData.hardware.ram_used_percent ?? "—"}%
                {resourceData.hardware.container_memory_used_percent != null
                  ? ` · API container: ${resourceData.hardware.container_memory_used_percent}%`
                  : ""}
              </div>
            </div>
            <div className="rounded-xl border p-3">
              <div className="text-xs text-muted-foreground">Docker Virtual Disk Free</div>
              <div className="mt-1 text-base font-semibold">
                {formatBytes(resourceData.hardware.disk_available_bytes)}
              </div>
              <div className="text-[11px] text-muted-foreground">
                Virtual disk total: {formatBytes(resourceData.hardware.disk_total_bytes)}
              </div>
            </div>
            <div className="rounded-xl border p-3">
              <div className="text-xs text-muted-foreground">Temp Storage</div>
              <div className="mt-1 text-base font-semibold">
                {formatBytes(resourceData.storage.temp_storage_bytes)}
              </div>
              <div className="text-[11px] text-muted-foreground">
                Managed: {formatBytes(resourceData.storage.managed_bytes)}
              </div>
            </div>
            <div className="rounded-xl border p-3">
              <div className="text-xs text-muted-foreground">Temp Cleanup</div>
              <div className="mt-1 text-base font-semibold capitalize">
                {resourceData.storage.cleanup_status}
              </div>
              <div className="text-[11px] text-muted-foreground">
                Pending: {resourceData.storage.pending_deletions + resourceData.storage.pending_cleanup_tasks}
              </div>
            </div>
          </div>
          <div className="mt-3 space-y-1 text-[11px] text-muted-foreground">
            {(resourceData.measurement_scope?.display_lines ?? [
              "Host drive capacity: Not available from container",
              `Docker virtual disk: ${formatBytes(resourceData.hardware.disk_available_bytes)} available of ${formatBytes(resourceData.hardware.disk_total_bytes)} total`,
            ]).map((line) => (
              <p key={line} className="font-medium text-foreground/80">
                {line}
              </p>
            ))}
            <p>
              RAM is measured for the Docker host VM (WSL2) and for this API container separately.
              The Docker virtual disk figure is the filesystem capacity visible inside the container;
              it is not the physical Windows host drive (C:). The WSL2 virtual disk backing Docker is
              not separately measurable from inside a container, and named Docker volumes share the
              same Docker virtual disk capacity without per-volume quotas.
            </p>
          </div>
        </div>
      )}

      <div className="rounded-2xl border bg-background p-6 sm:p-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-semibold">Live Runtime Health &amp; Dependencies</h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Real-time status of local processing, queue, AI, and optional integrations.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link
              href="/setup"
              className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium hover:bg-muted"
            >
              <ShieldCheck aria-hidden="true" className="size-4" />
              Setup Wizard
            </Link>
            <button
              type="button"
              onClick={() => void loadAll()}
              className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium hover:bg-muted"
            >
              <RefreshCw aria-hidden="true" className="size-4" />
              Refresh
            </button>
            <button
              type="button"
              disabled={downloadingDiag}
              onClick={() => void handleExportDiagnostics()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-foreground px-3 py-1.5 text-sm font-medium text-background hover:opacity-90 disabled:opacity-50"
            >
              <Download aria-hidden="true" className="size-4" />
              {downloadingDiag ? "Preparing..." : "Export Safe Diagnostics"}
            </button>
          </div>
        </div>

        <div className="mt-6 divide-y">
          {Object.entries(statusData.checks).map(([key, check]) => {
            const badgeStyle = check.ok
              ? check.optional && !check.status.startsWith("configured") && check.status !== "available"
                ? "bg-muted text-muted-foreground"
                : "bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200"
              : "bg-red-100 text-red-900 dark:bg-red-950/60 dark:text-red-200";
            return (
              <div key={key} className="flex flex-wrap items-center justify-between gap-3 py-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    {check.ok ? (
                      <CheckCircle2 aria-hidden="true" className="size-4 shrink-0 text-emerald-600" />
                    ) : (
                      <CircleAlert aria-hidden="true" className="size-4 shrink-0 text-red-600" />
                    )}
                    <span className="font-medium text-sm">{LABELS[key] || key}</span>
                  </div>
                  <p className="mt-0.5 pl-6 text-xs text-muted-foreground">{check.detail}</p>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold capitalize ${badgeStyle}`}>
                    {check.status.replace(/_/g, " ")}
                  </span>
                  <button
                    type="button"
                    disabled={testingKey === key}
                    onClick={() => void retestComponent(key)}
                    className="rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:opacity-50"
                  >
                    {testingKey === key ? "Testing..." : "Test"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {storageData && (
        <div className="rounded-2xl border bg-background p-6 sm:p-8">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <HardDrive aria-hidden="true" className="size-5 text-muted-foreground" />
              <div>
                <h2 className="text-lg font-semibold">Managed Storage &amp; Cleanup</h2>
                <p className="text-xs text-muted-foreground">
                  Managed usage: {formatBytes(storageData.managed_bytes)} · Disk free:{" "}
                  {formatBytes(storageData.disk?.available_bytes)} · Pending deletions:{" "}
                  {storageData.pending_deletions}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void runOrphanAudit(false)}
                className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-muted"
              >
                Dry-run Orphan Check
              </button>
              {auditResult && auditResult.orphan_count > 0 && auditResult.dry_run && (
                <button
                  type="button"
                  onClick={() => void runOrphanAudit(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-red-300 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-900 hover:bg-red-100"
                >
                  <Trash2 aria-hidden="true" className="size-3.5" />
                  Clean {auditResult.orphan_count} Orphans ({formatBytes(auditResult.reclaimable_bytes)})
                </button>
              )}
            </div>
          </div>

          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4">
            {Object.entries(storageData.categories).map(([cat, info]) => (
              <div key={cat} className="rounded-xl border p-3">
                <div className="text-xs text-muted-foreground capitalize">{cat.replace(/-/g, " ")}</div>
                <div className="mt-1 text-sm font-semibold">{formatBytes(info.bytes)}</div>
                <div className="text-[11px] text-muted-foreground">{info.files} file(s)</div>
              </div>
            ))}
          </div>

          {auditResult && (
            <p className="mt-4 rounded-lg border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
              {auditResult.dry_run
                ? `Dry-run audit found ${auditResult.orphan_count} unreferenced expired item(s) (${formatBytes(auditResult.reclaimable_bytes)} reclaimable). Active jobs, transcripts, and paused downloads are protected.`
                : `Cleanup queued/applied. Reconciled ${auditResult.orphan_count} unreferenced item(s).`}
            </p>
          )}
        </div>
      )}
    </section>
  );
}


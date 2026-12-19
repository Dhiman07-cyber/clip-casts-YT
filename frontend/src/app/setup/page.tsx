"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import Image from "next/image";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  CheckCircle2,
  CircleAlert,
  Cpu,
  Database,
  FileVideo,
  HardDrive,
  Loader2,
  Mic,
  Sparkles,
  Youtube,
} from "lucide-react";

type CheckItem = {
  component: string;
  ok: boolean;
  optional?: boolean;
  status: string;
  detail: string;
};

type SetupState = {
  ready_for_clipping: boolean;
  setup_completed: boolean;
  checks: Record<string, CheckItem>;
  hardware?: {
    cpu_count?: number;
    ram_total_bytes?: number | null;
    ram_available_bytes?: number | null;
    disk_total_bytes?: number | null;
    disk_available_bytes?: number | null;
    disk_scope?: string;
  };
  measurement_scope?: {
    display_lines?: string[];
    docker_virtual_disk_line?: string;
  };
};

const WIZARD_STEPS = [
  {
    id: "welcome",
    title: "1. Welcome to Clips-Cast-YT",
    description:
      "Self-hosted AI video clipping studio, caption renderer, analytics hub, and multi-channel YouTube publishing workspace. Let's validate your local environment in plain language.",
    components: [] as string[],
    icon: Sparkles,
  },
  {
    id: "environment",
    title: "2. Database & Queue Validation",
    description:
      "Verifies PostgreSQL persistence and Redis background queues so video downloads, checkpoints, and publishing survive restarts.",
    components: ["database", "redis", "worker"],
    icon: Database,
  },
  {
    id: "ai",
    title: "3. AI Provider Configuration",
    description:
      "Checks that an AI model key (Gemini, OpenAI, Anthropic, OpenRouter, or local Ollama) is configured in .env for clip analysis and metadata preparation.",
    components: ["ai"],
    icon: Cpu,
  },
  {
    id: "media",
    title: "4. Video Processing Dependencies",
    description:
      "Confirms FFmpeg/FFprobe and yt-dlp are available for metadata preflight, safe downloads, and vertical 9:16 rendering.",
    components: ["ffmpeg", "yt_dlp"],
    icon: FileVideo,
  },
  {
    id: "transcription",
    title: "5. Transcription Engine",
    description:
      "Verifies your CPU-friendly local faster-whisper INT8 model or configured cloud transcription provider.",
    components: ["transcription"],
    icon: Mic,
  },
  {
    id: "storage",
    title: "6. Storage & Disk Space",
    description:
      "Confirms your temporary scratch directory is writable and checks available disk headroom for multi-minute source videos.",
    components: ["storage"],
    icon: HardDrive,
  },
  {
    id: "youtube",
    title: "7. Optional YouTube Publishing",
    description:
      "Only required if you want to upload and schedule Shorts directly to your YouTube channels. You can skip this step and generate clips normally.",
    components: ["youtube"],
    icon: Youtube,
  },
  {
    id: "mcp",
    title: "8. Optional MCP Automation",
    description:
      "Connect OpenCode or Claude to prepare metadata, inspect clips, and draft publishing schedules for your confirmation.",
    components: ["mcp"],
    icon: Bot,
  },
  {
    id: "final",
    title: "9. Final Health Check",
    description:
      "Review overall readiness and save setup status before heading into Clips-Cast-YT Studio.",
    components: [] as string[],
    icon: CheckCircle2,
  },
] as const;

export default function SetupWizardPage() {
  const [stepIndex, setStepIndex] = useState(0);
  const [state, setState] = useState<SetupState | null>(null);
  const [loading, setLoading] = useState(true);
  const [testing, setTesting] = useState<string | null>(null);
  const [savingComplete, setSavingComplete] = useState(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/system/setup/status", { cache: "no-store" });
      if (res.ok) {
        setState(await res.json());
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  async function testOne(comp: string) {
    setTesting(comp);
    try {
      const res = await fetch(`/api/system/setup/test/${encodeURIComponent(comp)}`, {
        method: "POST",
      });
      if (res.ok) {
        const result: CheckItem = await res.json();
        setState((prev) =>
          prev ? { ...prev, checks: { ...prev.checks, [comp]: result } } : prev,
        );
      }
    } finally {
      setTesting(null);
    }
  }

  async function markComplete() {
    setSavingComplete(true);
    setSavedNotice(null);
    try {
      const res = await fetch("/api/system/preferences", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setup_completed: true, preferences: {} }),
      });
      if (res.ok) {
        setState((prev) => (prev ? { ...prev, setup_completed: true } : prev));
        setSavedNotice("Setup marked complete for your workspace.");
      } else if (res.status === 401) {
        setSavedNotice("Sign in inside the Studio to save per-user preferences.");
      } else {
        setSavedNotice("Could not save setup state cleanly; you can still continue to Studio.");
      }
    } finally {
      setSavingComplete(false);
    }
  }

  const currentStep = WIZARD_STEPS[stepIndex];
  const Icon = currentStep.icon;

  return (
    <main className="min-h-screen bg-canvas text-foreground">
      <header className="border-b bg-background">
        <div className="mx-auto flex h-16 max-w-4xl items-center justify-between px-6">
          <Link href="/" className="flex items-center gap-2.5">
            <Image src="/logo.png" alt="" width={24} height={24} className="rounded-lg dark:invert" />
            <span className="font-display text-lg font-bold">Clips-Cast-YT</span>
          </Link>
          <div className="flex items-center gap-4 text-sm">
            <Link href="/status" className="text-muted-foreground hover:text-foreground">
              System Status
            </Link>
            <Link href="/" className="font-medium hover:underline">
              Open Studio
            </Link>
          </div>
        </div>
      </header>

      <div className="mx-auto max-w-4xl px-6 py-10">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h1 className="font-display text-2xl font-bold tracking-tight sm:text-3xl">
              First-Run Setup Wizard
            </h1>
            <p className="mt-1 text-sm text-muted-foreground">
              Guided validation of your local engine, transcription, storage, and optional integrations.
            </p>
          </div>
          {state && (
            <span
              className={`rounded-full px-3 py-1 text-xs font-semibold ${
                state.ready_for_clipping
                  ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200"
                  : "bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200"
              }`}
            >
              {state.ready_for_clipping ? "Core Pipeline Ready" : "Action Needed Before Clipping"}
            </span>
          )}
        </div>

        {/* Step selector pills */}
        <nav aria-label="Setup steps" className="mt-6 flex flex-wrap gap-2">
          {WIZARD_STEPS.map((step, idx) => {
            const active = idx === stepIndex;
            const compChecks = step.components.map((c) => state?.checks?.[c]).filter(Boolean);
            const allGood = compChecks.length > 0 && compChecks.every((c) => c?.ok);
            return (
              <button
                key={step.id}
                type="button"
                onClick={() => setStepIndex(idx)}
                className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition ${
                  active
                    ? "border-foreground bg-foreground text-background"
                    : "bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {allGood && <CheckCircle2 aria-hidden="true" className="size-3.5 text-emerald-500" />}
                {step.title.split(".")[0]}
              </button>
            );
          })}
        </nav>

        <section className="mt-6 rounded-2xl border bg-background p-6 sm:p-8">
          <div className="flex items-start gap-3">
            <div className="rounded-xl border bg-muted/50 p-2.5">
              <Icon aria-hidden="true" className="size-5" />
            </div>
            <div className="flex-1">
              <h2 className="text-lg font-semibold">{currentStep.title}</h2>
              <p className="mt-1 text-sm leading-relaxed text-muted-foreground">
                {currentStep.description}
              </p>
            </div>
          </div>

          {loading && !state ? (
            <div className="mt-6 flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 aria-hidden="true" className="size-4 animate-spin" />
              Checking configuration...
            </div>
          ) : (
            <div className="mt-6 space-y-3">
              {currentStep.id === "welcome" && state?.hardware && (
                <div className="rounded-xl border bg-muted/30 p-4 text-sm">
                  <p className="font-medium">Detected Runtime Environment (Docker / WSL2)</p>
                  <p className="mt-1 text-muted-foreground">
                    CPU threads: {state.hardware.cpu_count ?? "Unknown"} · Host VM RAM available:{" "}
                    {state.hardware.ram_available_bytes
                      ? `${(state.hardware.ram_available_bytes / (1024 ** 3)).toFixed(2)} GiB`
                      : "Unknown"}
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    Host drive capacity: Not available from container
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    {state.measurement_scope?.docker_virtual_disk_line ??
                      `Docker virtual disk: ${
                        state.hardware.disk_available_bytes
                          ? `${(state.hardware.disk_available_bytes / (1024 ** 3)).toFixed(1)} GiB available`
                          : "Not measurable from container"
                      }`}
                  </p>
                  <p className="mt-2 text-xs text-muted-foreground">
                    Disk figures describe the Docker virtual disk visible inside the container, not
                    the physical Windows host drive. The WSL2 virtual disk backing Docker is not
                    separately measurable from inside a container.
                  </p>
                </div>
              )}

              {currentStep.components.map((comp) => {
                const check = state?.checks?.[comp];
                if (!check) return null;
                return (
                  <div
                    key={comp}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-4"
                  >
                    <div>
                      <div className="flex items-center gap-2">
                        {check.ok ? (
                          <CheckCircle2 aria-hidden="true" className="size-4 text-emerald-600" />
                        ) : (
                          <CircleAlert aria-hidden="true" className="size-4 text-red-600" />
                        )}
                        <span className="font-medium text-sm capitalize">
                          {comp.replace(/_/g, " ")}
                        </span>
                        {check.optional && (
                          <span className="rounded bg-muted px-2 py-0.5 text-[11px] text-muted-foreground">
                            Optional
                          </span>
                        )}
                      </div>
                      <p className="mt-1 pl-6 text-xs text-muted-foreground">{check.detail}</p>
                    </div>
                    <button
                      type="button"
                      disabled={testing === comp}
                      onClick={() => void testOne(comp)}
                      className="rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-50"
                    >
                      {testing === comp ? "Testing..." : `Test ${comp.replace(/_/g, " ")}`}
                    </button>
                  </div>
                );
              })}

              {currentStep.id === "final" && state && (
                <div className="space-y-4">
                  <div className="grid gap-2 sm:grid-cols-2">
                    {Object.entries(state.checks).map(([key, item]) => (
                      <div key={key} className="flex items-center justify-between rounded-lg border px-3 py-2 text-xs">
                        <span className="font-medium capitalize">{key.replace(/_/g, " ")}</span>
                        <span className={item.ok ? "text-emerald-700 dark:text-emerald-300" : "text-red-700 dark:text-red-300"}>
                          {item.status.replace(/_/g, " ")}
                        </span>
                      </div>
                    ))}
                  </div>
                  <div className="flex flex-wrap items-center gap-3 pt-2">
                    <button
                      type="button"
                      disabled={savingComplete}
                      onClick={() => void markComplete()}
                      className="inline-flex items-center gap-2 rounded-lg bg-foreground px-4 py-2 text-sm font-medium text-background hover:opacity-90 disabled:opacity-50"
                    >
                      {savingComplete ? "Saving..." : "Mark Setup Complete"}
                    </button>
                    <Link
                      href="/settings"
                      className="inline-flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium hover:bg-muted"
                    >
                      Customize App Settings
                    </Link>
                  </div>
                  {savedNotice && <p className="text-xs text-muted-foreground">{savedNotice}</p>}
                </div>
              )}
            </div>
          )}

          <div className="mt-8 flex items-center justify-between border-t pt-5">
            <button
              type="button"
              disabled={stepIndex === 0}
              onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
              className="inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium hover:bg-muted disabled:opacity-40"
            >
              <ArrowLeft aria-hidden="true" className="size-4" />
              Previous
            </button>
            {stepIndex < WIZARD_STEPS.length - 1 ? (
              <button
                type="button"
                onClick={() => setStepIndex((i) => Math.min(WIZARD_STEPS.length - 1, i + 1))}
                className="inline-flex items-center gap-1.5 rounded-lg bg-foreground px-4 py-1.5 text-sm font-medium text-background hover:opacity-90"
              >
                Next
                <ArrowRight aria-hidden="true" className="size-4" />
              </button>
            ) : (
              <Link
                href="/"
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-1.5 text-sm font-medium text-white hover:bg-emerald-700"
              >
                Go to Studio
                <ArrowRight aria-hidden="true" className="size-4" />
              </Link>
            )}
          </div>
        </section>
      </div>
    </main>
  );
}


"use client";

import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import Link from "next/link";
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  Copy,
  Download,
  KeyRound,
  Layers,
  Loader2,
  Plus,
  Send,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  Youtube,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { authClient, useSession } from "@/lib/auth-client";
import { useCopyText } from "@/lib/copy-text";
import { GITHUB_URL } from "@/lib/site";
import {
  downloadTextFile,
  getSelfHostUrls,
  KeyClientSetup,
  mcpSnippets,
  Snippet,
} from "@/components/mcp-setup";
import { AssistantConnect } from "@/components/assistant-connect";
import { apiKeyKeys, useApiKeys, type ApiKey } from "@/lib/queries/settings-api-keys";

const DOCS = [
  { labelKey: "docsMcp", href: `${GITHUB_URL}/blob/main/mcp/README.md` },
  { labelKey: "docsRest", href: `${GITHUB_URL}/blob/main/docs/api-reference.md#authenticating-with-api-keys` },
] as const;

const NO_KEYS: ApiKey[] = [];
const KEY_PRESETS = ["OpenCode", "Claude Desktop", "Claude Code", "Cursor", "Automation"] as const;

const MULTI_LINK_PROMPT = `Here are my videos to clip and batch-publish to YouTube:
1. <PASTE VIDEO LINK 1> (Genre: Gaming, Language: en)
2. <PASTE VIDEO LINK 2> (Genre: Science & Technology, Language: en)
3. <PASTE VIDEO LINK 3> (Genre: People & Blogs, Language: hi)

Please:
1. Call clipscast_youtube_list_channels and clipscast_youtube_list_categories to get my channel IDs and exact YouTube category IDs.
2. Launch parallel clipping tasks (via sub-agents or clipscast_create_clip_tasks_batch), tagging each task with its YouTube category and language.
3. Wait for all clipping tasks to finish with clipscast_wait_for_tasks.
4. Craft catchy YouTube titles, SEO descriptions, tags, and enable auto_subtitles=true, then batch-schedule them onto the matching YouTube channels grouped by genre via clipscast_youtube_schedule_batch.`;

const LOCAL_UPLOAD_PROMPT = `Upload these local finished video files from my machine and schedule them onto my YouTube channels:
- <PATH_TO_VIDEO_1.mp4> (Genre: Gaming, Language: en)
- <PATH_TO_VIDEO_2.mp4> (Genre: Entertainment, Language: en)

Please:
1. Upload each file using clipscast_upload_video to obtain its upload:// reference.
2. Check channels with clipscast_youtube_list_channels and category IDs with clipscast_youtube_list_categories.
3. Schedule all uploads in one batch via clipscast_youtube_schedule_batch with titles, SEO descriptions, tags, and split_evenly (or matching channels by genre).`;

const TOOL_CATALOG = [
  {
    group: "Parallel Clipping & Creation",
    tools: [
      "clipscast_create_clip_task — Start one video (supports YT category, language, channel & auto-schedule presets)",
      "clipscast_create_clip_tasks_batch — Launch 1–15 YouTube links concurrently (or via parallel sub-agents)",
      "clipscast_wait_for_tasks — Poll multiple task IDs in parallel until all clips finish rendering",
      "clipscast_list_tasks / clipscast_get_task / clipscast_list_clips / clipscast_download_clip / clipscast_export_clip",
    ],
  },
  {
    group: "YouTube Batch Upload & Channels",
    tools: [
      "clipscast_upload_video — Stream a local .mp4/.mov/.mkv file (stdio mode) to get upload://...",
      "clipscast_youtube_list_channels / clipscast_youtube_list_categories / clipscast_youtube_quota",
      "clipscast_youtube_list_ready_clips — Fetch all completed clips ready for publishing",
      "clipscast_youtube_schedule_batch — Assign per channel, split evenly, or publish to all channels with SEO, languages & SRT subtitles",
      "clipscast_youtube_list_batches / clipscast_youtube_batch_action / clipscast_youtube_list_items / clipscast_youtube_update_item / clipscast_youtube_item_action",
    ],
  },
] as const;

function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString();
}

export default function ApiKeysPage() {
  const t = useTranslations("settings");
  const copyText = useCopyText();
  const newKeyRef = useRef<HTMLElement>(null);
  const { data: session, isPending, refetch } = useSession();
  const queryClient = useQueryClient();
  const keysQuery = useApiKeys(session?.user?.id);
  const keys = keysQuery.data ?? NO_KEYS;
  const isFetching = keysQuery.isPending;
  const [actionError, setError] = useState<string | null>(null);
  const error = actionError ?? (keysQuery.isError ? t("apiKeys.loadFailed") : null);
  const [name, setName] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [isSendingVerification, setIsSendingVerification] = useState(false);
  const [verificationSent, setVerificationSent] = useState(false);
  const [opencodeStyle, setOpencodeStyle] = useState<"remote" | "remoteV2" | "local">("remote");
  const [promptTab, setPromptTab] = useState<"links" | "files">("links");
  const [healthState, setHealthState] = useState<{
    checking: boolean;
    checked: boolean;
    backendOk: boolean;
    oauthConfigured: boolean;
    channelCount: number;
    error?: string;
  }>({ checking: false, checked: false, backendOk: false, oauthConfigured: false, channelCount: 0 });
  const emailVerified = session?.user?.emailVerified === true;

  const localUrls = getSelfHostUrls();
  const placeholderSnippets = mcpSnippets(localUrls.mcpUrl, "YOUR_API_KEY", localUrls);
  const opencodePlaceholder =
    opencodeStyle === "remote"
      ? placeholderSnippets.opencodeRemote
      : opencodeStyle === "remoteV2"
        ? placeholderSnippets.opencodeRemoteV2
        : placeholderSnippets.opencodeLocal;

  useEffect(() => {
    const verificationError = new URLSearchParams(window.location.search).get("error");
    if (verificationError === "TOKEN_EXPIRED" || verificationError === "INVALID_TOKEN") {
      setError(t("apiKeys.invalidLink"));
    }
  }, [t]);

  const handleCheckConnection = async () => {
    setHealthState((prev) => ({ ...prev, checking: true, error: undefined }));
    try {
      const [statusRes, channelsRes] = await Promise.all([
        fetch("/api/integrations/youtube/status"),
        fetch("/api/integrations/youtube/channels"),
      ]);
      const statusData = statusRes.ok ? await statusRes.json() : null;
      const channelsData = channelsRes.ok ? await channelsRes.json() : null;
      setHealthState({
        checking: false,
        checked: true,
        backendOk: statusRes.ok,
        oauthConfigured: Boolean(statusData?.oauth_configured),
        channelCount: Array.isArray(channelsData?.channels) ? channelsData.channels.length : 0,
        error: statusRes.ok ? undefined : `Backend returned HTTP ${statusRes.status}`,
      });
    } catch (err) {
      setHealthState({
        checking: false,
        checked: true,
        backendOk: false,
        oauthConfigured: false,
        channelCount: 0,
        error: err instanceof Error ? err.message : "Could not reach backend API",
      });
    }
  };

  const handleSendVerification = async () => {
    if (!session?.user.email) return;
    setIsSendingVerification(true);
    setError(null);
    try {
      const result = await authClient.sendVerificationEmail({
        email: session.user.email,
        callbackURL: "/settings/api-keys",
      });
      if (result.error) throw new Error(result.error.message || t("apiKeys.sendFailed"));
      setVerificationSent(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("apiKeys.sendFailed"));
    } finally {
      setIsSendingVerification(false);
    }
  };

  const loadKeys = () => queryClient.invalidateQueries({ queryKey: apiKeyKeys.all });

  const handleCreate = async () => {
    if (!emailVerified) return;
    setIsCreating(true);
    setError(null);
    setNewKey(null);
    setCopied(false);
    try {
      const response = await fetch("/api/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim() || t("apiKeys.defaultName") }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.detail || t("apiKeys.createFailed"));
      }
      // Shown once from component state: the plaintext never enters the query cache.
      setNewKey(data.api_key?.key ?? null);
      setName("");
      await loadKeys();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("apiKeys.createFailed"));
    } finally {
      setIsCreating(false);
    }
  };

  const revoke = useMutation({
    mutationFn: async (id: string) => {
      const response = await fetch(`/api/api-keys/${id}`, { method: "DELETE" });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data?.detail || t("apiKeys.revokeFailed"));
      }
      return id;
    },
    onMutate: () => setError(null),
    onSuccess: (deletedId) => {
      queryClient.setQueriesData<ApiKey[]>(
        { queryKey: apiKeyKeys.all },
        (current) => current?.filter((entry) => entry.id !== deletedId),
      );
      void loadKeys();
    },
    onError: (err) => setError(err instanceof Error ? err.message : t("apiKeys.revokeFailed")),
  });
  const handleRevoke = (id: string) => revoke.mutate(id);

  const handleCopy = async () => {
    if (!newKey) return;
    const outcome = await copyText(newKey, newKeyRef.current);
    if (outcome !== "copied") {
      setCopied(false);
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleCreateOpenChange = (open: boolean) => {
    setCreateOpen(open);
    if (!open) {
      // Shown once: closing the dialog forgets the key.
      setNewKey(null);
      setName("");
      setCopied(false);
    }
  };

  if (isPending) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center p-4">
        <Skeleton className="h-32 w-full max-w-xl" />
      </div>
    );
  }

  if (!session?.user) {
    return (
      <div className="min-h-screen bg-background">
        <div className="max-w-4xl mx-auto px-4 py-24 text-center">
          <p className="text-muted-foreground mb-4">{t("apiKeys.signIn")}</p>
          <Link href="/sign-in">
            <Button>{t("apiKeys.signInAction")}</Button>
          </Link>
        </div>
      </div>
    );
  }

  return (
    <main className="mx-auto w-full max-w-3xl px-4 py-8 sm:px-8 md:py-10">
      <div className="mb-8">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="font-display text-3xl font-bold tracking-tight">{t("apiKeys.title")}</h1>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" asChild>
              <Link href="/publishing">
                <Send className="mr-1.5 size-3.5" />
                Publishing Center
              </Link>
            </Button>
            <Button size="sm" onClick={() => setCreateOpen(true)} disabled={!emailVerified}>
              <Plus className="size-4" />
              New API Key
            </Button>
          </div>
        </div>
        <p className="mt-2 text-muted-foreground">
          {t.rich("apiKeys.intro", {
            brand: (chunks) => <span className="font-medium text-foreground">{chunks}</span>,
          })}
        </p>
        <div className="mt-3 flex flex-wrap gap-1.5">
          <Badge variant="secondary" className="gap-1 font-normal">
            <Layers className="size-3" />
            Parallel Multi-Video Sub-Agents
          </Badge>
          <Badge variant="secondary" className="gap-1 font-normal">
            <Youtube className="size-3" />
            Genre &amp; Multi-Channel Batching
          </Badge>
          <Badge variant="secondary" className="gap-1 font-normal">
            <Sparkles className="size-3" />
            OpenCode + Claude + Gemini Pipeline
          </Badge>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          {DOCS.map((doc) => (
            <Button key={doc.href} asChild size="sm" variant="outline">
              <a href={doc.href} target="_blank" rel="noreferrer">
                {t(`apiKeys.${doc.labelKey}`)}
                <ArrowUpRight className="size-3.5 opacity-60" aria-hidden />
              </a>
            </Button>
          ))}
        </div>
      </div>

      {error && (
        <Alert variant="destructive" className="mb-6">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {!emailVerified && (
        <Alert className="mb-6">
          <AlertDescription>
            <p className="font-medium">{t("apiKeys.verifyTitle")}</p>
            <p className="mt-1">{t("apiKeys.verifyBody", { email: session.user.email })}</p>
            {verificationSent && (
              <p role="status" className="mt-2">{t("apiKeys.verifySent")}</p>
            )}
            <div className="mt-3 flex flex-wrap gap-2">
              <Button variant="outline" onClick={handleSendVerification} disabled={isSendingVerification}>
                {isSendingVerification ? t("apiKeys.sending") : verificationSent ? t("apiKeys.resendVerification") : t("apiKeys.sendVerification")}
              </Button>
              <Button variant="ghost" onClick={() => void refetch()}>
                {t("apiKeys.verified")}
              </Button>
            </div>
          </AlertDescription>
        </Alert>
      )}

      <AssistantConnect />

      <section
        className="mb-8 overflow-hidden rounded-xl border bg-card"
        aria-labelledby="local-claude-setup-title"
      >
        <div className="flex flex-wrap items-start justify-between gap-3 border-b p-5">
          <div className="min-w-0 flex-1">
            <h2 id="local-claude-setup-title" className="flex items-center gap-2 text-sm font-semibold">
              <Terminal className="size-4 text-muted-foreground" />
              Connect OpenCode &amp; Claude (All-In-One Local Setup)
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Connect your external <strong>OpenCode</strong> or <strong>Claude</strong> app to{" "}
              <code className="rounded bg-muted px-1 py-0.5">{localUrls.mcpUrl}</code>. Your client uses its own model/credits to orchestrate multiple links, sub-agents, SEO, and YouTube batch uploads, while your server&apos;s Gemini API key handles video highlight selection.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={handleCheckConnection}
            disabled={healthState.checking}
          >
            {healthState.checking ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : healthState.checked && healthState.backendOk ? (
              <CheckCircle2 className="mr-1.5 size-3.5 text-emerald-600" />
            ) : null}
            {healthState.checking ? "Checking..." : "Test Local API"}
          </Button>
        </div>

        {healthState.checked && (
          <div className="flex flex-wrap items-center gap-2 border-b bg-muted/30 px-5 py-2.5 text-xs">
            {healthState.backendOk ? (
              <>
                <Badge variant="outline" className="border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">
                  API Online
                </Badge>
                <Badge variant="outline">
                  {healthState.channelCount} YouTube {healthState.channelCount === 1 ? "Channel" : "Channels"} Connected
                </Badge>
                <Badge variant="outline">
                  YouTube OAuth: {healthState.oauthConfigured ? "Configured" : "Not configured"}
                </Badge>
                <Badge variant="outline">
                  MCP: {localUrls.mcpUrl}
                </Badge>
              </>
            ) : (
              <span className="text-destructive">{healthState.error || "API unreachable"}</span>
            )}
          </div>
        )}

        <div className="space-y-4 p-5">
          <ol className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-3">
            <li className="rounded-lg border bg-muted/20 p-3">
              <p className="font-medium text-foreground">Step 1 · Create an API Key</p>
              <p className="mt-1">
                Click <strong>Create key</strong> below (choose OpenCode or Claude preset) — it fills your key right into a ready config file.
              </p>
            </li>
            <li className="rounded-lg border bg-muted/20 p-3">
              <p className="font-medium text-foreground">Step 2 · Save Config Once</p>
              <p className="mt-1">
                Paste the command or drop the downloaded JSON into OpenCode or Claude&apos;s config folder and restart the client.
              </p>
            </li>
            <li className="rounded-lg border bg-muted/20 p-3">
              <p className="font-medium text-foreground">Step 3 · Run Whole Pipelines</p>
              <p className="mt-1">
                Paste 2–5 YouTube links (or local MP4 paths) into OpenCode/Claude and ask it to clip in parallel and batch-upload by genre.
              </p>
            </li>
          </ol>

          <Tabs defaultValue="opencode">
            <TabsList className="h-auto w-full flex-wrap justify-start sm:w-fit">
              <TabsTrigger value="opencode">OpenCode (opencode.json)</TabsTrigger>
              <TabsTrigger value="claude-code-local">Claude Code</TabsTrigger>
              <TabsTrigger value="claude-desktop-local">Claude Desktop</TabsTrigger>
              <TabsTrigger value="stdio-local">Local Stdio (uvx)</TabsTrigger>
              <TabsTrigger value="starter-prompt">Starter Prompts</TabsTrigger>
            </TabsList>

            <TabsContent value="opencode" className="mt-3 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={opencodeStyle === "remote" ? "secondary" : "outline"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setOpencodeStyle("remote")}
                  >
                    Remote HTTP (OpenCode 1.x)
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={opencodeStyle === "remoteV2" ? "secondary" : "outline"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setOpencodeStyle("remoteV2")}
                  >
                    OpenCode 2.x (`mcp.servers`)
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={opencodeStyle === "local" ? "secondary" : "outline"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setOpencodeStyle("local")}
                  >
                    Local Stdio (MP4 Upload)
                  </Button>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  onClick={() => downloadTextFile("opencode.json", opencodePlaceholder)}
                >
                  <Download className="mr-1.5 size-3" />
                  Download Template
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Save to <code>~/.config/opencode/opencode.json</code> (Windows: <code>%USERPROFILE%\.config\opencode\opencode.json</code>) or <code>./opencode.json</code> in any project, replacing <code>YOUR_API_KEY</code> (or click <strong>Create key</strong> below to download with your live key filled in).
              </p>
              <Snippet label="OpenCode MCP JSON" value={opencodePlaceholder} />
            </TabsContent>

            <TabsContent value="claude-code-local" className="mt-3 space-y-2">
              <p className="text-xs text-muted-foreground">
                Create an API key below (or replace <code>YOUR_API_KEY</code>) and run this once in your terminal:
              </p>
              <Snippet label="Claude Code local setup" value={placeholderSnippets.claudeCodeLocal} />
            </TabsContent>

            <TabsContent value="claude-desktop-local" className="mt-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs text-muted-foreground">
                  Save into <code>%APPDATA%\Claude\claude_desktop_config.json</code> (Windows) or <code>~/Library/Application Support/Claude/claude_desktop_config.json</code> (macOS), replace <code>YOUR_API_KEY</code>, and restart Claude Desktop:
                </p>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  onClick={() => downloadTextFile("claude_desktop_config.json", placeholderSnippets.claudeDesktopLocal)}
                >
                  <Download className="mr-1.5 size-3" />
                  Download Template
                </Button>
              </div>
              <Snippet label="Claude Desktop local JSON" value={placeholderSnippets.claudeDesktopLocal} />
            </TabsContent>

            <TabsContent value="stdio-local" className="mt-3 space-y-2">
              <p className="text-xs text-muted-foreground">
                Runs the MCP server locally over stdio against <code>{localUrls.apiUrl}</code> (enables streaming local `.mp4` files with <code>clipscast_upload_video</code>):
              </p>
              <Snippet label="Claude stdio local command" value={placeholderSnippets.stdio} />
            </TabsContent>

            <TabsContent value="starter-prompt" className="mt-3 space-y-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant={promptTab === "links" ? "secondary" : "outline"}
                  className="h-7 px-2.5 text-xs"
                  onClick={() => setPromptTab("links")}
                >
                  Multi-Link Sub-Agent Pipeline
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={promptTab === "files" ? "secondary" : "outline"}
                  className="h-7 px-2.5 text-xs"
                  onClick={() => setPromptTab("files")}
                >
                  Local MP4 Batch Upload
                </Button>
              </div>
              <Snippet
                label="Starter prompt"
                value={promptTab === "links" ? MULTI_LINK_PROMPT : LOCAL_UPLOAD_PROMPT}
              />
            </TabsContent>
          </Tabs>

          <details className="rounded-lg border bg-muted/20 p-3 text-xs">
            <summary className="flex cursor-pointer items-center gap-2 font-medium text-foreground">
              <Wrench className="size-3.5 text-muted-foreground" />
              Built-in MCP Tool Reference (32 tools included automatically)
            </summary>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {TOOL_CATALOG.map((section) => (
                <div key={section.group} className="space-y-1.5">
                  <p className="font-medium text-foreground">{section.group}</p>
                  <ul className="space-y-1 text-muted-foreground">
                    {section.tools.map((entry) => (
                      <li key={entry} className="leading-relaxed">• {entry}</li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </details>
        </div>
      </section>

      <section className="overflow-hidden rounded-xl border bg-card" aria-labelledby="api-keys-title">
        <div className="flex flex-wrap items-start justify-between gap-3 p-5">
          <div className="min-w-0">
            <h2 id="api-keys-title" className="text-sm font-semibold">{t("apiKeys.keysTitle")}</h2>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{t("apiKeys.keysIntro")}</p>
          </div>
          <Button size="sm" onClick={() => setCreateOpen(true)} disabled={!emailVerified}>
            <Plus className="size-4" />
            {t("apiKeys.createKey")}
          </Button>
        </div>

        <div className="border-t">
          {isFetching ? (
            <div className="p-5"><Skeleton className="h-12 w-full" /></div>
          ) : keys.length === 0 ? (
            <p className="px-5 py-8 text-center text-sm text-muted-foreground">{t("apiKeys.empty")}</p>
          ) : (
            <ul className="divide-y">
              {keys.map((key) => (
                <li key={key.id} className="flex items-center gap-3 px-5 py-3.5">
                  <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground">
                    <KeyRound className="size-3.5" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-sm font-medium">{key.name}</span>
                      <code className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline">{key.key_prefix}…</code>
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {t("apiKeys.meta", { created: formatDate(key.created_at), used: formatDate(key.last_used_at) })}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={revoke.isPending}
                    className="shrink-0 text-muted-foreground hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                    onClick={() => handleRevoke(key.id)}
                  >
                    <Trash2 className="size-3.5" />
                    <span className="sr-only sm:not-sr-only">{t("apiKeys.revoke")}</span>
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <Dialog open={createOpen} onOpenChange={handleCreateOpenChange}>
        <DialogContent className="sm:max-w-lg">
          {newKey ? (
            <>
              <DialogHeader>
                <DialogTitle>{t("apiKeys.createdTitle")}</DialogTitle>
                <DialogDescription>{t("apiKeys.reveal")}</DialogDescription>
              </DialogHeader>
              <div className="flex min-w-0 items-center gap-2">
                <code ref={newKeyRef} tabIndex={-1} className="min-w-0 flex-1 select-text break-all rounded-md border bg-muted px-3 py-2 font-mono text-sm">
                  {newKey}
                </code>
                <Button size="icon" variant="outline" onClick={handleCopy} aria-label={t("apiKeys.copy")}>
                  {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                </Button>
              </div>
              <div className="min-w-0 space-y-2 border-t pt-4">
                <p className="text-sm font-medium">{t("apiKeys.useIn")}</p>
                <KeyClientSetup apiKey={newKey} />
              </div>
              <DialogFooter>
                <Button onClick={() => handleCreateOpenChange(false)}>{t("apiKeys.done")}</Button>
              </DialogFooter>
            </>
          ) : (
            <form
              className="grid gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void handleCreate();
              }}
            >
              <DialogHeader>
                <DialogTitle>{t("apiKeys.createTitle")}</DialogTitle>
                <DialogDescription>{t("apiKeys.createDescription")}</DialogDescription>
              </DialogHeader>
              <div className="grid gap-2">
                <Label htmlFor="key-name">{t("apiKeys.nameLabel")}</Label>
                <Input
                  id="key-name"
                  autoFocus
                  placeholder={t("apiKeys.namePlaceholder")}
                  value={name}
                  maxLength={120}
                  onChange={(e) => setName(e.target.value)}
                  disabled={isCreating}
                />
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {KEY_PRESETS.map((preset) => (
                    <Button
                      key={preset}
                      type="button"
                      size="sm"
                      variant={name === preset ? "secondary" : "outline"}
                      className="h-7 px-2.5 text-xs"
                      onClick={() => setName(preset)}
                      disabled={isCreating}
                    >
                      {preset}
                    </Button>
                  ))}
                </div>
              </div>
              {error && <p className="text-sm text-destructive">{error}</p>}
              <DialogFooter>
                <Button type="button" variant="ghost" onClick={() => handleCreateOpenChange(false)}>{t("apiKeys.cancel")}</Button>
                <Button type="submit" disabled={isCreating || !emailVerified}>
                  {isCreating ? t("apiKeys.creating") : t("apiKeys.create")}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </main>
  );
}

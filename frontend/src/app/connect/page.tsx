"use client";

import { useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  KeyRound,
  Plus,
  Send,
  Trash2,
} from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSession } from "@/lib/auth-client";
import { useCopyText } from "@/lib/copy-text";
import {
  downloadTextFile,
  getSelfHostUrls,
  KeyClientSetup,
  mcpSetupPrompts,
  mcpSnippets,
  Snippet,
} from "@/components/mcp-setup";
import { apiKeyKeys, useApiKeys, type ApiKey } from "@/lib/queries/settings-api-keys";

const NO_KEYS: ApiKey[] = [];
const KEY_PRESETS = ["OpenCode", "Claude Desktop", "Claude Code", "Cursor"] as const;

const WORKFLOW_PROMPT = `Clip and prepare these video(s) with Clips-Cast-YT:
- <PASTE 1 OR MORE YOUTUBE LINKS OR LOCAL VIDEO PATHS>

Channel / Niche (optional): <e.g. Gaming on my Gaming channel, or ask me>
Language / Subtitles (optional): <e.g. en-IN, en, hi>
Mode: Save as draft and ask before uploading`;

function formatDate(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString();
}

export default function ConnectPage() {
  const copyText = useCopyText();
  const newKeyRef = useRef<HTMLElement>(null);
  const { data: session, isPending } = useSession();
  const queryClient = useQueryClient();
  const keysQuery = useApiKeys(session?.user?.id);
  const keys = keysQuery.data ?? NO_KEYS;
  const isFetching = keysQuery.isPending;

  const [actionError, setError] = useState<string | null>(null);
  const error = actionError ?? (keysQuery.isError ? "Could not load API keys." : null);
  const [name, setName] = useState("");
  const [isCreating, setIsCreating] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [opencodeStyle, setOpencodeStyle] = useState<"remote" | "remoteV2" | "local">("remote");
  const [claudeCodeMode, setClaudeCodeMode] = useState<"http" | "stdio">("http");
  const [claudeDesktopMode, setClaudeDesktopMode] = useState<"remote" | "stdio">("remote");

  const localUrls = getSelfHostUrls();
  const placeholderSnippets = mcpSnippets(localUrls.mcpUrl, "YOUR_API_KEY", localUrls);
  const placeholderPrompts = mcpSetupPrompts(localUrls.mcpUrl, "YOUR_API_KEY", localUrls.apiUrl);
  const opencodePlaceholder =
    opencodeStyle === "remote"
      ? placeholderSnippets.opencodeRemote
      : opencodeStyle === "remoteV2"
        ? placeholderSnippets.opencodeRemoteV2
        : placeholderSnippets.opencodeLocal;

  const loadKeys = () => queryClient.invalidateQueries({ queryKey: apiKeyKeys.all });

  const handleCreate = async () => {
    setIsCreating(true);
    setError(null);
    setNewKey(null);
    setCopied(false);
    try {
      const response = await fetch("/api/api-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim() || "API Key" }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data?.detail || "Could not create API key.");
      }
      setNewKey(data.api_key?.key ?? null);
      setName("");
      await loadKeys();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create API key.");
    } finally {
      setIsCreating(false);
    }
  };

  const revoke = useMutation({
    mutationFn: async (id: string) => {
      const response = await fetch(`/api/api-keys/${id}`, { method: "DELETE" });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data?.detail || "Could not delete API key.");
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
    onError: (err) => setError(err instanceof Error ? err.message : "Could not delete API key."),
  });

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

  return (
    <main className="mx-auto w-full max-w-6xl px-4 py-8 sm:px-8 md:py-10">
      <div className="mb-8 flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight">AI Ecosystem</h1>
          <p className="mt-1.5 text-sm text-muted-foreground">
            Connect OpenCode or Claude to clip multiple videos in parallel and batch-publish them to YouTube.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" asChild>
            <Link href="/publishing">
              <Send className="mr-1.5 size-3.5" />
              Publishing Center
            </Link>
          </Button>
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus className="mr-1.5 size-4" />
            Create API Key
          </Button>
        </div>
      </div>

      {error && (
        <Alert variant="destructive" className="mb-6">
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      <section className="mb-8 overflow-hidden rounded-xl border bg-card">
        <div className="border-b p-5">
          <h2 className="text-sm font-semibold">Quick Setup</h2>
          <p className="mt-1 text-xs text-muted-foreground">
            MCP endpoint: <code className="rounded bg-muted px-1.5 py-0.5">{localUrls.mcpUrl}</code>
          </p>
        </div>

        <div className="space-y-4 p-5">
          <Tabs defaultValue="opencode">
            <TabsList className="h-auto w-full flex-wrap justify-start sm:w-fit">
              <TabsTrigger value="opencode">OpenCode</TabsTrigger>
              <TabsTrigger value="claude-code">Claude Code</TabsTrigger>
              <TabsTrigger value="claude-desktop">Claude Desktop</TabsTrigger>
            </TabsList>

            <TabsContent value="opencode" className="mt-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={opencodeStyle === "remote" ? "secondary" : "outline"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setOpencodeStyle("remote")}
                  >
                    Remote HTTP (Standard)
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={opencodeStyle === "remoteV2" ? "secondary" : "outline"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setOpencodeStyle("remoteV2")}
                  >
                    OpenCode 2.x (mcp.servers)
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
                  Download opencode.json
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Save globally to <code>~/.config/opencode/opencode.json</code> (Windows: <code>%USERPROFILE%\.config\opencode\opencode.json</code>) or <code>./opencode.json</code>, replacing <code>YOUR_API_KEY</code> (or click <strong>Create API Key</strong> above to auto-fill it). Note <code>&quot;oauth&quot;: false</code> is required for Bearer token headers. Verify with <code>opencode mcp list</code>.
              </p>
              <Snippet label="OpenCode config" value={opencodePlaceholder} />
              <div className="space-y-1.5 pt-2">
                <p className="text-xs font-medium text-foreground">
                  AI Setup Prompt for OpenCode (paste to configure globally)
                </p>
                <Snippet label="OpenCode global setup prompt" value={placeholderPrompts.opencode} />
              </div>
            </TabsContent>

            <TabsContent value="claude-code" className="mt-4 space-y-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="button"
                  size="sm"
                  variant={claudeCodeMode === "http" ? "secondary" : "outline"}
                  className="h-7 px-2.5 text-xs"
                  onClick={() => setClaudeCodeMode("http")}
                >
                  Remote HTTP (Global)
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={claudeCodeMode === "stdio" ? "secondary" : "outline"}
                  className="h-7 px-2.5 text-xs"
                  onClick={() => setClaudeCodeMode("stdio")}
                >
                  Local Stdio (MP4 Upload)
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Replace <code>YOUR_API_KEY</code> (or click <strong>Create API Key</strong> above) and run in your terminal. <code>--scope user</code> saves it globally in <code>~/.claude.json</code> across all projects. Verify with <code>claude mcp list</code> or <code>/mcp</code>.
              </p>
              <Snippet
                label="Claude Code command"
                value={claudeCodeMode === "http" ? placeholderSnippets.claudeCodeLocal : placeholderSnippets.claudeCodeStdio}
              />
              <div className="space-y-1.5 pt-2">
                <p className="text-xs font-medium text-foreground">
                  AI Setup Prompt for Claude Code (paste to configure globally)
                </p>
                <Snippet label="Claude Code global setup prompt" value={placeholderPrompts.claudeCode} />
              </div>
            </TabsContent>

            <TabsContent value="claude-desktop" className="mt-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant={claudeDesktopMode === "remote" ? "secondary" : "outline"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setClaudeDesktopMode("remote")}
                  >
                    Remote HTTP (mcp-remote)
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant={claudeDesktopMode === "stdio" ? "secondary" : "outline"}
                    className="h-7 px-2.5 text-xs"
                    onClick={() => setClaudeDesktopMode("stdio")}
                  >
                    Local Stdio (MP4 Upload)
                  </Button>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs"
                  onClick={() =>
                    downloadTextFile(
                      "claude_desktop_config.json",
                      claudeDesktopMode === "remote"
                        ? placeholderSnippets.claudeDesktopLocal
                        : placeholderSnippets.claudeDesktopStdio,
                    )
                  }
                >
                  <Download className="mr-1.5 size-3" />
                  Download Config
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">
                Save to <code>%APPDATA%\Claude\claude_desktop_config.json</code> (Windows), <code>~/Library/Application Support/Claude/claude_desktop_config.json</code> (macOS), or <code>~/.config/Claude/claude_desktop_config.json</code> (Linux), then completely quit and restart Claude Desktop.
              </p>
              <Snippet
                label="Claude Desktop config"
                value={
                  claudeDesktopMode === "remote"
                    ? placeholderSnippets.claudeDesktopLocal
                    : placeholderSnippets.claudeDesktopStdio
                }
              />
              <div className="space-y-1.5 pt-2">
                <p className="text-xs font-medium text-foreground">
                  AI Setup Prompt for Claude Desktop (paste to configure globally)
                </p>
                <Snippet label="Claude Desktop global setup prompt" value={placeholderPrompts.claudeDesktop} />
              </div>
            </TabsContent>
          </Tabs>
        </div>
      </section>

      <section className="mb-8 overflow-hidden rounded-xl border bg-card">
        <div className="border-b p-5">
          <h2 className="text-sm font-semibold">AI Skill Pack (Downloadable Markdown Guides)</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Give OpenCode, Claude, or OpenClaw full autonomous knowledge of Clips-Cast-YT&apos;s single-folder grouping, backend vs. external AI modes, editorial &amp; caption guidelines, IST Shorts upload windows, <code>.env</code> hardware limits, and every MCP tool. All 5 guides are also served automatically by the MCP server via <code>clipscast_get_skill_docs</code>. Save copies into <code>~/.config/opencode/skills/clipscast/</code> or <code>~/.claude/skills/clipscast/</code>.
          </p>
        </div>
        <div className="grid gap-3 p-5 sm:grid-cols-2 lg:grid-cols-3">
          <div className="flex flex-col justify-between gap-3 rounded-lg border bg-background p-4">
            <div className="space-y-1">
              <p className="text-sm font-medium">SKILL.md</p>
              <p className="text-xs text-muted-foreground">
                Master workflow: single-folder grouping per video, backend vs. external AI modes, draft-first YouTube publishing, and IST window rules.
              </p>
            </div>
            <Button size="sm" variant="outline" asChild>
              <a href="/skills/clipscast/SKILL.md" download="SKILL.md">
                <Download className="mr-1.5 size-3.5" />
                Download SKILL.md
              </a>
            </Button>
          </div>
          <div className="flex flex-col justify-between gap-3 rounded-lg border bg-background p-4">
            <div className="space-y-1">
              <p className="text-sm font-medium">AI_GUIDELINES.md</p>
              <p className="text-xs text-muted-foreground">
                Exact Gemini-parity clip selection, &lt;55-char <code>hook_title</code>, virality scoring rubric, caption formatting, and Shorts SEO blueprint.
              </p>
            </div>
            <Button size="sm" variant="outline" asChild>
              <a href="/skills/clipscast/AI_GUIDELINES.md" download="AI_GUIDELINES.md">
                <Download className="mr-1.5 size-3.5" />
                Download AI_GUIDELINES.md
              </a>
            </Button>
          </div>
          <div className="flex flex-col justify-between gap-3 rounded-lg border bg-background p-4">
            <div className="space-y-1">
              <p className="text-sm font-medium">UPLOAD_SCHEDULING_GUIDELINES.md</p>
              <p className="text-xs text-muted-foreground">
                India + Tier-1 + Tier-2 IST upload windows (7:30–9:30 PM peak, 12:00–2:30 PM, 11:00 PM–3:30 AM) and minimum runway rules.
              </p>
            </div>
            <Button size="sm" variant="outline" asChild>
              <a href="/skills/clipscast/UPLOAD_SCHEDULING_GUIDELINES.md" download="UPLOAD_SCHEDULING_GUIDELINES.md">
                <Download className="mr-1.5 size-3.5" />
                Download UPLOAD_SCHEDULING_GUIDELINES.md
              </a>
            </Button>
          </div>
          <div className="flex flex-col justify-between gap-3 rounded-lg border bg-background p-4">
            <div className="space-y-1">
              <p className="text-sm font-medium">SETUP_AND_ENV.md</p>
              <p className="text-xs text-muted-foreground">
                Global MCP configuration for OpenCode, Claude Code, and Claude Desktop, plus every <code>.env</code> concurrency, Whisper, LLM, and YouTube OAuth variable explained.
              </p>
            </div>
            <Button size="sm" variant="outline" asChild>
              <a href="/skills/clipscast/SETUP_AND_ENV.md" download="SETUP_AND_ENV.md">
                <Download className="mr-1.5 size-3.5" />
                Download SETUP_AND_ENV.md
              </a>
            </Button>
          </div>
          <div className="flex flex-col justify-between gap-3 rounded-lg border bg-background p-4">
            <div className="space-y-1">
              <p className="text-sm font-medium">MCP_TOOLS_REFERENCE.md</p>
              <p className="text-xs text-muted-foreground">
                Detailed reference of all MCP tools, <code>custom_clips</code>, <code>ai_mode</code>, transcription, draft editing, multi-channel routing, and local exports.
              </p>
            </div>
            <Button size="sm" variant="outline" asChild>
              <a href="/skills/clipscast/MCP_TOOLS_REFERENCE.md" download="MCP_TOOLS_REFERENCE.md">
                <Download className="mr-1.5 size-3.5" />
                Download MCP_TOOLS_REFERENCE.md
              </a>
            </Button>
          </div>
        </div>
      </section>

      <section className="mb-8 overflow-hidden rounded-xl border bg-card">
        <div className="border-b p-5">
          <h2 className="text-sm font-semibold">Starter Prompt</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Paste into OpenCode or Claude once connected — the MCP server handles hardware limits, multi-channel routing, and draft confirmation automatically.
          </p>
        </div>
        <div className="p-5">
          <Snippet label="Starter prompt" value={WORKFLOW_PROMPT} />
        </div>
      </section>

      <section className="overflow-hidden rounded-xl border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 p-5">
          <div>
            <h2 className="text-sm font-semibold">API Keys</h2>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Keys grant access to clipping, uploads, and YouTube batch scheduling.
            </p>
          </div>
          <Button size="sm" variant="outline" onClick={() => setCreateOpen(true)}>
            <Plus className="mr-1.5 size-4" />
            New Key
          </Button>
        </div>

        <div className="border-t">
          {isFetching ? (
            <div className="p-5"><Skeleton className="h-12 w-full" /></div>
          ) : keys.length === 0 ? (
            <p className="px-5 py-8 text-center text-sm text-muted-foreground">
              No API keys yet. Click <strong>Create API Key</strong> to connect OpenCode or Claude.
            </p>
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
                      <code className="hidden shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground sm:inline">
                        {key.key_prefix}…
                      </code>
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      Created {formatDate(key.created_at)} · Last used {formatDate(key.last_used_at)}
                    </p>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={revoke.isPending}
                    className="shrink-0 text-muted-foreground hover:bg-red-50 hover:text-red-600 dark:hover:bg-red-950/50 dark:hover:text-red-400"
                    onClick={() => revoke.mutate(key.id)}
                    aria-label={`Delete ${key.name}`}
                  >
                    <Trash2 className="size-3.5" />
                    <span className="sr-only sm:not-sr-only">Delete</span>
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
                <DialogTitle>Your new API key</DialogTitle>
                <DialogDescription>Copy or download your config now — the key won&apos;t be shown again.</DialogDescription>
              </DialogHeader>
              <div className="flex min-w-0 items-center gap-2">
                <code ref={newKeyRef} tabIndex={-1} className="min-w-0 flex-1 select-text break-all rounded-md border bg-muted px-3 py-2 font-mono text-sm">
                  {newKey}
                </code>
                <Button size="icon" variant="outline" onClick={handleCopy} aria-label="Copy API key">
                  {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                </Button>
              </div>
              <div className="min-w-0 space-y-2 border-t pt-4">
                <p className="text-sm font-medium">Use it in OpenCode or Claude</p>
                <KeyClientSetup apiKey={newKey} />
              </div>
              <DialogFooter>
                <Button onClick={() => handleCreateOpenChange(false)}>Done</Button>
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
                <DialogTitle>Create API key</DialogTitle>
                <DialogDescription>Name it after the client you are connecting.</DialogDescription>
              </DialogHeader>
              <div className="grid gap-2">
                <Label htmlFor="connect-key-name">Name</Label>
                <Input
                  id="connect-key-name"
                  autoFocus
                  placeholder="e.g. OpenCode"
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
                <Button type="button" variant="ghost" onClick={() => handleCreateOpenChange(false)}>Cancel</Button>
                <Button type="submit" disabled={isCreating}>
                  {isCreating ? "Creating…" : "Create"}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </main>
  );
}

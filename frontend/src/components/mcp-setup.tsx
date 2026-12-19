"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { Copy, Download } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useCopyText } from "@/lib/copy-text";
import { GITHUB_URL, getMcpUrl } from "@/lib/site";

const STDIO_SOURCE = `git+${GITHUB_URL}#subdirectory=mcp`;
export const LOCAL_DOCKER_MCP_URL = "http://127.0.0.1:9100/mcp";
export const LOCAL_BACKEND_API_URL = "http://localhost:8000";

export function getSelfHostUrls(): { mcpUrl: string; apiUrl: string } {
  if (typeof window === "undefined") {
    return { mcpUrl: LOCAL_DOCKER_MCP_URL, apiUrl: LOCAL_BACKEND_API_URL };
  }
  const { protocol, hostname } = window.location;
  if (!hostname || hostname === "localhost" || hostname === "127.0.0.1") {
    return { mcpUrl: LOCAL_DOCKER_MCP_URL, apiUrl: LOCAL_BACKEND_API_URL };
  }
  const safeProto = protocol === "https:" ? "https:" : "http:";
  return {
    mcpUrl: `${safeProto}//${hostname}:9100/mcp`,
    apiUrl: `${safeProto}//${hostname}:8000`,
  };
}

/** Copy-paste config for each kind of MCP client. Only the URL ever goes in a URL field. */
export function mcpSnippets(
  url: string,
  key: string,
  localUrls?: { mcpUrl?: string; apiUrl?: string },
) {
  const localMcpUrl = localUrls?.mcpUrl || LOCAL_DOCKER_MCP_URL;
  const localApiUrl = localUrls?.apiUrl || LOCAL_BACKEND_API_URL;
  const isHttp = localMcpUrl.startsWith("http://");
  return {
    claudeCode: `claude mcp add --transport http --scope user clipscast ${url} --header "Authorization: Bearer ${key}"`,
    claudeCodeLocal: `claude mcp add --transport http --scope user clipscast ${localMcpUrl} --header "Authorization: Bearer ${key}"`,
    claudeCodeStdio: `claude mcp add --scope user clipscast -e CLIPSCAST_API_KEY=${key} -e CLIPSCAST_API_URL=${localApiUrl} -- uvx --from "${STDIO_SOURCE}" clipscast-mcp`,
    json: JSON.stringify(
      { mcpServers: { clipscast: { url, headers: { Authorization: `Bearer ${key}` } } } },
      null,
      2,
    ),
    opencodeRemote: JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        mcp: {
          clipscast: {
            type: "remote",
            url: localMcpUrl,
            enabled: true,
            oauth: false,
            headers: { Authorization: `Bearer ${key}` },
          },
        },
      },
      null,
      2,
    ),
    opencodeRemoteV2: JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        mcp: {
          servers: {
            clipscast: {
              type: "remote",
              url: localMcpUrl,
              enabled: true,
              oauth: false,
              headers: { Authorization: `Bearer ${key}` },
            },
          },
        },
      },
      null,
      2,
    ),
    opencodeLocal: JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        mcp: {
          clipscast: {
            type: "local",
            command: ["uvx", "--from", STDIO_SOURCE, "clipscast-mcp"],
            environment: {
              CLIPSCAST_API_KEY: key,
              CLIPSCAST_API_URL: localApiUrl,
            },
            enabled: true,
          },
        },
      },
      null,
      2,
    ),
    claudeDesktop: JSON.stringify(
      {
        mcpServers: {
          clipscast: {
            command: "npx",
            args: ["-y", "mcp-remote", url, "--header", "Authorization:${CLIPSCAST_AUTH}"],
            env: { CLIPSCAST_AUTH: `Bearer ${key}` },
          },
        },
      },
      null,
      2,
    ),
    claudeDesktopLocal: JSON.stringify(
      {
        mcpServers: {
          clipscast: {
            command: "npx",
            args: [
              "-y",
              "mcp-remote",
              localMcpUrl,
              ...(isHttp ? ["--allow-http"] : []),
              "--header",
              "Authorization:${CLIPSCAST_AUTH}",
            ],
            env: { CLIPSCAST_AUTH: `Bearer ${key}` },
          },
        },
      },
      null,
      2,
    ),
    claudeDesktopStdio: JSON.stringify(
      {
        mcpServers: {
          clipscast: {
            command: "uvx",
            args: ["--from", STDIO_SOURCE, "clipscast-mcp"],
            env: {
              CLIPSCAST_API_KEY: key,
              CLIPSCAST_API_URL: localApiUrl,
            },
          },
        },
      },
      null,
      2,
    ),
    stdio: `claude mcp add --scope user clipscast -e CLIPSCAST_API_KEY=${key} -e CLIPSCAST_API_URL=${localApiUrl} -- uvx --from "${STDIO_SOURCE}" clipscast-mcp`,
  };
}

/** Ready-to-paste global setup prompts tailored for each AI coding assistant. */
export function mcpSetupPrompts(
  mcpUrl: string,
  apiKey: string,
  apiUrl = LOCAL_BACKEND_API_URL,
) {
  return {
    opencode: `Configure the Clips-Cast-YT ("clipscast") MCP server globally for OpenCode on this machine so I can use all clipping, upload, analytics, and YouTube batch-publishing tools from any project.

1. Locate my global OpenCode config file:
   - macOS / Linux: ~/.config/opencode/opencode.json
   - Windows: %USERPROFILE%\\.config\\opencode\\opencode.json
   (Create the parent directory and file if they do not exist, and preserve any existing keys or MCP servers.)
2. Add this remote MCP server entry under "mcp" (note: "oauth": false is required so OpenCode uses the static Bearer header instead of triggering an OAuth flow; if my OpenCode version uses "mcp.servers", nest it under "mcp.servers" instead):
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "clipscast": {
      "type": "remote",
      "url": "${mcpUrl}",
      "enabled": true,
      "oauth": false,
      "headers": {
        "Authorization": "Bearer ${apiKey}"
      }
    }
  }
}
3. (Optional for local MP4 file uploads) If I also need direct stdio local uploads, configure "type": "local" with command ["uvx", "--from", "${STDIO_SOURCE}", "clipscast-mcp"] and environment {"CLIPSCAST_API_KEY": "${apiKey}", "CLIPSCAST_API_URL": "${apiUrl}"}.
4. Run \`opencode mcp list\` to verify "clipscast" is connected, then call \`clipscast_health\` to confirm everything works.`,

    claudeCode: `Configure the Clips-Cast-YT ("clipscast") MCP server globally for Claude Code (user scope in ~/.claude.json) so it is available across every project directory on this machine.

1. Run this command in my terminal to register the remote MCP server with user scope:
claude mcp add --transport http --scope user clipscast ${mcpUrl} --header "Authorization: Bearer ${apiKey}"

   (Or, if I need direct local MP4 file uploads via stdio instead of HTTP, run:)
claude mcp add --scope user clipscast -e CLIPSCAST_API_KEY=${apiKey} -e CLIPSCAST_API_URL=${apiUrl} -- uvx --from "${STDIO_SOURCE}" clipscast-mcp

2. Run \`claude mcp list\` (or \`/mcp\` inside Claude Code) to verify "clipscast" is connected.
3. Call \`clipscast_health\` to confirm the Clips-Cast-YT backend and MCP tools are ready.`,

    claudeDesktop: `Configure the Clips-Cast-YT ("clipscast") MCP server globally for Claude Desktop on this machine.

1. Locate my Claude Desktop config file:
   - Windows: %APPDATA%\\Claude\\claude_desktop_config.json
   - macOS: ~/Library/Application Support/Claude/claude_desktop_config.json
   - Linux: ~/.config/Claude/claude_desktop_config.json
   (Preserve any existing "mcpServers" entries.)
2. Merge this "clipscast" entry under "mcpServers":
{
  "mcpServers": {
    "clipscast": {
      "command": "npx",
      "args": [
        "-y",
        "mcp-remote",
        "${mcpUrl}",${mcpUrl.startsWith("http://") ? '\n        "--allow-http",' : ""}
        "--header",
        "Authorization:\${CLIPSCAST_AUTH}"
      ],
      "env": {
        "CLIPSCAST_AUTH": "Bearer ${apiKey}"
      }
    }
  }
}
3. Save the file, completely quit and restart Claude Desktop (including the system tray / background process), and test by calling \`clipscast_health\`.`,
  };
}

export function downloadTextFile(filename: string, contents: string) {
  const blob = new Blob([contents], { type: "application/json;charset=utf-8" });
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(objectUrl);
}

export function Snippet({ label, value }: { label: string; value: string }) {
  const t = useTranslations("settings.apiKeys.mcp");
  const copyText = useCopyText();
  const ref = useRef<HTMLElement>(null);
  return (
    <div className="relative">
      <pre className="overflow-x-auto rounded-lg border bg-muted px-3 py-2.5 pr-12 text-xs leading-relaxed">
        <code ref={ref} tabIndex={-1} className="select-text whitespace-pre">{value}</code>
      </pre>
      <Button
        size="icon"
        variant="ghost"
        className="absolute right-1.5 top-1.5 size-7"
        onClick={() => void copyText(value, ref.current)}
        aria-label={t("copy", { label })}
      >
        <Copy className="size-3.5" />
      </Button>
    </div>
  );
}

/** Config for MCP clients that take a key, filled with a key that was just created. */
export function KeyClientSetup({ apiKey }: { apiKey: string }) {
  const t = useTranslations("settings.apiKeys.mcp");
  const [opencodeMode, setOpencodeMode] = useState<"remote" | "remoteV2" | "local">("remote");
  const localUrls = getSelfHostUrls();
  const snippets = mcpSnippets(getMcpUrl(), apiKey, localUrls);
  const prompts = mcpSetupPrompts(localUrls.mcpUrl, apiKey, localUrls.apiUrl);
  const opencodeValue =
    opencodeMode === "remote"
      ? snippets.opencodeRemote
      : opencodeMode === "remoteV2"
        ? snippets.opencodeRemoteV2
        : snippets.opencodeLocal;

  return (
    <Tabs defaultValue="json">
      <TabsList className="h-auto w-full flex-wrap justify-start sm:w-fit">
        <TabsTrigger value="opencode">OpenCode</TabsTrigger>
        <TabsTrigger value="claudeCode">Claude Code</TabsTrigger>
        <TabsTrigger value="claudeDesktop">Claude Desktop</TabsTrigger>
        <TabsTrigger value="json">{t("tabs.json")}</TabsTrigger>
        <TabsTrigger value="stdio">{t("tabs.stdio")}</TabsTrigger>
      </TabsList>

      <TabsContent value="opencode" className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant={opencodeMode === "remote" ? "secondary" : "outline"}
              className="h-7 px-2.5 text-xs"
              onClick={() => setOpencodeMode("remote")}
            >
              Remote HTTP
            </Button>
            <Button
              type="button"
              size="sm"
              variant={opencodeMode === "remoteV2" ? "secondary" : "outline"}
              className="h-7 px-2.5 text-xs"
              onClick={() => setOpencodeMode("remoteV2")}
            >
              OpenCode 2.x
            </Button>
            <Button
              type="button"
              size="sm"
              variant={opencodeMode === "local" ? "secondary" : "outline"}
              className="h-7 px-2.5 text-xs"
              onClick={() => setOpencodeMode("local")}
            >
              Local Stdio (MP4 Upload)
            </Button>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={() => downloadTextFile("opencode.json", opencodeValue)}
          >
            <Download className="mr-1.5 size-3" />
            Download opencode.json
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          Save globally to <code>~/.config/opencode/opencode.json</code> (Windows: <code>%USERPROFILE%\.config\opencode\opencode.json</code>) and verify with <code>opencode mcp list</code>.
        </p>
        <Snippet label="OpenCode JSON" value={opencodeValue} />
        <p className="pt-1 text-xs font-medium text-foreground">Or paste this global setup prompt into OpenCode:</p>
        <Snippet label="OpenCode Setup Prompt" value={prompts.opencode} />
      </TabsContent>

      <TabsContent value="claudeCode" className="min-w-0 space-y-2">
        <p className="text-xs text-muted-foreground">
          Run in your terminal to add globally (<code>--scope user</code> in <code>~/.claude.json</code>) for <code>{localUrls.mcpUrl}</code>:
        </p>
        <Snippet label="Claude Code (Global)" value={snippets.claudeCodeLocal} />
        <p className="pt-1 text-xs font-medium text-foreground">Or paste this global setup prompt into Claude Code:</p>
        <Snippet label="Claude Code Setup Prompt" value={prompts.claudeCode} />
      </TabsContent>

      <TabsContent value="claudeDesktop" className="min-w-0 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">
            Save into <code>%APPDATA%\Claude\claude_desktop_config.json</code> (Windows) or <code>~/Library/Application Support/Claude/claude_desktop_config.json</code> (macOS) and fully restart Claude Desktop.
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="h-7 text-xs"
            onClick={() => downloadTextFile("claude_desktop_config.json", snippets.claudeDesktopLocal)}
          >
            <Download className="mr-1.5 size-3" />
            Download Config
          </Button>
        </div>
        <Snippet label="Claude Desktop" value={snippets.claudeDesktopLocal} />
        <p className="pt-1 text-xs font-medium text-foreground">Or paste this setup prompt into Claude:</p>
        <Snippet label="Claude Desktop Setup Prompt" value={prompts.claudeDesktop} />
      </TabsContent>

      <TabsContent value="json" className="min-w-0 space-y-2">
        <p className="text-xs text-muted-foreground">{t("hints.json")}</p>
        <Snippet label={t("tabs.json")} value={snippets.json} />
      </TabsContent>

      <TabsContent value="stdio" className="min-w-0 space-y-2">
        <p className="text-xs text-muted-foreground">{t("hints.stdio")}</p>
        <Snippet label={t("tabs.stdio")} value={snippets.stdio} />
      </TabsContent>
    </Tabs>
  );
}

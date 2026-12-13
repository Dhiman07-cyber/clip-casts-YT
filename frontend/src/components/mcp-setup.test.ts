import { expect, it } from "vitest";

import { mcpSetupPrompts, mcpSnippets } from "./mcp-setup";

it("keeps the key out of the URL in every snippet", () => {
  const url = "https://mcp.clipscast.app/mcp";
  const snippets = mcpSnippets(url, "sk_test");
  expect(snippets.claudeCode).toBe(
    'claude mcp add --transport http --scope user clipscast https://mcp.clipscast.app/mcp --header "Authorization: Bearer sk_test"',
  );
  expect(JSON.parse(snippets.json).mcpServers.clipscast).toEqual({
    url,
    headers: { Authorization: "Bearer sk_test" },
  });
  const opencode = JSON.parse(snippets.opencodeRemote).mcp.clipscast;
  expect(opencode.oauth).toBe(false);
  expect(opencode.headers.Authorization).toBe("Bearer sk_test");
  const desktop = JSON.parse(snippets.claudeDesktop).mcpServers.clipscast;
  expect(desktop.args).toContain(url);
  expect(desktop.env.CLIPSCAST_AUTH).toBe("Bearer sk_test");
  expect(snippets.stdio).toContain("CLIPSCAST_API_KEY=sk_test");

  const prompts = mcpSetupPrompts(url, "sk_test");
  expect(prompts.opencode).toContain('"oauth": false');
  expect(prompts.opencode).toContain("Bearer sk_test");
  expect(prompts.claudeCode).toContain("--scope user");
  expect(prompts.claudeDesktop).toContain("claude_desktop_config.json");
});

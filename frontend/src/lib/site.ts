export const SITE_NAME = "Clips-Cast-YT";
export const COMPANY_NAME =
  process.env.NEXT_PUBLIC_OPERATOR_NAME?.trim() ||
  "Clips-Cast-YT Open-Source Project ([OWNER_NAME_OR_MAINTAINER])";
export const COMPANY_FORMER_NAME = "";
export const COMPANY_LEGAL_EMAIL =
  process.env.NEXT_PUBLIC_CONTACT_EMAIL?.trim() || "owner-contact@example.com";
export const COMPANY_REGISTRATION_NUMBER = "";
export const COMPANY_REGISTERED_ADDRESS =
  process.env.NEXT_PUBLIC_OPERATOR_LOCATION?.trim() ||
  "Self-hosted open-source software ([OWNER_COUNTRY_OR_JURISDICTION])";
export const COMPANY_PHONE = process.env.NEXT_PUBLIC_OPERATOR_PHONE?.trim() || "";
export const DEFAULT_SITE_URL =
  process.env.NEXT_PUBLIC_APP_URL?.trim() || "https://[YOUR_VERIFIED_DOMAIN]";
export const HOSTED_APP_URL = "https://www.clipscast.app";
export const GITHUB_URL = "https://github.com/Dhiman07-cyber/clip-casts-YT";
export const SOURCE_LICENSE_URL = `${GITHUB_URL}/blob/main/LICENSE`;
export const DISCORD_COMMUNITY_URL = GITHUB_URL;
/** The hosted MCP server's Streamable HTTP endpoint (legacy SSE clients use `/sse`). */
export const HOSTED_MCP_URL = "https://mcp.clipscast.app/mcp";

/** MCP endpoint shown in setup snippets; self-hosters set NEXT_PUBLIC_MCP_URL. */
export function getMcpUrl() {
  const value = process.env.NEXT_PUBLIC_MCP_URL?.trim();
  if (!value) return HOSTED_MCP_URL;
  try {
    return new URL(value).toString().replace(/\/$/, "");
  } catch {
    return HOSTED_MCP_URL;
  }
}
export const APP_STORE_ID = "6784760040";
export const APP_STORE_URL = `https://apps.apple.com/us/app/clipscast/id${APP_STORE_ID}`;
export const PRODUCT_HUNT_URL =
  "https://www.producthunt.com/products/clipscast?embed=true&utm_source=badge-featured&utm_medium=badge&utm_campaign=badge-clipscast";
/** Product Hunt's launch badge; it shows the live upvote count once the launch is up. */
export const PRODUCT_HUNT_BADGE_URL =
  "https://api.producthunt.com/widgets/embed-image/v1/featured.svg?post_id=1276786&theme=dark";

/** Opens the App Store's offer-code redemption for a creator's custom code (the "Creator offer"). */
export function appStoreRedeemUrl(code: string) {
  return `https://apps.apple.com/redeem?ctx=offercodes&id=${APP_STORE_ID}&code=${encodeURIComponent(code.toUpperCase())}`;
}

export function getSiteUrl() {
  try {
    const raw = process.env.NEXT_PUBLIC_APP_URL?.trim();
    if (raw) {
      return new URL(raw).origin;
    }
  } catch {
    // Fall back safely when no valid public origin env is set.
  }
  return "http://localhost:3000";
}

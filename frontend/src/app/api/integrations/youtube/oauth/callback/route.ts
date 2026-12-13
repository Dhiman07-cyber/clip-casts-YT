import { NextResponse } from "next/server";

import { buildBackendUrl } from "@/server/backend-api";

// Optional frontend passthrough for /api/integrations/youtube/oauth/callback
// when deployments route all /api/* traffic through Next.js.
export async function GET(request: Request) {
  const incomingUrl = new URL(request.url);
  const target = buildBackendUrl(`/api/integrations/youtube/oauth/callback${incomingUrl.search}`);
  const upstream = await fetch(target, {
    method: "GET",
    redirect: "manual",
    cache: "no-store",
  });
  const location = upstream.headers.get("location");
  if (location) {
    return NextResponse.redirect(location, { status: upstream.status >= 300 && upstream.status < 400 ? upstream.status : 302 });
  }
  const text = await upstream.text();
  return new NextResponse(text, { status: upstream.status });
}

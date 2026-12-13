import { NextResponse } from "next/server";

import { getServerSession } from "@/server/session";
import { buildBackendAuthHeaders } from "@/lib/backend-auth";
import { backendTraceHeaders } from "@/server/backend-api";

export async function GET(request: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const apiUrl =
    process.env.BACKEND_INTERNAL_URL ||
    process.env.NEXT_PUBLIC_API_URL ||
    "http://localhost:8000";
  const normalizedApiUrl = apiUrl.replace(/\/$/, "");
  const ifNoneMatch = request?.headers.get("if-none-match") ?? null;
  const backendAuthHeaders: Record<string, string> = {
    ...buildBackendAuthHeaders(session.user.id),
    ...(await backendTraceHeaders()),
    ...(ifNoneMatch ? { "If-None-Match": ifNoneMatch } : {}),
  };

  let upstream = await fetch(`${normalizedApiUrl}/fonts`, {
    headers: {
      ...backendAuthHeaders,
    },
    cache: "no-store",
  });

  if (upstream.status === 404) {
    upstream = await fetch(`${normalizedApiUrl}/api/fonts`, {
      headers: {
        ...backendAuthHeaders,
      },
      cache: "no-store",
    });
  }

  const responseHeaders: Record<string, string> = {};
  for (const name of ["content-type", "etag", "cache-control", "vary", "x-trace-id"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders[name] = value;
  }
  if (upstream.status === 304) {
    void upstream.body?.cancel();
    return new NextResponse(null, { status: 304, headers: responseHeaders });
  }

  const responseText = await upstream.text();
  if (!responseHeaders["content-type"]) {
    responseHeaders["content-type"] = "application/json";
  }
  return new NextResponse(responseText, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

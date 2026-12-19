import { NextResponse } from "next/server";

import { buildBackendUrl, createTextProxyResponse, fetchBackend } from "@/server/backend-api";
import { getServerSession } from "@/server/session";

const SAFE_PATH_SEGMENT = /^[A-Za-z0-9_-]+$/;
const PUBLIC_SETUP_PREFIXES = new Set(["setup", "diagnostics"]);

async function proxySystemRequest(
  request: Request,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const { path } = await params;
  if (path.length === 0 || !path.every((segment) => SAFE_PATH_SEGMENT.test(segment))) {
    return NextResponse.json({ detail: "Not found" }, { status: 404 });
  }

  const session = await getServerSession();
  const isPublicSetupRoute = PUBLIC_SETUP_PREFIXES.has(path[0]);
  if (!session?.user?.id && !isPublicSetupRoute) {
    return NextResponse.json({ detail: "Unauthorized" }, { status: 401 });
  }

  const incomingUrl = new URL(request.url);
  const targetPath = `/api/system/${path.join("/")}${incomingUrl.search}`;
  const body =
    request.method === "GET" || request.method === "HEAD" ? undefined : await request.text();

  if (!session?.user?.id) {
    const upstream = await fetch(buildBackendUrl(targetPath), {
      method: request.method,
      headers: {
        ...(body ? { "Content-Type": request.headers.get("content-type") || "application/json" } : {}),
      },
      body,
      cache: "no-store",
    });
    return createTextProxyResponse(upstream);
  }

  const upstream = await fetchBackend(targetPath, {
    method: request.method,
    userId: session.user.id,
    extraHeaders: {
      ...(body ? { "Content-Type": request.headers.get("content-type") || "application/json" } : {}),
    },
    body,
    cache: "no-store",
  });

  return createTextProxyResponse(upstream);
}

export async function GET(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return proxySystemRequest(request, context);
}

export async function POST(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return proxySystemRequest(request, context);
}

export async function PUT(request: Request, context: { params: Promise<{ path: string[] }> }) {
  return proxySystemRequest(request, context);
}


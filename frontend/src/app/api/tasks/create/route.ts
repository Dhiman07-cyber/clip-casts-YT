import { NextResponse } from "next/server";

import { createProxyResponse, fetchBackend } from "@/server/backend-api";
import { getServerSession } from "@/server/session";

export async function POST(request: Request) {
  const session = await getServerSession();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const payload = await request.text();
  const idempotencyKey = request.headers.get("idempotency-key");
  const upstream = await fetchBackend("/tasks/", {
    method: "POST",
    userId: session.user.id,
    extraHeaders: {
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: payload,
    cache: "no-store",
  });

  return createProxyResponse(upstream);
}

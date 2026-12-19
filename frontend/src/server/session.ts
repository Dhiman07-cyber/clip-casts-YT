import { headers } from "next/headers";

import { auth } from "@/lib/auth";
import prisma from "@/lib/prisma";

const LOCAL_USER_FALLBACK = {
  id: "local-user",
  name: "Local Creator",
  email: "local@clipscast.local",
  emailVerified: true,
  image: null as string | null,
  is_admin: true,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

let cachedLocalUser: typeof LOCAL_USER_FALLBACK | null = null;

function isLocalNoAuthEnabled() {
  if (process.env.VITEST && process.env.LOCAL_NO_AUTH !== "true") {
    return false;
  }
  const selfHost = !["false", "0", "no"].includes(
    (process.env.NEXT_PUBLIC_SELF_HOST ?? "true").toLowerCase(),
  );
  const localNoAuth = !["false", "0", "no"].includes(
    (process.env.LOCAL_NO_AUTH ?? "true").toLowerCase(),
  );
  return selfHost && localNoAuth;
}

const LOCAL_USER_SELECT = {
  id: true,
  name: true,
  email: true,
  emailVerified: true,
  image: true,
  is_admin: true,
  createdAt: true,
  updatedAt: true,
} as const;

async function resolveLocalWorkspaceUser() {
  if (cachedLocalUser) return cachedLocalUser;
  try {
    const existing = await prisma.user.findFirst({
      orderBy: { createdAt: "asc" },
      select: LOCAL_USER_SELECT,
    });
    if (existing) {
      cachedLocalUser = existing;
      return existing;
    }
    const created = await prisma.user.upsert({
      where: { id: LOCAL_USER_FALLBACK.id },
      update: {},
      create: {
        id: LOCAL_USER_FALLBACK.id,
        name: LOCAL_USER_FALLBACK.name,
        email: LOCAL_USER_FALLBACK.email,
        emailVerified: true,
        is_admin: true,
      },
      select: LOCAL_USER_SELECT,
    });
    cachedLocalUser = created;
    return created;
  } catch {
    return LOCAL_USER_FALLBACK;
  }
}

export async function getServerSession() {
  if (isLocalNoAuthEnabled()) {
    const localUser = await resolveLocalWorkspaceUser();
    return {
      user: localUser,
      session: {
        id: "local-session",
        userId: localUser.id,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    };
  }
  return auth.api.getSession({ headers: await headers() });
}

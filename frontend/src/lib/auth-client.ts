import { createAuthClient } from "better-auth/react";
import { useSyncExternalStore } from "react";

export const authClient = createAuthClient();

export const { signIn, signOut, signUp, requestPasswordReset, resetPassword } = authClient;

const subscribeToHydration = () => () => {};
const clientSnapshot = () => true;
const serverSnapshot = () => false;

const isLocalNoAuthClient =
  !["false", "0", "no"].includes((process.env.NEXT_PUBLIC_SELF_HOST ?? "true").toLowerCase()) &&
  !["false", "0", "no"].includes((process.env.NEXT_PUBLIC_LOCAL_NO_AUTH ?? "true").toLowerCase());

const CREATOR_NAME_KEY = "clipscast:creator-name";
const creatorListeners = new Set<() => void>();

export function setLocalCreatorName(name: string) {
  const trimmed = name.trim() || "Local";
  try {
    localStorage.setItem(CREATOR_NAME_KEY, trimmed);
  } catch {
    // ignore storage errors
  }
  creatorListeners.forEach((fn) => fn());
}

function subscribeCreatorName(listener: () => void) {
  creatorListeners.add(listener);
  return () => {
    creatorListeners.delete(listener);
  };
}

function getCreatorNameSnapshot() {
  try {
    return localStorage.getItem(CREATOR_NAME_KEY) || "Local";
  } catch {
    return "Local";
  }
}

function getCreatorNameServerSnapshot() {
  return "Local";
}

function makeLocalSession(name: string) {
  return {
    user: {
      id: "local-user",
      name,
      email: "local@clipscast.local",
      image: null,
      emailVerified: true,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
    session: {
      id: "local-session",
      userId: "local-user",
      token: "local",
      expiresAt: new Date(Date.now() + 86_400_000),
      createdAt: new Date(0),
      updatedAt: new Date(0),
    },
  };
}

function useLocalSession(..._args: Parameters<typeof authClient.useSession>) {
  void _args;
  const name = useSyncExternalStore(
    subscribeCreatorName,
    getCreatorNameSnapshot,
    getCreatorNameServerSnapshot,
  );
  const data = makeLocalSession(name);
  return {
    data,
    error: null,
    isPending: false,
    isRefetching: false,
    refetch: async () => ({ data, error: null }),
  } as unknown as ReturnType<typeof authClient.useSession>;
}

function useAuthSession(...args: Parameters<typeof authClient.useSession>) {
  const session = authClient.useSession(...args);
  const hydrated = useSyncExternalStore(subscribeToHydration, clientSnapshot, serverSnapshot);

  if (!hydrated) {
    return { ...session, data: null, isPending: true };
  }
  return session;
}

export const useSession = isLocalNoAuthClient ? useLocalSession : useAuthSession;

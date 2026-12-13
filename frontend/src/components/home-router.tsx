"use client";

import HomeApp from "@/components/home-app";
import { agentOffered, type AgentStatus } from "@/lib/agent";

export type LockedAgent = { reason: "plan" | "trial_used"; /** Home was the agent before the plan changed. */ lapsed: boolean };

export type HomeScreen =
  | { screen: "loading" }
  | { screen: "form"; agentLink?: string; agentLocked?: LockedAgent }
  | { screen: "choice" }
  | { screen: "agent"; manualHref: string };

export function homeScreenFor(status: AgentStatus | null | undefined, once: string | null): HomeScreen {
  if (status === undefined) return { screen: "loading" };
  if (!status || !agentOffered(status)) return { screen: "form" };
  const oneTime = once === "manual" || once === "agent";
  if (status.home_mode === null && status.offer_choice && !oneTime) return { screen: "choice" };
  if (!status.available) {
    const reason = status.reason === "trial_used" ? "trial_used" : "plan";
    return { screen: "form", agentLocked: { reason, lapsed: status.home_mode === "agent" } };
  }
  const preferred = status.home_mode ?? (status.offer_choice ? "agent" : "manual");
  const showAgent = once === "agent" || (once !== "manual" && preferred === "agent");
  if (showAgent) return { screen: "agent", manualHref: preferred === "agent" ? "/?mode=manual" : "/" };
  return { screen: "form", agentLink: preferred === "agent" ? "/" : "/?mode=agent" };
}

export function HomeRouter() {
  return <HomeApp />;
}

"use client";

import { useState, useEffect } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { PaymentFailedBanner } from "@/components/payment-failed-banner";
import { SubscriptionCancelBanner } from "@/components/subscription-cancel-banner";
import { DeleteAccountSection } from "@/components/delete-account-section";
import { EmailChangeSection } from "@/components/email-change-section";
import { Skeleton } from "@/components/ui/skeleton";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { useSession, setLocalCreatorName } from "@/lib/auth-client";
import { User as UserIcon } from "lucide-react";
import { useSocialAccess } from "@/hooks/use-social-access";
import { useWorkspace } from "@/hooks/use-workspace";
import {
  getPublicBillingPlans,
  isPaidBillingPlan,
  type BillingInterval,
  type BillingPlanId,
} from "@/lib/billing-plans";
import { useTheme } from "next-themes";
import { ACCENT_COLORS, APP_THEMES, useAccentColor } from "@/components/theme-provider";
import { LanguageSwitcher } from "@/components/language-switcher";
import { BillingIntervalToggle, getUpgradeState, useBillingPlanText } from "@/components/billing/upgrade-prompt";
import { billingSummaryKey, useBillingSummary, type BillingSummary } from "@/hooks/use-billing-summary";
import { createOptionKeys, fetchFonts } from "@/lib/queries/create-options";
import {
  settingsKeys,
  useAwaitPaidPlan,
  usePreferences,
  type UserPreferences,
} from "@/lib/queries/settings-preferences";
import { startUpgrade } from "@/lib/start-upgrade";
import { CreatorCodeField } from "@/components/billing/creator-code-field";
import { UpgradeThankYou } from "@/components/billing/upgrade-thank-you";
import { toast } from "sonner";
import { track } from "@/lib/datafast";
import Link from "next/link";
import { AlertCircle, Bot, Captions, Check, ChevronDown, Cpu, CreditCard, Film, HardDrive, Info, Languages, Loader2, Mail, Mic, Palette, ShieldCheck, Sliders, Type, Youtube } from "lucide-react";
import { cn } from "@/lib/utils";
import { DEFAULT_SITE_URL, GITHUB_URL } from "@/lib/site";
import { FontSelectOption, type FontOption } from "@/components/font-select-option";

const NO_FONTS: FontOption[] = [];

/** Paid and billed here: what the plan card thanks someone for after checkout. */
const isPaidSummary = (summary: BillingSummary) => summary.monetization_enabled && isPaidBillingPlan(summary.plan);

function preferencesSnapshot(preferences: UserPreferences) {
  return JSON.stringify([
    preferences.fontFamily,
    preferences.fontSize,
    preferences.fontColor,
    preferences.notifyOnCompletion ?? true,
    preferences.notifyOnPublish ?? false,
  ]);
}

/** Make every font the server offers drawable by name in the font picker. */
function injectFontFaces(fonts: FontOption[]) {
  const fontFaceStyles = fonts.map((font) => {
    return `
      @font-face {
        font-family: '${font.name}';
        src: url('/api/fonts/${font.name}') format('truetype');
        font-weight: normal;
        font-style: normal;
      }
    `;
  }).join('\n');

  const styleElement = document.createElement('style');
  styleElement.id = 'custom-fonts';
  styleElement.innerHTML = fontFaceStyles;

  // Remove existing custom fonts style if present
  document.getElementById('custom-fonts')?.remove();
  document.head.appendChild(styleElement);
}

type SettingsGroupId =
  | "general"
  | "processing"
  | "transcription"
  | "captions"
  | "rendering"
  | "storage"
  | "publishing"
  | "integrations"
  | "advanced";

const SETTINGS_GROUPS: Array<{ id: SettingsGroupId; label: string; icon: typeof Sliders }> = [
  { id: "general", label: "General", icon: Sliders },
  { id: "processing", label: "Processing", icon: Cpu },
  { id: "transcription", label: "Transcription", icon: Mic },
  { id: "captions", label: "Captions", icon: Captions },
  { id: "rendering", label: "Rendering", icon: Film },
  { id: "storage", label: "Storage & Cleanup", icon: HardDrive },
  { id: "publishing", label: "YouTube Publishing", icon: Youtube },
  { id: "integrations", label: "AI & Integrations", icon: Bot },
  { id: "advanced", label: "Advanced", icon: ShieldCheck },
];

type SystemPrefs = {
  timezone: string;
  default_clip_count: number;
  default_processing_mode: string;
  duration_warning_seconds: number;
  file_size_warning_mb: number;
  low_disk_warning_gb: number;
  preferred_transcription_provider: string;
  transcription_language: string;
  word_timestamps_enabled: boolean;
  transcript_cache_enabled: boolean;
  burn_in_captions: boolean;
  default_caption_template: string;
  auto_suggest_caption_style: boolean;
  opening_hook_overlay: boolean;
  youtube_cc_upload: boolean;
  caption_language: string;
  default_vertical_layout: string;
  render_resolution: string;
  source_retention_policy: string;
  temp_retention_hours: number;
  auto_cleanup_orphans: boolean;
  default_publishing_interval_minutes: number;
  default_upload_privacy: string;
  default_notify_subscribers: boolean;
  default_category_id: string;
  caption_guidelines_enabled: boolean;
};

const DEFAULT_SYSTEM_PREFS: SystemPrefs = {
  timezone: "UTC",
  default_clip_count: 5,
  default_processing_mode: "fast",
  duration_warning_seconds: 600,
  file_size_warning_mb: 500,
  low_disk_warning_gb: 5,
  preferred_transcription_provider: "faster_whisper",
  transcription_language: "auto",
  word_timestamps_enabled: true,
  transcript_cache_enabled: true,
  burn_in_captions: true,
  default_caption_template: "default",
  auto_suggest_caption_style: false,
  opening_hook_overlay: true,
  youtube_cc_upload: false,
  caption_language: "auto",
  default_vertical_layout: "vertical",
  render_resolution: "1080p",
  source_retention_policy: "delete_on_completion",
  temp_retention_hours: 24,
  auto_cleanup_orphans: true,
  default_publishing_interval_minutes: 120,
  default_upload_privacy: "private",
  default_notify_subscribers: false,
  default_category_id: "22",
  caption_guidelines_enabled: true,
};

export default function SettingsPage() {
  const [activeGroup, setActiveGroup] = useState<SettingsGroupId>("general");
  const [advancedExpanded, setAdvancedExpanded] = useState(false);
  const [systemPrefs, setSystemPrefs] = useState<SystemPrefs>(DEFAULT_SYSTEM_PREFS);
  const [systemPrefsSnapshot, setSystemPrefsSnapshot] = useState<string>(JSON.stringify(DEFAULT_SYSTEM_PREFS));
  const [storageSummary, setStorageSummary] = useState<{ managed_bytes?: number; disk?: { available_bytes?: number | null } } | null>(null);
  const [fontFamily, setFontFamily] = useState("TikTokSans-Regular");
  const [fontSize, setFontSize] = useState(24);
  const [fontColor, setFontColor] = useState("#FFFFFF");
  const [completionEmails, setCompletionEmails] = useState(true);
  const [publishEmails, setPublishEmails] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [savedSnapshot, setSavedSnapshot] = useState<string | null>(null);
  // The preferences answer the form was filled from; it is filled once, never over edits.
  const [seeded, setSeeded] = useState(false);
  const [isBillingActionLoading, setIsBillingActionLoading] = useState(false);
  const [canCancelTransfer, setCanCancelTransfer] = useState(false);
  const [billingInterval, setBillingInterval] = useState<BillingInterval>("month");
  // Back from checkout: wait for the paid plan, then thank them on the plan card.
  const [celebration, setCelebration] = useState<"waiting" | "show" | null>(null);
  const { data: session, isPending, refetch: refetchSession } = useSession();
  const userId = session?.user?.id;
  const queryClient = useQueryClient();
  const [billingSummary, updateBillingSummary] = useBillingSummary(Boolean(userId));
  const fontsQuery = useQuery({ queryKey: createOptionKeys.fonts, queryFn: fetchFonts });
  const availableFonts = fontsQuery.data ?? NO_FONTS;
  const preferencesQuery = usePreferences(userId);
  const firstLoad = preferencesQuery.isPending && !preferencesQuery.isFetched;
  if (preferencesQuery.data && !seeded) {
    const data = preferencesQuery.data;
    setSeeded(true);
    setFontFamily(data.fontFamily);
    setFontSize(data.fontSize);
    setFontColor(data.fontColor);
    setCompletionEmails(data.notifyOnCompletion ?? true);
    setPublishEmails(data.notifyOnPublish ?? false);
    setSavedSnapshot(preferencesSnapshot(data));
  }
  const socialAccess = useSocialAccess(Boolean(session?.user));
  useWorkspace(Boolean(session?.user));
  const t = useTranslations("settings");
  const common = useTranslations("common");
  const tLang = useTranslations("language");
  const plans = useBillingPlanText();

  const paidPlans = getPublicBillingPlans();
  const upgradeState = getUpgradeState(billingSummary);
  const paymentNeedsUpdate = upgradeState?.needsPayment ?? false;
  const currentPaidPlan = paidPlans.find((plan) => plan.id === billingSummary?.plan);

  // Stripe sends people back here after checkout or a plan change.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const groupParam = params.get("group") as SettingsGroupId | null;
    if (groupParam && SETTINGS_GROUPS.some((g) => g.id === groupParam)) {
      setActiveGroup(groupParam);
    }
    const outcome = params.get("billing");
    if (outcome === "success" || outcome === "upgraded") setCelebration("waiting");
    if (outcome) {
      params.delete("billing");
      const query = params.toString();
      window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
    }
  }, []);

  // Stripe's webhook can land a moment after the redirect, so look again for a
  // few seconds. If the plan still isn't paid, fall back to a plain toast.
  const awaitingPaidPlan = celebration === "waiting" && billingSummary !== null && !isPaidSummary(billingSummary);
  const paidPlanPoll = useAwaitPaidPlan(awaitingPaidPlan, isPaidSummary);
  const polledSummary = paidPlanPoll.data;
  const pollExhausted = paidPlanPoll.exhausted;

  useEffect(() => {
    if (celebration !== "waiting" || !billingSummary) return;
    if (isPaidSummary(billingSummary)) {
      setCelebration("show");
      document.getElementById("plan")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    if (polledSummary && isPaidSummary(polledSummary)) {
      // Everything showing the plan (the shell too) picks it up.
      queryClient.setQueryData(billingSummaryKey, polledSummary);
      return;
    }
    if (pollExhausted) {
      setCelebration(null);
      toast.success(t("toasts.ready"));
    }
  }, [celebration, billingSummary, polledSummary, pollExhausted, queryClient, t]);

  const handlePlanChange = async (plan: BillingPlanId, interval: BillingInterval) => {
    setIsBillingActionLoading(true);
    try {
      await startUpgrade(plan, "settings", interval);
    } catch (upgradeError) {
      toast.error(upgradeError instanceof Error ? upgradeError.message : plans.t("checkoutError"));
      setIsBillingActionLoading(false);
    }
  };

  useEffect(() => {
    if (!userId) return;
    void fetch("/api/system/preferences", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.preferences && typeof data.preferences === "object") {
          const merged = { ...DEFAULT_SYSTEM_PREFS, ...data.preferences };
          setSystemPrefs(merged);
          setSystemPrefsSnapshot(JSON.stringify(merged));
        }
      })
      .catch(() => {});
    void fetch("/api/system/storage", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => { if (data) setStorageSummary(data); })
      .catch(() => {});
  }, [userId]);

  const updateSystemPref = <K extends keyof SystemPrefs>(key: K, value: SystemPrefs[K]) => {
    setSystemPrefs((curr) => ({ ...curr, [key]: value }));
  };

  // Load available fonts from backend and inject them into the page
  useEffect(() => {
    if (fontsQuery.data) injectFontFaces(fontsQuery.data);
  }, [fontsQuery.data]);

  const handleBillingAction = async (selectedPlan?: BillingPlanId) => {
    if (!billingSummary?.monetization_enabled) return;

    const isPaid = isPaidBillingPlan(billingSummary.plan);

    if (!isPaid) {
      // Checkout goes through startUpgrade so a remembered creator code is applied.
      try {
        setIsBillingActionLoading(true);
        track("billing_checkout_started", { plan: billingSummary.plan, selected_plan: selectedPlan });
        await startUpgrade(selectedPlan ?? "pro", "settings", billingInterval);
      } catch (billingError) {
        setError(billingError instanceof Error ? billingError.message : t("plan.actionFailed"));
        setIsBillingActionLoading(false);
      }
      return;
    }

    try {
      setIsBillingActionLoading(true);
      const response = await fetch("/api/billing/portal", { method: "POST" });
      const responseText = await response.text();
      let data: { url?: string; error?: string; code?: string } = {};
      if (responseText) {
        try {
          data = JSON.parse(responseText);
        } catch {
          data = { error: responseText };
        }
      }

      if (!response.ok || !data.url) {
        setCanCancelTransfer(data.code === "billing_transfer_pending");
        throw new Error(data.error || t("plan.actionFailed"));
      }

      track("billing_portal_opened", { plan: billingSummary.plan });
      window.location.href = data.url;
    } catch (billingError) {
      setError(billingError instanceof Error ? billingError.message : t("plan.actionFailed"));
    } finally {
      setIsBillingActionLoading(false);
    }
  };

  const cancelTransferRenewal = async () => {
    if (!window.confirm(t("plan.transferCancelConfirm"))) return;
    setIsBillingActionLoading(true);
    try {
      const response = await fetch("/api/billing/cancel", { method: "POST" });
      const data: { error?: string } = await response.json();
      if (!response.ok) throw new Error(data.error || t("plan.actionFailed"));
      setCanCancelTransfer(false);
      setError(null);
      toast.success(t("plan.transferCancelSuccess"));
    } catch (billingError) {
      setError(billingError instanceof Error ? billingError.message : t("plan.actionFailed"));
    } finally {
      setIsBillingActionLoading(false);
    }
  };

  const savePreferences = useMutation({
    mutationFn: async (preferences: UserPreferences) => {
      const [legacyRes, sysRes] = await Promise.all([
        fetch('/api/preferences', {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(preferences),
        }),
        fetch('/api/system/preferences', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preferences: systemPrefs }),
        }),
      ]);

      if (!legacyRes.ok) {
        const errorData = await legacyRes.json();
        throw new Error(errorData.error || t("save.failed"));
      }
      if (!sysRes.ok) {
        const sysErr = await sysRes.json().catch(() => ({}));
        throw new Error(sysErr.detail || t("save.failed"));
      }
      return preferences;
    },
    onMutate: () => {
      setError(null);
      setSuccess(false);
    },
    onSuccess: (saved) => {
      track("preferences_saved");
      queryClient.setQueryData(settingsKeys.preferences(userId ?? ""), saved);
      setSavedSnapshot(preferencesSnapshot(saved));
      setSystemPrefsSnapshot(JSON.stringify(systemPrefs));
      setSuccess(true);
      setTimeout(() => setSuccess(false), 3000);
    },
    onError: (error) => {
      console.error('Error saving preferences:', error);
      setError(error instanceof Error ? error.message : t("save.failed"));
    },
  });
  const isLoading = savePreferences.isPending;

  const handleSavePreferences = () => {
    savePreferences.mutate({
      fontFamily,
      fontSize,
      fontColor,
      notifyOnCompletion: completionEmails,
      notifyOnPublish: publishEmails,
    });
  };

  if (isPending || (session?.user && firstLoad)) {
    return (
      <div role="status" aria-label={common("loading")} className="mx-auto w-full max-w-3xl space-y-6 px-4 py-8 sm:px-8 md:py-10">
        <Skeleton className="h-9 w-40" />
        {[0, 1, 2].map((key) => <Skeleton key={key} className="h-40 w-full rounded-2xl" />)}
      </div>
    );
  }

  if (!session?.user) {
    return (
      <div className="mx-auto max-w-md px-4 py-24 text-center">
        <h1 className="font-display text-3xl font-bold tracking-tight">{t("signInRequired.title")}</h1>
        <p className="mb-8 mt-3 text-muted-foreground">{t("signInRequired.body")}</p>
        <Link href="/sign-in">
          <Button size="lg">{t("signInRequired.action")}</Button>
        </Link>
      </div>
    );
  }

  const systemDirty = systemPrefsSnapshot !== JSON.stringify(systemPrefs);
  const dirty = (savedSnapshot !== null && savedSnapshot !== JSON.stringify([fontFamily, fontSize, fontColor, completionEmails, publishEmails])) || systemDirty;
  // The save bar only appears once there's something to save (and briefly to confirm it).
  const showSaveBar = dirty || isLoading || success;
  const minuteLimit = billingSummary?.minute_limit ?? null;
  const usageMinutes = billingSummary?.usage_minutes ?? 0;
  const usagePct = minuteLimit ? Math.min(100, (usageMinutes / minuteLimit) * 100) : 0;
  const showBillingControls = Boolean(billingSummary?.monetization_enabled);
  const showManageBillingButton = Boolean(
    showBillingControls &&
    billingSummary &&
    (isPaidBillingPlan(billingSummary.plan) ||
      billingSummary.subscription_provider === "stripe"),
  );
  const showPlanPicker = Boolean(
    showBillingControls &&
    billingSummary &&
    !isPaidBillingPlan(billingSummary.plan) &&
    !paymentNeedsUpdate,
  );
  const currentPlanLabel = currentPaidPlan ? plans.planName(currentPaidPlan.id) : plans.planName(billingSummary?.plan ?? "free");

  return (
    <main className={cn("mx-auto w-full max-w-6xl px-4 pt-8 sm:px-8 md:pt-10", showSaveBar ? "pb-32" : "pb-16")}>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-3xl font-bold tracking-tight">{t("title")}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t("intro")}</p>
        </div>
        <div className="flex items-center gap-2">
          <Link href="/setup" className="rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-muted">
            Setup Wizard
          </Link>
          <Link href="/status" className="rounded-lg border px-3 py-1.5 text-xs font-medium hover:bg-muted">
            Health &amp; Diagnostics
          </Link>
        </div>
      </div>

      <div className="mt-8 grid gap-8 md:grid-cols-[220px_minmax(0,1fr)]">
        <nav aria-label="Settings sections" className="flex gap-1.5 overflow-x-auto pb-2 md:flex-col md:overflow-visible md:pb-0">
          {SETTINGS_GROUPS.map((group) => {
            const Icon = group.icon;
            const isActive = activeGroup === group.id;
            return (
              <button
                key={group.id}
                type="button"
                onClick={() => {
                  setActiveGroup(group.id);
                  if (group.id === "advanced") setAdvancedExpanded(true);
                }}
                aria-current={isActive ? "page" : undefined}
                className={cn(
                  "flex shrink-0 items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm font-medium transition-colors",
                  isActive
                    ? "bg-foreground text-background"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                <span>{group.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="space-y-6 min-w-0">
          {activeGroup === "general" && (
            <>
              <AppearanceSection Section={Section} />
              <LocalCreatorNameSection currentName={session.user.name} Section={Section} />
              <Section icon={<Languages className="size-4" />} title={tLang("label")} description={t("languageDescription")}>
                <div className="space-y-4">
                  <LanguageSwitcher />
                  <div className="grid gap-2 sm:max-w-xs">
                    <Label htmlFor="pref-timezone" className="text-xs text-muted-foreground">Default Timezone (Scheduling &amp; Logs)</Label>
                    <Input
                      id="pref-timezone"
                      value={systemPrefs.timezone}
                      onChange={(e) => updateSystemPref("timezone", e.target.value)}
                      placeholder="UTC"
                    />
                  </div>
                </div>
              </Section>
              <Section icon={<Mail className="size-4" />} title={t("notifications.title")} description={t("notifications.description")}>
                {preferencesQuery.isError || (!preferencesQuery.data && preferencesQuery.errorUpdateCount > 0) ? (
                  <Alert className="border-amber-200 bg-amber-50 dark:border-amber-900/60 dark:bg-amber-950/30">
                    <AlertCircle className="h-4 w-4 text-amber-600" />
                    <AlertDescription className="flex flex-wrap items-center justify-between gap-3 text-sm">
                      <span>{t("loadFailed")}</span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={preferencesQuery.isFetching}
                        onClick={() => void preferencesQuery.refetch()}
                      >
                        {t("retryLoad")}
                      </Button>
                    </AlertDescription>
                  </Alert>
                ) : (
                  <div className="space-y-4">
                    <div className="flex items-center justify-between gap-4">
                      <Label htmlFor="completion-emails" className="flex-col items-start gap-0.5">
                        <span className="text-sm font-medium">{t("notifications.emails")}</span>
                        <span className="text-xs font-normal text-muted-foreground">{t("notifications.emailsHint")}</span>
                      </Label>
                      <Switch id="completion-emails" checked={completionEmails} onCheckedChange={setCompletionEmails} disabled={isLoading} />
                    </div>
                    {socialAccess === true && (
                      <div className="flex items-center justify-between gap-4 border-t pt-4">
                        <Label htmlFor="publish-emails" className="flex-col items-start gap-0.5">
                          <span className="text-sm font-medium">{t("notifications.publishEmails")}</span>
                          <span className="text-xs font-normal text-muted-foreground">{t("notifications.publishEmailsHint")}</span>
                        </Label>
                        <Switch id="publish-emails" checked={publishEmails} onCheckedChange={setPublishEmails} disabled={isLoading} />
                      </div>
                    )}
                  </div>
                )}
              </Section>
              {showBillingControls && billingSummary && (
                <Section
                  id="plan"
                  tour="settings-plan"
                  icon={<CreditCard className="size-4" />}
                  title={t("plan.title")}
                  description={paymentNeedsUpdate || isPaidBillingPlan(billingSummary.plan) ? t("plan.paidDescription") : t("plan.freeDescription")}
                >
                  <div className="space-y-4">
                    {paymentNeedsUpdate && <PaymentFailedBanner />}
                    {billingSummary.cancel_at && (
                      <SubscriptionCancelBanner
                        cancelAt={billingSummary.cancel_at}
                        onRestarted={() => updateBillingSummary({ cancel_at: null })}
                      />
                    )}
                    <UpgradeThankYou
                      active={celebration === "show"}
                      planName={currentPlanLabel}
                      minutes={minuteLimit === null ? null : plans.formatMinutes(minuteLimit)}
                      resolution={billingSummary.output_short_side ? `${billingSummary.output_short_side}p` : null}
                      onClose={() => setCelebration(null)}
                    >
                      <div className="h-full rounded-xl bg-muted/50 p-4">
                        <div className="flex items-baseline justify-between gap-3">
                          <p className="font-semibold">
                            {currentPlanLabel}
                            <span className="ml-2 text-xs font-normal capitalize text-muted-foreground">{billingSummary.subscription_status}</span>
                          </p>
                          <p className="text-sm tabular-nums text-muted-foreground">
                            {minuteLimit === null ? t("plan.usageMinutes", { used: usageMinutes }) : t("plan.usageMinutesOf", { used: usageMinutes, limit: minuteLimit })}
                          </p>
                        </div>
                        {minuteLimit !== null && (
                          <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-background">
                            <div className="h-full rounded-full bg-brand" style={{ width: `${usagePct}%` }} />
                          </div>
                        )}
                        <p className="mt-2 text-xs text-muted-foreground">
                          {paymentNeedsUpdate && !upgradeState?.isPaid
                            ? t("paymentFailed.paused")
                            : !upgradeState?.isPaid
                            ? t("plan.noneYet")
                            : minuteLimit === null
                            ? t("plan.minutesThisMonth", { used: usageMinutes })
                            : upgradeState.atLimit
                            ? (upgradeState.resetsOn
                              ? t("plan.allUsedRefresh", { limit: plans.formatMinutes(minuteLimit), date: upgradeState.resetsOn })
                              : t("plan.allUsedPeriod", { limit: plans.formatMinutes(minuteLimit) }))
                            : (upgradeState.resetsOn
                              ? t("plan.leftRefresh", { left: plans.formatMinutes(Math.max(minuteLimit - usageMinutes, 0)), date: upgradeState.resetsOn })
                              : t("plan.leftPeriod", { left: plans.formatMinutes(Math.max(minuteLimit - usageMinutes, 0)) }))}
                        </p>
                        {showManageBillingButton && (
                          <div className="mt-3">
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={isBillingActionLoading}
                              onClick={() => void handleBillingAction()}
                            >
                              {t("plan.manage")}
                            </Button>
                          </div>
                        )}
                      </div>
                    </UpgradeThankYou>
                    {showPlanPicker && (
                      <div className="space-y-3 border-t pt-4">
                        <BillingIntervalToggle
                          value={billingInterval}
                          onChange={setBillingInterval}
                          plan={paidPlans[0]}
                        />
                        <div className="grid gap-3 sm:grid-cols-2">
                          {paidPlans.map((plan) => (
                            <div key={plan.id} className="flex items-center justify-between gap-3 rounded-xl border p-3">
                              <div className="min-w-0">
                                <p className="text-sm font-medium">{plans.planName(plan.id)}</p>
                                <p className="text-xs text-muted-foreground">
                                  {plans.formatMinutes(plan.minuteLimit)} / {billingInterval}
                                </p>
                              </div>
                              <Button
                                type="button"
                                size="sm"
                                disabled={isBillingActionLoading}
                                onClick={() => void handlePlanChange(plan.id, billingInterval)}
                              >
                                {t("plan.choose", { name: plans.planName(plan.id) })}
                              </Button>
                            </div>
                          ))}
                        </div>
                        <CreatorCodeField />
                      </div>
                    )}
                  </div>
                </Section>
              )}
              <EmailChangeSection
                email={session.user.email}
                emailVerified={session.user.emailVerified}
                onChanged={() => void refetchSession()}
              />
            </>
          )}

          {activeGroup === "processing" && (
            <Section icon={<Cpu className="size-4" />} title="Processing &amp; Download Warnings" description="Configure default clip counts, processing modes, and large-video warning thresholds.">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="pref-clip-count">Default clip count</Label>
                  <Input
                    id="pref-clip-count"
                    type="number"
                    min={1}
                    max={20}
                    value={systemPrefs.default_clip_count}
                    onChange={(e) => updateSystemPref("default_clip_count", Math.max(1, Math.min(20, Number(e.target.value) || 5)))}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pref-proc-mode">Default processing mode</Label>
                  <Select value={systemPrefs.default_processing_mode} onValueChange={(v) => updateSystemPref("default_processing_mode", v)}>
                    <SelectTrigger id="pref-proc-mode"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="fast">Fast (CPU recommended)</SelectItem>
                      <SelectItem value="balanced">Balanced</SelectItem>
                      <SelectItem value="quality">Quality</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pref-dur-warn">Duration warning threshold (seconds)</Label>
                  <Input
                    id="pref-dur-warn"
                    type="number"
                    min={60}
                    max={14400}
                    value={systemPrefs.duration_warning_seconds}
                    onChange={(e) => updateSystemPref("duration_warning_seconds", Math.max(60, Number(e.target.value) || 600))}
                  />
                  <p className="text-[11px] text-muted-foreground">Default: 600s (10 minutes)</p>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pref-size-warn">Large file warning threshold (MB)</Label>
                  <Input
                    id="pref-size-warn"
                    type="number"
                    min={50}
                    max={50000}
                    value={systemPrefs.file_size_warning_mb}
                    onChange={(e) => updateSystemPref("file_size_warning_mb", Math.max(50, Number(e.target.value) || 500))}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pref-disk-warn">Low disk warning threshold (GB)</Label>
                  <Input
                    id="pref-disk-warn"
                    type="number"
                    min={1}
                    max={500}
                    value={systemPrefs.low_disk_warning_gb}
                    onChange={(e) => updateSystemPref("low_disk_warning_gb", Math.max(1, Number(e.target.value) || 5))}
                  />
                </div>
              </div>
            </Section>
          )}

          {activeGroup === "transcription" && (
            <Section icon={<Mic className="size-4" />} title="Transcription Preferences" description="Configure spoken-word speech recognition defaults without compromising local CPU optimization.">
              <div className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="pref-trans-provider">Preferred provider</Label>
                    <Select value={systemPrefs.preferred_transcription_provider} onValueChange={(v) => updateSystemPref("preferred_transcription_provider", v)}>
                      <SelectTrigger id="pref-trans-provider"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="faster_whisper">faster-whisper (Local CPU INT8)</SelectItem>
                        <SelectItem value="assemblyai">AssemblyAI (Cloud API)</SelectItem>
                        <SelectItem value="soniox">Soniox (Cloud API)</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="pref-trans-lang">Transcription language</Label>
                    <Input
                      id="pref-trans-lang"
                      value={systemPrefs.transcription_language}
                      onChange={(e) => updateSystemPref("transcription_language", e.target.value || "auto")}
                      placeholder="auto"
                    />
                  </div>
                </div>
                <div className="flex items-center justify-between border-t pt-4">
                  <Label htmlFor="pref-word-ts" className="flex-col items-start gap-0.5">
                    <span>Word-level timestamps</span>
                    <span className="text-xs font-normal text-muted-foreground">Required for synchronized active-word captions and precise clip cuts.</span>
                  </Label>
                  <Switch id="pref-word-ts" checked={systemPrefs.word_timestamps_enabled} onCheckedChange={(v) => updateSystemPref("word_timestamps_enabled", v)} />
                </div>
                <div className="flex items-center justify-between border-t pt-4">
                  <Label htmlFor="pref-trans-cache" className="flex-col items-start gap-0.5">
                    <span>Transcript caching</span>
                    <span className="text-xs font-normal text-muted-foreground">Reuse completed transcripts on retries and re-renders so videos aren&apos;t re-transcribed.</span>
                  </Label>
                  <Switch id="pref-trans-cache" checked={systemPrefs.transcript_cache_enabled} onCheckedChange={(v) => updateSystemPref("transcript_cache_enabled", v)} />
                </div>
              </div>
            </Section>
          )}

          {activeGroup === "captions" && (
            <>
              <Section icon={<Captions className="size-4" />} title="Subtitle &amp; Overlay Controls" description="Keep burned-in video subtitles, opening hooks, and YouTube CC tracks independent.">
                <div className="space-y-4">
                  <div className="flex items-center justify-between">
                    <Label htmlFor="pref-burn-sub" className="flex-col items-start gap-0.5">
                      <span>Burned-in captions default</span>
                      <span className="text-xs font-normal text-muted-foreground">Render synchronized spoken-word captions directly into exported MP4s.</span>
                    </Label>
                    <Switch id="pref-burn-sub" checked={systemPrefs.burn_in_captions} onCheckedChange={(v) => updateSystemPref("burn_in_captions", v)} />
                  </div>
                  <div className="flex items-center justify-between border-t pt-4">
                    <Label htmlFor="pref-hook-overlay" className="flex-col items-start gap-0.5">
                      <span>Opening hook overlay</span>
                      <span className="text-xs font-normal text-muted-foreground">Show an editorial opening framing overlay when supported by template.</span>
                    </Label>
                    <Switch id="pref-hook-overlay" checked={systemPrefs.opening_hook_overlay} onCheckedChange={(v) => updateSystemPref("opening_hook_overlay", v)} />
                  </div>
                  <div className="flex items-center justify-between border-t pt-4">
                    <Label htmlFor="pref-yt-cc" className="flex-col items-start gap-0.5">
                      <span>YouTube CC track upload default</span>
                      <span className="text-xs font-normal text-muted-foreground">Upload an independent SRT/VTT caption track to YouTube (requires youtube.force-ssl scope).</span>
                    </Label>
                    <Switch id="pref-yt-cc" checked={systemPrefs.youtube_cc_upload} onCheckedChange={(v) => updateSystemPref("youtube_cc_upload", v)} />
                  </div>
                  <div className="flex items-center justify-between border-t pt-4">
                    <Label htmlFor="pref-cap-guide" className="flex-col items-start gap-0.5">
                      <span>Optional caption generation guidelines</span>
                      <span className="text-xs font-normal text-muted-foreground">Apply docs/optional/CAPTION_GENERATION_GUIDELINES.md when present (falls back cleanly if missing).</span>
                    </Label>
                    <Switch id="pref-cap-guide" checked={systemPrefs.caption_guidelines_enabled} onCheckedChange={(v) => updateSystemPref("caption_guidelines_enabled", v)} />
                  </div>
                </div>
              </Section>

              {!seeded ? (
                <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-5">
                  <p className="text-sm">{t("loadFailed")}</p>
                  <Button variant="outline" disabled={preferencesQuery.isFetching} onClick={() => void preferencesQuery.refetch()}>
                    {preferencesQuery.isFetching && <Loader2 aria-hidden className="size-4 animate-spin" />}
                    {t("retryLoad")}
                  </Button>
                </div>
              ) : (
                <Section tour="settings-captions" icon={<Type className="size-4" />} title={t("captions.title")} description={t("captions.description")}>
                  <div className="grid gap-6 sm:grid-cols-[minmax(0,1fr)_150px]">
                    <div className="space-y-5">
                      <div className="space-y-2">
                        <Label htmlFor="caption-default-font" className="text-sm">{t("captions.font")}</Label>
                        <Select value={fontFamily} onValueChange={setFontFamily} disabled={isLoading}>
                          <SelectTrigger id="caption-default-font" className="w-full"><SelectValue placeholder={t("captions.selectFont")} /></SelectTrigger>
                          <SelectContent>
                            {availableFonts.map((font) => (
                              <FontSelectOption key={font.name} font={font} />
                            ))}
                            {availableFonts.length === 0 && <FontSelectOption font={{ name: "TikTokSans-Regular", display_name: "TikTok Sans Regular", scope: "system" }} />}
                          </SelectContent>
                        </Select>
                      </div>

                      <div className="space-y-3">
                        <div className="flex items-center justify-between">
                          <Label className="text-sm">{t("captions.size")}</Label>
                          <span className="text-xs tabular-nums text-muted-foreground">{fontSize}px</span>
                        </div>
                        <Slider value={[fontSize]} onValueChange={(value) => setFontSize(value[0])} max={48} min={12} step={2} disabled={isLoading} aria-label={t("captions.fontSize")} />
                      </div>

                      <div className="space-y-2">
                        <Label className="text-sm">{t("captions.color")}</Label>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {["#FFFFFF", "#000000", "#FFD700", "#FF6B6B", "#4ECDC4", "#45B7D1"].map((color) => (
                            <button
                              key={color}
                              type="button"
                              onClick={() => setFontColor(color)}
                              disabled={isLoading}
                              title={color}
                              aria-label={t("captions.captionColor", { color })}
                              className={cn("size-8 rounded-full border-2 transition-transform hover:scale-110 disabled:cursor-not-allowed", fontColor.toUpperCase() === color ? "border-foreground" : "border-border")}
                              style={{ backgroundColor: color }}
                            />
                          ))}
                          <label className="relative size-8 cursor-pointer overflow-hidden rounded-full border-2 border-dashed border-border" title={t("captions.customColor")}>
                            <input type="color" value={fontColor} onChange={(e) => setFontColor(e.target.value)} disabled={isLoading} className="absolute inset-0 cursor-pointer opacity-0" aria-label={t("captions.customCaptionColor")} />
                            <span className="absolute inset-1 rounded-full bg-[conic-gradient(red,yellow,lime,cyan,blue,magenta,red)]" />
                          </label>
                          <Input
                            type="text"
                            value={fontColor}
                            onChange={(e) => setFontColor(e.target.value)}
                            disabled={isLoading}
                            placeholder="#FFFFFF"
                            aria-label={t("captions.captionColorHex")}
                            className="ml-1 h-8 w-24 font-mono text-xs"
                            pattern="^#[0-9A-Fa-f]{6}$"
                          />
                        </div>
                      </div>
                    </div>

                    <div className="relative mx-auto aspect-[9/16] w-full max-w-[150px] overflow-hidden rounded-xl bg-[radial-gradient(circle_at_50%_30%,oklch(0.5_0.05_50),oklch(0.2_0.01_50))]" aria-label={t("captions.preview")}>
                      <p
                        className="absolute inset-x-2 top-[70%] text-center font-bold leading-snug"
                        style={{
                          color: fontColor,
                          fontFamily: `'${fontFamily}', system-ui, sans-serif`,
                          fontSize: `${Math.max(Math.min(fontSize * 0.5, 18), 9)}px`,
                          textShadow: "0 2px 6px rgba(0,0,0,0.8), 0 0 2px rgba(0,0,0,0.9)",
                        }}
                      >
                        {t("captions.sample")}
                      </p>
                    </div>
                  </div>
                </Section>
              )}
            </>
          )}

          {activeGroup === "rendering" && (
            <Section icon={<Film className="size-4" />} title="Rendering &amp; Output Quality" description="Default aspect ratio and CPU-optimized FFmpeg libx264 rendering preferences.">
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="pref-layout">Default aspect ratio</Label>
                  <Select value={systemPrefs.default_vertical_layout} onValueChange={(v) => updateSystemPref("default_vertical_layout", v)}>
                    <SelectTrigger id="pref-layout"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="vertical">Vertical (9:16)</SelectItem>
                      <SelectItem value="original">Original aspect</SelectItem>
                      <SelectItem value="square">Square (1:1)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="pref-res">Target resolution</Label>
                  <Select value={systemPrefs.render_resolution} onValueChange={(v) => updateSystemPref("render_resolution", v)}>
                    <SelectTrigger id="pref-res"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="1080p">1080p Full HD</SelectItem>
                      <SelectItem value="720p">720p HD (faster encode)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <p className="mt-4 text-xs text-muted-foreground">
                Sequential rendering (1 clip at a time) and libx264 ultrafast encoding remain active by default for laptop stability.
              </p>
            </Section>
          )}

          {activeGroup === "storage" && (
            <Section icon={<HardDrive className="size-4" />} title="Storage &amp; Cleanup Policy" description="Control how original source downloads and expired scratch files are retained or freed.">
              <div className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="pref-retention">Source retention policy</Label>
                    <Select value={systemPrefs.source_retention_policy} onValueChange={(v) => updateSystemPref("source_retention_policy", v)}>
                      <SelectTrigger id="pref-retention"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="delete_on_completion">Clean up original download after task finishes</SelectItem>
                        <SelectItem value="retain">Retain original download for re-clipping</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="pref-temp-hours">Orphan grace period (hours)</Label>
                    <Input
                      id="pref-temp-hours"
                      type="number"
                      min={1}
                      max={720}
                      value={systemPrefs.temp_retention_hours}
                      onChange={(e) => updateSystemPref("temp_retention_hours", Math.max(1, Number(e.target.value) || 24))}
                    />
                  </div>
                </div>
                <div className="flex items-center justify-between border-t pt-4">
                  <Label htmlFor="pref-auto-orphan" className="flex-col items-start gap-0.5">
                    <span>Periodic orphan cleanup</span>
                    <span className="text-xs font-normal text-muted-foreground">Safely remove expired unreferenced temp artifacts while protecting active/paused jobs.</span>
                  </Label>
                  <Switch id="pref-auto-orphan" checked={systemPrefs.auto_cleanup_orphans} onCheckedChange={(v) => updateSystemPref("auto_cleanup_orphans", v)} />
                </div>
                {storageSummary && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-muted/30 p-3 text-xs">
                    <span>
                      Managed usage: {((storageSummary.managed_bytes ?? 0) / (1024 * 1024)).toFixed(1)} MB · Disk free:{" "}
                      {storageSummary.disk?.available_bytes
                        ? `${(storageSummary.disk.available_bytes / (1024 ** 3)).toFixed(1)} GB`
                        : "Unknown"}
                    </span>
                    <Link href="/status" className="font-medium underline">Open Storage Audit</Link>
                  </div>
                )}
              </div>
            </Section>
          )}

          {activeGroup === "publishing" && (
            <Section icon={<Youtube className="size-4" />} title="YouTube Publishing Defaults" description="Set default batch scheduling intervals, privacy levels, and channel shortcuts.">
              <div className="space-y-4">
                <div className="grid gap-4 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="pref-pub-interval">Default schedule gap (minutes)</Label>
                    <Input
                      id="pref-pub-interval"
                      type="number"
                      min={15}
                      max={10080}
                      value={systemPrefs.default_publishing_interval_minutes}
                      onChange={(e) => updateSystemPref("default_publishing_interval_minutes", Math.max(15, Number(e.target.value) || 120))}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="pref-pub-privacy">Default upload privacy</Label>
                    <Select value={systemPrefs.default_upload_privacy} onValueChange={(v) => updateSystemPref("default_upload_privacy", v)}>
                      <SelectTrigger id="pref-pub-privacy"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="private">Private (Recommended until verified)</SelectItem>
                        <SelectItem value="unlisted">Unlisted</SelectItem>
                        <SelectItem value="public">Public</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="flex items-center justify-between border-t pt-4">
                  <Label htmlFor="pref-pub-notify" className="flex-col items-start gap-0.5">
                    <span>Notify subscribers on publish</span>
                    <span className="text-xs font-normal text-muted-foreground">Default preference passed to YouTube when publishing scheduled uploads.</span>
                  </Label>
                  <Switch id="pref-pub-notify" checked={systemPrefs.default_notify_subscribers} onCheckedChange={(v) => updateSystemPref("default_notify_subscribers", v)} />
                </div>
                <div className="flex flex-wrap gap-2 pt-2">
                  <Button asChild variant="outline" size="sm"><Link href="/publishing">Open Publishing Center</Link></Button>
                  {socialAccess === true && <Button asChild variant="outline" size="sm"><Link href="/settings/social">Connected Social Accounts</Link></Button>}
                </div>
              </div>
            </Section>
          )}

          {activeGroup === "integrations" && (
            <Section icon={<Bot className="size-4" />} title="AI Ecosystem &amp; MCP Automation" description="Connect OpenCode, Claude, or external automation tools using workspace API keys.">
              <div className="flex flex-wrap gap-3">
                <Button asChild variant="outline" size="sm"><Link href="/connect">AI Ecosystem &amp; MCP Setup</Link></Button>
                <Button asChild variant="outline" size="sm"><Link href="/settings/api-keys">Manage API Keys</Link></Button>
                <Button asChild variant="outline" size="sm"><Link href="/setup">Run Dependency Checks</Link></Button>
              </div>
            </Section>
          )}

          {activeGroup === "advanced" && (
            <div className="space-y-6">
              <details
                open={advancedExpanded}
                onToggle={(e) => setAdvancedExpanded((e.currentTarget as HTMLDetailsElement).open)}
                className="rounded-2xl border bg-background p-5"
              >
                <summary className="flex cursor-pointer items-center justify-between text-sm font-semibold">
                  <span className="flex items-center gap-2"><ShieldCheck className="size-4" />Advanced Diagnostics, Environment Validation &amp; Account</span>
                  <ChevronDown className={cn("size-4 transition-transform", advancedExpanded && "rotate-180")} />
                </summary>
                <div className="mt-5 space-y-6">
                  <div className="flex flex-wrap gap-3">
                    <Button asChild variant="outline" size="sm"><Link href="/status">System Health &amp; Safe Diagnostics Export</Link></Button>
                    <Button asChild variant="outline" size="sm"><Link href="/setup">Environment Setup Wizard</Link></Button>
                  </div>

                  <Section icon={<Info className="size-4" />} title={t("about.title")} description={t("about.credit")}>
                    <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
                      <a className="underline underline-offset-4" href={GITHUB_URL}>{t("about.repository")}</a>
                      <a className="underline underline-offset-4" href={DEFAULT_SITE_URL}>Repository &amp; Docs</a>
                    </div>
                  </Section>

                  <DeleteAccountSection
                    email={session.user.email}
                    hasAppStoreSubscription={
                      billingSummary?.subscription_provider === "apple" &&
                      ["active", "trialing", "past_due"].includes(billingSummary.subscription_status)
                    }
                  />
                </div>
              </details>
            </div>
          )}

          {error && (
            <Alert className="border-red-200 bg-red-50 dark:border-red-900/60 dark:bg-red-950/40">
              <AlertCircle className="h-4 w-4 text-red-500" />
              <AlertDescription className="text-sm text-red-700 dark:text-red-300">
                {error}
                {canCancelTransfer && <Button type="button" variant="outline" className="ml-3" disabled={isBillingActionLoading} onClick={cancelTransferRenewal}>{t("plan.transferCancel")}</Button>}
              </AlertDescription>
            </Alert>
          )}
        </div>
      </div>

      {showSaveBar && (
        <div className="fixed inset-x-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-30 flex justify-center px-4 pb-4 pointer-events-none md:bottom-0 md:pb-6 md:pl-64">
          <div className="pointer-events-auto flex w-full max-w-3xl animate-in fade-in slide-in-from-bottom-4 duration-200 items-center justify-between gap-4 rounded-2xl border bg-background/95 px-4 py-3 shadow-lg max-md:mr-14">
            <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
              {success ? <><Check className="size-4 text-emerald-600" />{t("save.saved")}</>
                : <><span className="size-2 rounded-full bg-brand" />{t("save.unsaved")}</>}
            </p>
            <Button onClick={handleSavePreferences} disabled={isLoading}>
              {isLoading ? <><Loader2 className="size-4 animate-spin" />{t("save.saving")}</> : t("save.button")}
            </Button>
          </div>
        </div>
      )}
    </main>
  );
}

function AppearanceSection({
  Section,
}: {
  Section: React.ComponentType<{ icon: React.ReactNode; title: string; description: string; children: React.ReactNode }>;
}) {
  const { theme, setTheme } = useTheme();
  const { accent, setAccent } = useAccentColor();

  return (
    <Section
      icon={<Palette className="size-4" />}
      title="Appearance"
      description="Choose a light or dark theme and your accent color."
    >
      <div className="space-y-5">
        <div>
          <p className="mb-2 text-xs font-medium text-muted-foreground">Theme</p>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {APP_THEMES.map((item) => {
              const active = theme === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTheme(item.id)}
                  className={cn(
                    "flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left text-xs font-medium transition-colors",
                    active ? "border-brand bg-brand-soft/60 text-foreground" : "hover:bg-muted/60",
                  )}
                >
                  <span
                    className="size-4 shrink-0 rounded-full border"
                    style={{ backgroundColor: item.preview }}
                  />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <p className="mb-2 text-xs font-medium text-muted-foreground">Accent Color</p>
          <div className="flex flex-wrap gap-2">
            {ACCENT_COLORS.map((c) => {
              const active = accent === c.id;
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setAccent(c.id)}
                  className={cn(
                    "flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors",
                    active ? "border-foreground bg-muted text-foreground" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <span className="size-3 rounded-full" style={{ backgroundColor: c.swatch }} />
                  {c.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </Section>
  );
}

function LocalCreatorNameSection({
  currentName,
  Section,
}: {
  currentName: string;
  Section: typeof import("@/app/settings/page").default extends never ? never : React.ComponentType<{ icon: React.ReactNode; title: string; description: string; children: React.ReactNode }>;
}) {
  const [name, setName] = useState(currentName || "Local");
  useEffect(() => {
    setName(currentName || "Local");
  }, [currentName]);

  return (
    <Section
      icon={<UserIcon className="size-4" />}
      title="Creator Name"
      description="Shown on the dashboard greeting and in the sidebar."
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          setLocalCreatorName(name);
          toast.success("Creator name updated");
        }}
        className="flex max-w-sm items-center gap-2"
      >
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Your name"
          aria-label="Creator Name"
        />
        <Button type="submit" size="sm">
          Save
        </Button>
      </form>
    </Section>
  );
}

function Section({ id, tour, icon, title, description, children }: { id?: string; /** `data-tour` target for the welcome tour. */ tour?: string; icon: React.ReactNode; title: string; description: string; children: React.ReactNode }) {
  return (
    <section id={id} data-tour={tour} className="scroll-mt-6 rounded-2xl border bg-background">
      <div className="flex items-start gap-3 border-b px-5 py-4">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted">{icon}</span>
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
      </div>
      <div className="p-5">{children}</div>
    </section>
  );
}

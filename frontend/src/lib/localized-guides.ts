import { defaultLocale, isLocale, type Locale } from "@/i18n/config";

export const GUIDE_LOCALES = ["en", "es", "pt", "id"] as const;

export function contentLangAttr(
  supported: readonly Locale[] | undefined,
  activeLocale: string | null | undefined,
): Locale | undefined {
  if (!supported || supported.length === 0) return undefined;
  const normalized: Locale = isLocale(activeLocale) ? activeLocale : defaultLocale;
  if (supported.includes(normalized)) return undefined;
  return supported.includes(defaultLocale) ? defaultLocale : supported[0];
}

"use client";

import { ThemeProvider as NextThemesProvider } from "next-themes";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useState } from "react";

export const APP_THEMES = [
  { id: "light-lavender", label: "Lavender Mist", mode: "light", preview: "#e8e3f8" },
  { id: "light-sky", label: "Cool Sky", mode: "light", preview: "#dfeaf8" },
  { id: "dark", label: "Midnight", mode: "dark", preview: "#171412" },
  { id: "dark-slate", label: "Slate Dark", mode: "dark", preview: "#1f2733" },
] as const;

export const ACCENT_COLORS = [
  { id: "violet", label: "Violet", swatch: "#7c3aed" },
  { id: "blue", label: "Blue", swatch: "#2563eb" },
  { id: "emerald", label: "Emerald", swatch: "#10b981" },
  { id: "rose", label: "Rose", swatch: "#f43f5e" },
  { id: "amber", label: "Amber", swatch: "#f59e0b" },
  { id: "crimson", label: "Crimson", swatch: "#dc2626" },
] as const;

export type AccentId = (typeof ACCENT_COLORS)[number]["id"];

const ACCENT_STORAGE_KEY = "clipscast:accent";
const AppThemeScope = createContext<(active: boolean) => void>(() => {});
const AccentContext = createContext<{ accent: AccentId; setAccent: (next: AccentId) => void }>({
  accent: "violet",
  setAccent: () => {},
});

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

/** Light by default; supports 2 light themes, 2 dark themes, and custom accent colors. */
export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [accent, setAccentState] = useState<AccentId>("violet");

  useIsomorphicLayoutEffect(() => {
    try {
      const saved = localStorage.getItem(ACCENT_STORAGE_KEY) as AccentId | null;
      if (saved && ACCENT_COLORS.some((c) => c.id === saved)) {
        setAccentState(saved);
        document.documentElement.setAttribute("data-accent", saved);
      } else {
        document.documentElement.setAttribute("data-accent", "violet");
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  const setAccent = useCallback((next: AccentId) => {
    setAccentState(next);
    document.documentElement.setAttribute("data-accent", next);
    try {
      localStorage.setItem(ACCENT_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  return (
    <AppThemeScope.Provider value={() => {}}>
      <AccentContext.Provider value={{ accent, setAccent }}>
        <NextThemesProvider
          attribute="class"
          themes={["light-lavender", "light-sky", "dark", "dark-slate"]}
          defaultTheme="light-lavender"
          enableSystem={false}
          disableTransitionOnChange
        >
          {children}
        </NextThemesProvider>
      </AccentContext.Provider>
    </AppThemeScope.Provider>
  );
}

export function useAccentColor() {
  return useContext(AccentContext);
}

export function useAppTheme(active: boolean) {
  const setShellActive = useContext(AppThemeScope);
  useEffect(() => {
    if (!active) return;
    setShellActive(true);
    return () => setShellActive(false);
  }, [active, setShellActive]);
}

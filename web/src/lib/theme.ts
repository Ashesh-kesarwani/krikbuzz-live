import { useCallback, useEffect, useState } from 'react';

export type ThemePreference = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

const THEME_KEY = 'krikbuzz:theme:v1';

function systemTheme(): ResolvedTheme {
  if (typeof window === 'undefined' || !window.matchMedia) return 'light';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function storedPreference(): ThemePreference {
  if (typeof window === 'undefined') return 'system';
  try {
    const value = window.localStorage.getItem(THEME_KEY);
    return value === 'light' || value === 'dark' ? value : 'system';
  } catch {
    return 'system';
  }
}

function applyTheme(theme: ResolvedTheme): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.dataset.theme = theme;
  root.style.colorScheme = theme;
  const color = theme === 'dark' ? '#070a1a' : '#f6f4ff';
  document.querySelectorAll('meta[name="theme-color"]').forEach((meta) => meta.setAttribute('content', color));
}

export interface ThemeController {
  theme: ResolvedTheme;
  preference: ThemePreference;
  toggleTheme: () => void;
}

/** Theme follows the OS by default; the header toggle pins light/dark explicitly. */
export function useTheme(): ThemeController {
  const [preference, setPreference] = useState<ThemePreference>(() => storedPreference());
  const [theme, setTheme] = useState<ResolvedTheme>(() =>
    storedPreference() === 'system' ? systemTheme() : (storedPreference() as ResolvedTheme),
  );

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  // Keep following OS changes while the fan has not pinned a theme.
  useEffect(() => {
    if (preference !== 'system' || !window.matchMedia) return;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (): void => setTheme(media.matches ? 'dark' : 'light');
    media.addEventListener?.('change', onChange);
    return () => media.removeEventListener?.('change', onChange);
  }, [preference]);

  const toggleTheme = useCallback(() => {
    setTheme((current) => {
      const next: ResolvedTheme = current === 'dark' ? 'light' : 'dark';
      setPreference(next);
      try {
        window.localStorage.setItem(THEME_KEY, next);
      } catch {
        // Private mode: the toggle still works for this tab.
      }
      return next;
    });
  }, []);

  return { theme, preference, toggleTheme };
}

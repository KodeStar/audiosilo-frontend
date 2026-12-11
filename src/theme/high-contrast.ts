import { Uniwind } from 'uniwind';

import { colors, type ThemeColors } from '@/theme/tokens';

/** Where the Settings > Appearance "High contrast" choice is stored (AsyncStorage). */
export const HIGH_CONTRAST_STORAGE_KEY = 'audiosilo.highContrast';

/** Settings > Appearance > High contrast: follow the OS, or on / off whatever it asks. */
export type HighContrastPref = 'system' | 'on' | 'off';

export const HIGH_CONTRAST_PREFS: readonly HighContrastPref[] = ['system', 'on', 'off'];

const isHighContrastPref = (value: unknown): value is HighContrastPref =>
  HIGH_CONTRAST_PREFS.includes(value as HighContrastPref);

/**
 * The stored choice: a stored pref as is. Builds up to 2.7.0 stored a boolean switch whose
 * off followed the OS, so a legacy `true` is `on` and a legacy `false` is `system`, as is
 * anything else (nothing stored, a corrupt value). Not written back: the next pick does.
 */
export function restoredHighContrast(saved: unknown): HighContrastPref {
  if (saved === true) return 'on';
  return isHighContrastPref(saved) ? saved : 'system';
}

/**
 * Whether the high-contrast colours are in effect: `on` always, `off` never, whatever the OS asks;
 * `system` while the OS asks for more contrast (iOS Increase Contrast, Android high
 * contrast text, web `prefers-contrast: more`).
 */
export const highContrastActive = (osAsks: boolean, pref: HighContrastPref): boolean =>
  pref === 'on' || (pref === 'system' && osAsks);

/** A scheme's semantic colours, normal or high contrast (the generated token objects, so
 * the result is stable for a given pair). */
export const themeColors = (scheme: 'light' | 'dark', highContrast: boolean): ThemeColors =>
  highContrast ? colors.highContrast[scheme] : colors[scheme];

/** `brandInk` -> `--color-brand-ink`, `chart1` -> `--color-chart-1`: the Uniwind theme
 * variable a generated token backs (scripts/gen-tokens.mjs `camelName`, reversed). */
export const cssVariableName = (camel: string): string =>
  `--color-${camel.replace(/[A-Z0-9]/g, (c) => `-${c.toLowerCase()}`)}`;

/** The theme variables one scheme's high-contrast set changes (the rest never move), at
 * their normal or high-contrast values, as Uniwind's `updateCSSVariables` takes them. */
export function contrastVariables(
  scheme: 'light' | 'dark',
  highContrast: boolean,
): Record<string, string> {
  const normal = colors[scheme];
  const high = colors.highContrast[scheme];
  const values = highContrast ? high : normal;
  return Object.fromEntries(
    (Object.keys(normal) as (keyof ThemeColors)[])
      .filter((k) => normal[k] !== high[k])
      .map((k) => [cssVariableName(k), values[k]]),
  );
}

// What the theme variables hold now: the CSS starts with the normal colours. `null` after
// a write that failed part way (one scheme may hold either set), so the next call writes
// both schemes whatever it asks.
let applied: boolean | null = false;

/**
 * Puts the light and dark theme variables to their normal or high-contrast values, so
 * every themed class (`text-muted-foreground`, `border-input`, a scoped theme's too)
 * follows. Both schemes at once, so a later Light/Dark/System change keeps the contrast.
 * Turning it off writes the normal values back (Uniwind has no "reset"). Writes nothing
 * when the variables already hold what is asked, so a launch without high contrast leaves
 * them alone. Web: rules in Uniwind's own `<style>` (`.light{}` / `.dark{}`), which
 * outrank the layered theme CSS; native: Uniwind's per-theme variable store. Returns false
 * when a write fails (whatever colours are in place stay, and the next call writes again),
 * so a failure never reaches the error boundary.
 */
export function applyHighContrast(highContrast: boolean): boolean {
  if (highContrast === applied) return true;
  applied = null;
  try {
    for (const scheme of ['light', 'dark'] as const) {
      Uniwind.updateCSSVariables(scheme, contrastVariables(scheme, highContrast));
    }
  } catch {
    return false;
  }
  applied = highContrast;
  return true;
}

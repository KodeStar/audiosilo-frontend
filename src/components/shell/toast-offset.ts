import type { TransportPlace } from './shell-metrics';

/** The space kept between a toast and the chrome under it. */
const GAP = 12;
/** Only before the bottom chrome's first layout: about a tab bar above the home indicator. */
const FALLBACK_CHROME = 64;

export type ToastChrome = {
  /** True while a tab page is showing; false over a full-screen modal (the player, the
   * finished screen, onboarding), which has no tab bar or dock under it. */
  overTabs: boolean;
  /** Whether there is bottom chrome at all: always on a phone (the tab bar); on tablet
   * and desktop only the docked player bar, while a book is loaded. */
  hasChrome: boolean;
  /** The bottom safe-area inset (the home indicator). */
  safeBottom: number;
  /** The measured top edge of the bottom chrome (`bottomChromeTop`), from the window's
   * bottom edge; undefined until it has been laid out. */
  chromeTop?: number;
};

/**
 * How far below the window's TOP edge a toast sits instead, or undefined for the bottom: over
 * the full player on a phone under large text (fe#724). The player's controls and the toast both
 * grow with the text there, so one at the bottom covered the play button; below the player's
 * header (`playerHeader`, its bottom edge while the player is on top with no sheet open) it
 * covers only the cover and the titles. Until the page is scrolled: that brings the transport
 * row up under the header, so the toast goes to whichever side of the row has more room
 * (fe#740).
 */
export function toastTopOffset(c: {
  phone: boolean;
  largeText: boolean;
  playerHeader?: number;
  /** Where the transport row is now, from the header's bottom edge; undefined until measured. */
  transport?: TransportPlace;
  /** The lowest a toast at the bottom reaches, from the window's top. */
  floor: number;
}): number | undefined {
  if (!c.phone || !c.largeText || c.playerHeader === undefined) return undefined;
  const top = c.playerHeader + GAP;
  if (!c.transport) return top;
  const above = c.transport.top - GAP;
  const below = c.floor - (c.playerHeader + c.transport.bottom);
  return below > above ? undefined : top;
}

/**
 * How far above the window's bottom edge toasts sit (STYLEGUIDE section 8: above the tab
 * bar and mini player on a phone, above the docked player bar on tablet and desktop).
 * Pure, so every combination is tested without a shell.
 */
export function toastBottomOffset(c: ToastChrome): number {
  if (!c.overTabs) return c.safeBottom + 16;
  if (!c.hasChrome) return c.safeBottom + 20;
  return (c.chromeTop ?? c.safeBottom + FALLBACK_CHROME) + GAP;
}

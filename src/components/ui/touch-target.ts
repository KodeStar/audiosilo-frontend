import { type Insets, Platform } from 'react-native';

/**
 * The minimum touch target (STYLEGUIDE section 14) for a control sized in rem: 44 pt on iOS
 * and 44 px on the web, 48 dp on Android (Material's minimum, fe#267). The names say 44,
 * the iOS and web number.
 *
 * A rem is 16 px on the web but 14 pt on iOS and Android (`polyfills.rem` in
 * `uniwind.config.js`), so a rem-sized class that is 44 px on the web (`h-11`) is 38.5 pt
 * on a phone, and a small control (a 28 pt chip) is far below on both.
 */

/** Points per rem on iOS and Android: `polyfills.rem` in `uniwind.config.js` (the web
 * uses the browser's 16 px root). */
export const NATIVE_REM_PT = 14;

/** The minimum target on this platform: 48 dp on Android, 44 elsewhere. */
export function minTarget(): number {
  return Platform.OS === 'android' ? 48 : 44;
}

/**
 * The hit slop, on each side, that grows a control `rem` rem across (its class size:
 * `h-11` is 2.75) to the minimum target on this platform (`minTarget`). The SLOP policy, which the player's round
 * controls use on every platform: the control keeps its drawn size and the touch grows
 * around it.
 */
export function slopTo44(rem: number): number {
  const pt = Platform.OS === 'web' ? 16 : NATIVE_REM_PT;
  return slopForPx(rem * pt);
}

/** `slopTo44` for a control sized in px (a Button's 30 / 38, a segment's 30, the player's
 * round buttons): the same number on every platform, so only the target differs. */
export function slopForPx(px: number): number {
  return Math.max(0, Math.ceil((minTarget() - px) / 2));
}

/** How a small control reaches 44: a frame class (native) or a hit slop (web). */
export type TouchTarget = {
  /** iOS and Android: the pressable's own frame classes (at least 44 pt on each side the
   * control is sized on), around the drawn control. */
  frameClass?: string;
  /** The web: the slop that grows the drawn control's own box to 44 px. */
  hitSlop?: Insets;
};

/**
 * The FRAME policy for a small control (a chip, a row's icon action) `height` rem tall
 * and, when it has a fixed one, `width` rem wide (a text pill's width is its text's): on
 * iOS and Android the pressable itself is at least 44 pt (`frameClass`), because a slop
 * grows the touch but not the control's frame, which is what the accessibility tree
 * reports and device audits measure; on the web the control keeps its size and a slop
 * grows the touch (`hitSlop`, from `slopTo44`).
 */
export function touchTarget(height: number, width?: number): TouchTarget {
  if (Platform.OS === 'android') {
    return { frameClass: width === undefined ? 'min-h-[48px]' : 'min-h-[48px] min-w-[48px]' };
  }
  if (Platform.OS !== 'web') {
    return { frameClass: width === undefined ? 'min-h-[44px]' : 'min-h-[44px] min-w-[44px]' };
  }
  const v = slopTo44(height);
  if (width === undefined) return { hitSlop: { top: v, bottom: v } };
  const h = slopTo44(width);
  return { hitSlop: { top: v, bottom: v, left: h, right: h } };
}

/**
 * `pointerEvents` for what is only drawn inside a control or a chart read as one image: a
 * slider's bars and thumb, a tile's fan of covers, a progress ring. Nothing there takes a
 * touch of its own, so `none`, but not on Android (fe#724, fe#739): exploring by touch,
 * TalkBack focuses what reports the hover, and a `none` view under the finger reports nothing
 * while the control around it leaves the report to its child, so touching the drawing focused
 * nothing. The control gets the press either way: the drawing is inside it.
 *
 * Keep a plain `none` on a layer that is NOT inside the control under it (an edge fade, a
 * tooltip, a tick laid over a track): there it would take the control's touches on Android,
 * and the hover already falls through to the control.
 */
export function drawingPointerEvents(): 'none' | 'auto' {
  return Platform.OS === 'android' ? 'auto' : 'none';
}

/**
 * Props for plain words that stand among controls in a scrolled page (the full player's times
 * row, its status line). On Android they become a stop of their own: else TalkBack, exploring by
 * touch, focuses the whole block of controls around them and reads out every loose word in it
 * (fe#739). On a view, its words are one stop. Nothing elsewhere: VoiceOver reads each text.
 */
export function ownStop(): { accessible?: boolean } {
  return Platform.OS === 'android' ? { accessible: true } : {};
}

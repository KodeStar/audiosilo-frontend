import { colors, type ThemeColors } from './tokens';

type Token = keyof ThemeColors;

/** WCAG 2 relative luminance of a #rrggbb colour. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** An `rgb(r g b / a)` token laid over an opaque #rrggbb surface, as #rrggbb. */
function over(rgba: string, surface: string): string {
  const m = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)\s*[/,]\s*([\d.]+)\s*\)$/.exec(rgba);
  if (!m) throw new Error(`not an rgb() colour with alpha: ${rgba}`);
  const a = Number(m[4]);
  const hex = [1, 2, 3].map((i) => {
    const under = parseInt(surface.slice(2 * i - 1, 2 * i + 1), 16);
    return Math.round(Number(m[i]) * a + under * (1 - a))
      .toString(16)
      .padStart(2, '0');
  });
  return `#${hex.join('')}`;
}

/** WCAG 2 contrast ratio of two #rrggbb colours. */
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Text on its surfaces: WCAG AA 1.4.3, 4.5:1. Each [text, surfaces it sits on]. The
 * surfaces are the page (`background`), `card`, `popover` and the fills the text is
 * drawn on (`muted`, `secondary`, `accent`, the status softs, the solid fills).
 */
const TEXT: [Token, Token[]][] = [
  ['foreground', ['background', 'card', 'popover', 'muted', 'secondary', 'accent']],
  ['cardForeground', ['card']],
  ['popoverForeground', ['popover']],
  ['mutedForeground', ['background', 'card', 'popover', 'muted', 'secondary', 'accent']],
  ['subtleForeground', ['background', 'card', 'popover', 'muted']],
  ['primaryForeground', ['primary']],
  ['primaryMutedForeground', ['primary']],
  ['secondaryForeground', ['secondary']],
  ['accentForeground', ['accent']],
  ['brandInk', ['background', 'card', 'brandSoft']],
  ['brandForeground', ['brand']],
  ['destructive', ['background', 'card', 'destructiveSoft']],
  ['destructiveForeground', ['destructive']],
  // The finished flag's check on a solid success fill (cover tiles, spines).
  ['successForeground', ['success']],
  ['success', ['background', 'card', 'successSoft']],
  ['warning', ['background', 'card', 'warningSoft']],
  ['info', ['background', 'card', 'infoSoft']],
  ['community', ['background', 'card', 'communitySoft']],
];

/**
 * Non-text: WCAG AA 1.4.11, 3:1 against what is next to them. The field outline, the
 * strong border (outline buttons, chips, the switch off, a check box), the focus ring,
 * and the brand fill (progress, playhead) on the page AND on the slider and progress
 * track: the fill against the track carries the value, so the track stays light (it may
 * sit under 3:1 on the page; high contrast moves the track itself further off the page).
 * The plain `border` is a decorative divider in every set (high contrast moves it only a
 * small step, capped below).
 */
const NON_TEXT: [Token, Token[]][] = [
  ['input', ['background', 'card']],
  ['borderStrong', ['background', 'card']],
  ['ring', ['background', 'card']],
  ['brand', ['background', 'card', 'track']],
  // The slider's ink fill (`tone="ink"`, `primary`), and the storage bar's high-contrast ink
  // edge: the chart colours are not held to 3:1 on the track (several fall under it, more so
  // on the high-contrast track), so that edge marks where the used part ends.
  ['primary', ['track']],
];

/** Pairs one scheme's components draw that the other's don't: dark lifts a segmented
 * control's selected segment to `secondary` (`toggle-group.tsx`), with its count in subtle
 * text; light keeps it on `card`. */
const TEXT_DARK: [Token, Token[]][] = [['subtleForeground', ['secondary']]];

const DARK_TEXT = [...TEXT, ...TEXT_DARK];

/** Each set with the text pairs its scheme draws. */
const SETS: [string, ThemeColors, [Token, Token[]][]][] = [
  ['light', colors.light, TEXT],
  ['dark', colors.dark, DARK_TEXT],
  ['high-contrast light', colors.highContrast.light, TEXT],
  ['high-contrast dark', colors.highContrast.dark, DARK_TEXT],
];

const pairs = (list: [Token, Token[]][]) =>
  list.flatMap(([fg, surfaces]) => surfaces.map((bg) => [fg, bg] as const));

describe.each(SETS)('the %s colours', (_name, t, text) => {
  it.each(pairs(text))('text %s on %s meets 4.5:1', (fg, bg) => {
    expect(contrast(t[fg], t[bg])).toBeGreaterThanOrEqual(4.5);
  });

  it.each(pairs(NON_TEXT))('%s on %s meets 3:1', (fg, bg) => {
    expect(contrast(t[fg], t[bg])).toBeGreaterThanOrEqual(3);
  });
});

describe.each(['light', 'dark'] as const)('high contrast over the normal %s colours', (scheme) => {
  const normal = colors[scheme];
  const high = colors.highContrast[scheme];

  it('keeps the brand and the ink fill as they are', () => {
    for (const k of ['primary', 'brand'] as const) {
      expect(high[k]).toBe(normal[k]);
    }
  });

  it.each(pairs(TEXT))('never weakens text %s on %s', (fg, bg) => {
    expect(contrast(high[fg], high[bg])).toBeGreaterThanOrEqual(contrast(normal[fg], normal[bg]));
  });

  it('makes muted and subtle text AAA (7:1) on the page and on cards', () => {
    for (const fg of ['mutedForeground', 'subtleForeground'] as const) {
      for (const bg of ['background', 'card'] as const) {
        expect(contrast(high[fg], high[bg])).toBeGreaterThanOrEqual(7);
      }
    }
  });

  it('makes secondary text on an ink fill AAA (7:1)', () => {
    expect(contrast(high.primaryMutedForeground, high.primary)).toBeGreaterThanOrEqual(7);
  });

  // The separation goes into the fills: cards, popovers and the secondary / muted / accent
  // fills sit measurably further from the page (and the fills from the card they sit on).
  it.each(['card', 'popover', 'secondary', 'muted', 'accent'] as const)(
    'moves %s further from the page',
    (surface) => {
      expect(contrast(high[surface], high.background)).toBeGreaterThanOrEqual(
        contrast(normal[surface], normal.background) + 0.05,
      );
    },
  );

  it.each(['secondary', 'muted', 'accent'] as const)('moves %s further from a card', (fill) => {
    expect(contrast(high[fill], high.card)).toBeGreaterThanOrEqual(
      contrast(normal[fill], normal.card) + 0.05,
    );
  });

  it('moves the track further from the page and from a card (no outline needed)', () => {
    for (const bg of ['background', 'card'] as const) {
      expect(contrast(high.track, high[bg])).toBeGreaterThanOrEqual(
        contrast(normal.track, normal[bg]) + 0.05,
      );
    }
  });

  it('keeps the shelf plank at least as far from the page as it is normally', () => {
    expect(contrast(high.shelfEdge, high.background)).toBeGreaterThanOrEqual(
      contrast(normal.shelfEdge, normal.background),
    );
  });

  // Borders stay quiet: a small step from normal at most, never a bright outline around
  // every card, row and control (the 2.7.0 sets drew them near the text colour).
  it('keeps the plain border and the glass border under 2:1 on the page and on a card', () => {
    for (const bg of ['background', 'card'] as const) {
      expect(contrast(high.border, high[bg])).toBeLessThan(2);
      expect(contrast(over(high.glassBorder, high[bg]), high[bg])).toBeLessThan(2);
    }
  });

  it('never weakens the plain border or the glass border', () => {
    expect(contrast(high.border, high.card)).toBeGreaterThanOrEqual(
      contrast(normal.border, normal.card),
    );
    expect(contrast(over(high.glassBorder, high.card), high.card)).toBeGreaterThanOrEqual(
      contrast(over(normal.glassBorder, normal.card), normal.card),
    );
  });

  it('gives the field outline and the strong border a modest step, below text strength', () => {
    for (const k of ['input', 'borderStrong'] as const) {
      for (const bg of ['background', 'card'] as const) {
        expect(contrast(high[k], high[bg])).toBeGreaterThanOrEqual(
          contrast(normal[k], normal[bg]) - 0.05,
        );
        expect(contrast(high[k], high[bg])).toBeLessThan(4.5);
      }
    }
  });
});

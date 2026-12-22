import {
  createContext,
  Fragment,
  useContext,
  useMemo,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import { Platform, Pressable, StyleSheet, type StyleProp, type ViewStyle } from 'react-native';
import Animated from 'react-native-reanimated';
import {
  type EdgeInsets,
  type Rect,
  useSafeAreaFrame,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import { FullWindowOverlay as RNFullWindowOverlay } from 'react-native-screens';

import { ModalLayerMark } from './modal-layer';

/**
 * Shared plumbing for the portal-based overlays (Dialog, AlertDialog, Select, Popover,
 * DropdownMenu, Tooltip), from react-native-reusables.
 *
 * The overlays portal into the root `<PortalHost />` (src/app/_layout.tsx) on native and
 * into `document.body` on web (Radix), so unlike the old in-place `OverlayHost` they can
 * be opened from inside a card or a ScrollView.
 */

/**
 * iOS: lifts portaled content into its own window above every native screen. Without
 * it a Select opened inside the player's `fullScreenModal` rendered BEHIND the modal
 * (player redesign Phase 0a spike). A plain Fragment elsewhere.
 */
export const FullWindowOverlay = Platform.OS === 'ios' ? RNFullWindowOverlay : Fragment;

/**
 * `FullWindowOverlay` for a MODAL overlay (Dialog, AlertDialog, Select, the menu): it
 * mounts only while its overlay is open, and counts as a modal layer for that time, so
 * VoiceOver and TalkBack lose the page behind (fe#305, `modal-layer.ts`). Tooltip, Toast
 * and Popover are not modal and use `FullWindowOverlay`.
 */
export function ModalOverlay({ children }: { children: ReactNode }) {
  return (
    <>
      <ModalLayerMark />
      <FullWindowOverlay>{children}</FullWindowOverlay>
    </>
  );
}

const AnimatedPressable = Animated.createAnimatedComponent(Pressable);

type AnimatedViewProps = Omit<React.ComponentProps<typeof Animated.View>, 'key'> & {
  as?: 'View';
};
type AnimatedPressableProps = Omit<React.ComponentProps<typeof AnimatedPressable>, 'key'> & {
  as: 'Pressable';
};

/**
 * Reanimated enter/exit layout animations on native; the bare children on web (the web
 * overlays animate with CSS classes instead). Callers pass `.reduceMotion(System)` on
 * every animation so the OS reduce-motion setting turns them into instant changes.
 */
export function NativeOnlyAnimatedView(props: AnimatedViewProps | AnimatedPressableProps) {
  if (Platform.OS === 'web') return <>{props.children as ReactNode}</>;
  if (props.as === 'Pressable') {
    const { as: _as, ...rest } = props;
    return <AnimatedPressable {...rest} />;
  }
  const { as: _as, ...rest } = props;
  return <Animated.View {...rest} />;
}

const RootInsetsContext = createContext<{ insets: EdgeInsets; frame: Rect } | null>(null);

/**
 * Captures the ROOT safe-area insets for the overlays. Mount it once, directly inside the
 * root `SafeAreaProvider` (src/app/_layout.tsx). Overlays cover the whole window, so their
 * frame must use the window's insets wherever they are called from: a tab screen's own
 * safe-area context counts the native tab bar in `insets.bottom`, which made a phone
 * sheet opened from a tab ~100pt too tall on iOS and pushed menus up off the bar. It also
 * holds the root frame (the window), for the shell's chrome measurements.
 */
export function RootInsetsProvider({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const frame = useSafeAreaFrame();
  const value = useMemo(() => ({ insets, frame }), [insets, frame]);
  return <RootInsetsContext.Provider value={value}>{children}</RootInsetsContext.Provider>;
}

/** The root safe-area insets (`RootInsetsProvider`); the nearest context's outside it (an
 * isolated test render). */
export function useRootInsets(): EdgeInsets {
  const local = useSafeAreaInsets();
  return useContext(RootInsetsContext)?.insets ?? local;
}

/** The root frame, i.e. the window (`RootInsetsProvider`); the nearest context's outside it. */
export function useRootFrame(): Rect {
  const local = useSafeAreaFrame();
  return useContext(RootInsetsContext)?.frame ?? local;
}

/**
 * The safe-area insets for a positioned overlay (Popover, Select, DropdownMenu,
 * Tooltip): rn-primitives keeps native content inside these when it flips or clamps
 * against the screen edge, so a menu never slides under the notch or the home bar.
 * The root's insets, so any call site gets the same answer. Web ignores them.
 */
export function useOverlayInsets() {
  const insets = useRootInsets();
  return {
    top: insets.top + 8,
    bottom: insets.bottom + 8,
    left: insets.left + 8,
    right: insets.right + 8,
  };
}

/**
 * Wraps an rn-primitives Content part so its `style` always arrives as ONE flat object.
 * On web, rn-primitives hands Content's props to a Radix DOM node through a Slot that
 * merges `style` by object spread: an array turned into `{0: ..., 1: ...}` and crashed
 * react-native-web's style setter. Every overlay's Content part goes through this, so a
 * caller (or a frame) can pass an ordinary style array.
 */
export function withFlatStyle<P extends { style?: StyleProp<ViewStyle> }>(
  Content: ComponentType<P>,
): ComponentType<P> {
  function FlatStyleContent(props: P) {
    return (
      <Content
        {...props}
        style={props.style == null ? undefined : StyleSheet.flatten(props.style)}
      />
    );
  }
  FlatStyleContent.displayName = `FlatStyle(${Content.displayName ?? Content.name ?? 'Content'})`;
  return FlatStyleContent;
}

/** What can take the keyboard's focus inside a dialog on the web (react-native-web draws
 * a Pressable as a div with `tabindex="0"`). */
const TABBABLE =
  'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** The mark of an alert's least destructive control (`ALERT_CANCEL`). */
const ALERT_CANCEL_SELECTOR = '[data-alert-cancel]';

/**
 * Spread on an alert's least destructive control (its Cancel) where another control comes
 * first, so the web's focus goes to it as the alert opens (`dialogFocus`), not to a
 * destructive action listed above it. react-native-web draws `dataSet` as `data-*`.
 */
export const ALERT_CANCEL: object =
  Platform.OS === 'web' ? { dataSet: { alertCancel: 'true' } } : {};

/** Radix's focus events for a dialog's content (`onOpenAutoFocus`, `onCloseAutoFocus`). */
export type DialogAutoFocus = {
  onOpenAutoFocus?: (event: Event) => void;
  onCloseAutoFocus?: (event: Event) => void;
};

/**
 * The web keyboard focus of a dialog its caller opens by `open`, with no Radix Trigger
 * (every Dialog and AlertDialog here, fe#305). Radix gives focus back on close only to
 * its Trigger, so it was lost; and AlertDialog moves focus in only to its own Cancel
 * part, which callers do not use (plain Buttons), so focus stayed on the button behind
 * the dialog and Tab left it (Radix's FocusScope traps Tab only once focus is inside).
 * These remember what had focus as the dialog opened (`noteOpener` at the opening render,
 * else at Radix's open event) and give it back on close; with `firstControl` they move
 * focus to the alert's marked Cancel (`ALERT_CANCEL`), else its first control (a
 * ConfirmDialog's Cancel, first in its footer); without it Radix's own first-tabbable
 * focus stands.
 */
export function dialogFocus(
  firstControl: boolean,
): Required<DialogAutoFocus> & { noteOpener: () => void } {
  let opener: HTMLElement | null = null;
  const noteOpener = () => {
    const active = document.activeElement;
    opener = active instanceof HTMLElement && active !== document.body ? active : null;
  };
  return {
    noteOpener,
    onOpenAutoFocus: (event) => {
      if (!opener) noteOpener();
      const content = event.target;
      if (!firstControl || !(content instanceof HTMLElement)) return;
      event.preventDefault();
      const first =
        content.querySelector<HTMLElement>(ALERT_CANCEL_SELECTOR) ??
        Array.from(content.querySelectorAll<HTMLElement>(TABBABLE)).find(
          (el) => el.getAttribute('aria-disabled') !== 'true',
        );
      (first ?? content).focus({ preventScroll: true });
    },
    onCloseAutoFocus: (event) => {
      event.preventDefault();
      const back = opener;
      opener = null;
      if (back?.isConnected) back.focus({ preventScroll: true });
    },
  };
}

/** `dialogFocus` for a dialog content part, after the caller's own handlers (a caller
 * that prevents the default keeps the focus where it put it). `open` is the dialog root's:
 * what had the focus is noted at the render that opens it, since a field's autoFocus takes
 * the focus in as the content mounts and Radix then sends no open event. Nothing off the
 * web. */
export function useDialogFocus(
  props: DialogAutoFocus,
  firstControl: boolean,
  open: boolean,
): DialogAutoFocus {
  const [focus] = useState(() => dialogFocus(firstControl));
  const [opened, setOpened] = useState(false);
  if (open !== opened) {
    setOpened(open);
    if (open && Platform.OS === 'web') focus.noteOpener();
  }
  if (Platform.OS !== 'web') return {};
  return {
    onOpenAutoFocus: (event) => {
      props.onOpenAutoFocus?.(event);
      if (!event.defaultPrevented) focus.onOpenAutoFocus(event);
    },
    onCloseAutoFocus: (event) => {
      props.onCloseAutoFocus?.(event);
      if (!event.defaultPrevented) focus.onCloseAutoFocus(event);
    },
  };
}

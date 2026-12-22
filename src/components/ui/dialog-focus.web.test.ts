/**
 * @jest-environment ./src/testing/jsdom-environment.js
 */

import { renderHook } from '@testing-library/react-native';
import { Platform } from 'react-native';

import { dialogFocus, useDialogFocus } from './overlay';

// Radix's FocusScope dispatches its mount and unmount focus events on the dialog's
// content, with the handlers as listeners; this does the same.
function fire(content: HTMLElement, handler: (event: Event) => void): Event {
  const event = new CustomEvent('focusScope.autoFocus', { cancelable: true });
  content.addEventListener(event.type, handler, { once: true });
  content.dispatchEvent(event);
  return event;
}

function page() {
  document.body.innerHTML = `
    <div role="button" tabindex="0" id="opener">Remove</div>
    <div id="content" tabindex="-1">
      <h2>Remove Hearthside?</h2>
      <div role="button" tabindex="0" id="cancel">Cancel</div>
      <div role="button" tabindex="0" id="confirm">Remove</div>
    </div>`;
  const get = (id: string) => document.getElementById(id) as HTMLElement;
  return { opener: get('opener'), content: get('content'), cancel: get('cancel') };
}

describe('dialogFocus (fe#305: the shared ConfirmDialog on the web)', () => {
  it("moves focus to an alert's first control and gives it back on close", () => {
    const { opener, content, cancel } = page();
    opener.focus();
    const focus = dialogFocus(true);
    const open = fire(content, focus.onOpenAutoFocus);
    expect(open.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(cancel);

    const close = fire(content, focus.onCloseAutoFocus);
    expect(close.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(opener);
  });

  it("leaves a dialog's focus-in to Radix and still gives focus back on close", () => {
    const { opener, content } = page();
    opener.focus();
    const focus = dialogFocus(false);
    const open = fire(content, focus.onOpenAutoFocus);
    expect(open.defaultPrevented).toBe(false);
    content.focus();
    fire(content, focus.onCloseAutoFocus);
    expect(document.activeElement).toBe(opener);
  });

  it("goes to an alert's marked Cancel where a destructive control comes first", () => {
    document.body.innerHTML = `
      <div role="button" tabindex="0" id="opener">Sign out</div>
      <div id="content" tabindex="-1">
        <div role="button" tabindex="0" id="destroy">Sign out</div>
        <div role="button" tabindex="0" id="cancel" data-alert-cancel="true">Cancel</div>
      </div>`;
    (document.getElementById('opener') as HTMLElement).focus();
    const focus = dialogFocus(true);
    fire(document.getElementById('content') as HTMLElement, focus.onOpenAutoFocus);
    expect(document.activeElement?.id).toBe('cancel');
  });

  it('skips a disabled control, and gives focus to nothing that has left the page', () => {
    const { opener, content, cancel } = page();
    cancel.setAttribute('aria-disabled', 'true');
    opener.focus();
    const focus = dialogFocus(true);
    fire(content, focus.onOpenAutoFocus);
    expect(document.activeElement?.id).toBe('confirm');
    opener.remove();
    fire(content, focus.onCloseAutoFocus);
    expect(document.activeElement?.id).toBe('confirm');
  });
});

describe('useDialogFocus', () => {
  const prevOS = Platform.OS;
  afterEach(() => {
    Platform.OS = prevOS;
  });

  it('runs after the caller, whose prevented default keeps its own focus', async () => {
    Platform.OS = 'web';
    const { opener, content, cancel } = page();
    opener.focus();
    const own = jest.fn((event: Event) => event.preventDefault());
    const { result } = await renderHook(() => useDialogFocus({ onOpenAutoFocus: own }, true, true));
    fire(content, result.current.onOpenAutoFocus!);
    expect(own).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
    const { result: plain } = await renderHook(() => useDialogFocus({}, true, true));
    fire(content, plain.current.onOpenAutoFocus!);
    expect(document.activeElement).toBe(cancel);
  });

  // A field's autoFocus takes the focus in as the content mounts, so Radix sends no open
  // event: what had the focus is noted at the render that opens the dialog.
  it('gives focus back after a dialog whose field took the focus as it mounted', async () => {
    Platform.OS = 'web';
    const { opener, content, cancel } = page();
    opener.focus();
    const { result, rerender } = await renderHook(
      ({ open }: { open: boolean }) => useDialogFocus({}, false, open),
      { initialProps: { open: false } },
    );
    await rerender({ open: true });
    cancel.focus();
    fire(content, result.current.onCloseAutoFocus!);
    expect(document.activeElement).toBe(opener);
  });

  it('does nothing off the web', async () => {
    Platform.OS = 'ios';
    const { result } = await renderHook(() => useDialogFocus({}, true, true));
    expect(result.current).toEqual({});
  });
});

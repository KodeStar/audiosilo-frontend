import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { AccessibilityInfo, Platform } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import * as screenReader from '@/lib/screen-reader';
import { setFontScale } from '@/testing/font-scale';

import { dismissToast, pauseToast, resumeToast, toast, toastDuration, ToastHost } from './toast';

const METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 0, left: 0, right: 0, bottom: 0 },
};

function mountHost() {
  return render(
    <SafeAreaProvider initialMetrics={METRICS}>
      <ToastHost />
    </SafeAreaProvider>,
  );
}

describe('toast / ToastHost', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('shows a toast with its description in a polite live region, then dismisses itself', async () => {
    await mountHost();
    let id = 0;
    await act(async () => {
      id = toast({ title: 'Bookmark added', description: 'At 41:12 in chapter 23' });
    });
    expect(screen.getByText('Bookmark added')).toBeTruthy();
    expect(screen.getByText('At 41:12 in chapter 23').props.className).toContain(
      'text-primary-muted-foreground',
    );
    expect(screen.getByLabelText('Notifications')).toHaveProp('accessibilityLiveRegion', 'polite');

    await act(async () => {
      jest.advanceTimersByTime(5000);
    });
    expect(screen.queryByText('Bookmark added')).toBeNull();
    await act(async () => {
      dismissToast(id); // already gone: a no-op
    });
  });

  it('keeps a pending operation visible until it is dismissed', async () => {
    await mountHost();
    let id = 0;
    await act(async () => {
      id = toast({ title: 'Marking as not finished...', duration: null });
      jest.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('Marking as not finished...')).toBeTruthy();
    await act(async () => dismissToast(id));
    expect(screen.queryByText('Marking as not finished...')).toBeNull();
  });

  it('runs its one action and dismisses', async () => {
    await mountHost();
    const onPress = jest.fn();
    await act(async () => {
      toast({ title: 'Back where you were', action: { label: 'Undo', onPress } });
    });
    await fireEvent.press(screen.getByRole('button', { name: 'Undo' }));
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Back where you were')).toBeNull();
  });

  it('puts the action below the words under large text, a toast already showing too', async () => {
    await mountHost();
    let id = 0;
    await act(async () => {
      id = toast({ title: 'Bookmark added', action: { label: 'Add note', onPress: jest.fn() } });
    });
    const action = screen.getByRole('button', { name: 'Add note' });
    const words = screen.getByText('Bookmark added').parent!;
    // The one box around both: a row beside, a column below. The close button stays outside it.
    const box = words.parent!;
    expect(action.parent).toBe(box);
    expect(within(box).queryByRole('button', { name: 'Dismiss' })).toBeNull();
    expect(box.props.className).toContain('flex-row');
    expect(words.props.className).toContain('flex-1');
    try {
      await setFontScale(1.3);
      expect(box.props.className).not.toContain('flex-row');
      expect(words.props.className).not.toContain('flex-1');
      // Its own width, a long label wrapping inside the box.
      expect(action.props.className).toContain('self-start');
      // The same button, not a new one: focus and a screen reader's place stay on it.
      expect(screen.getByRole('button', { name: 'Add note' })).toBe(action);
    } finally {
      await setFontScale(1);
      await act(async () => dismissToast(id));
    }
  });

  it('tells onClose when closed by hand (an answer), not when its action runs or it times out', async () => {
    await mountHost();
    const onClose = jest.fn();
    const onPress = jest.fn();
    await act(async () => {
      toast({ title: 'Offer', action: { label: 'Jump', onPress }, onClose, closeLabel: 'Stay' });
    });
    await fireEvent.press(screen.getByRole('button', { name: 'Stay' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onPress).not.toHaveBeenCalled();

    await act(async () => {
      toast({ title: 'Offer 2', action: { label: 'Jump', onPress }, onClose });
    });
    await fireEvent.press(screen.getByRole('button', { name: 'Jump' }));
    await act(async () => {
      toast({ title: 'Offer 3', onClose });
      jest.advanceTimersByTime(8000);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('tells onTimeout only when it dismisses itself, never when answered', async () => {
    await mountHost();
    const onTimeout = jest.fn();
    const onPress = jest.fn();
    await act(async () => {
      toast({ title: 'Offer', action: { label: 'Jump', onPress }, onClose: jest.fn(), onTimeout });
    });
    await fireEvent.press(screen.getByRole('button', { name: 'Jump' }));
    await act(async () => {
      jest.advanceTimersByTime(10_000);
    });
    expect(onTimeout).not.toHaveBeenCalled();
    await act(async () => {
      toast({ title: 'Offer 2', duration: 12_000, onTimeout });
      jest.advanceTimersByTime(12_000);
    });
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Offer 2')).toBeNull();
  });

  it('can be dismissed by hand (a translated label)', async () => {
    await mountHost();
    await act(async () => {
      toast({ title: 'Download finished' });
    });
    await fireEvent.press(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Download finished')).toBeNull();
  });

  it('keeps a stack of three, newest last', async () => {
    await mountHost();
    await act(async () => {
      ['one', 'two', 'three', 'four'].forEach((title) => toast({ title }));
    });
    expect(screen.queryByText('one')).toBeNull();
    expect(screen.getByText('four')).toBeTruthy();
    await act(async () => {
      jest.runOnlyPendingTimers();
    });
  });

  it('announces itself on iOS, which has no live regions', async () => {
    const prevOS = Platform.OS;
    Platform.OS = 'ios';
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    try {
      await mountHost();
      await act(async () => {
        toast({ title: 'Sleep timer set', description: 'Ends at 22:49' });
      });
      expect(announce).toHaveBeenCalledWith('Sleep timer set. Ends at 22:49');
    } finally {
      Platform.OS = prevOS;
      await act(async () => {
        jest.runOnlyPendingTimers();
      });
    }
  });
});

describe('toast timing for a screen reader (fe#267)', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('keeps a toast with an action until answered, and a plain one three times as long', () => {
    expect(toastDuration({}, false)).toBe(5000);
    expect(toastDuration({ action: { label: 'Undo', onPress: jest.fn() } }, false)).toBe(8000);
    expect(toastDuration({ duration: 2000 }, false)).toBe(2000);
    expect(toastDuration({ action: { label: 'Undo', onPress: jest.fn() } }, true)).toBeNull();
    expect(toastDuration({}, true)).toBe(15000);
  });

  it('leaves an Undo on screen while VoiceOver or TalkBack is on', async () => {
    jest.spyOn(screenReader, 'screenReaderOn').mockReturnValue(true);
    await mountHost();
    let id = 0;
    await act(async () => {
      id = toast({ title: 'Removed', action: { label: 'Undo', onPress: jest.fn() } });
    });
    await act(async () => {
      jest.advanceTimersByTime(60_000);
    });
    expect(screen.getByText('Removed')).toBeTruthy();
    await act(async () => {
      dismissToast(id);
    });
    expect(screen.queryByText('Removed')).toBeNull();
  });

  it('holds a paused toast and lets it run on for the time it had left', async () => {
    await mountHost();
    let id = 0;
    await act(async () => {
      id = toast({ title: 'Saved' });
    });
    await act(async () => {
      jest.advanceTimersByTime(3000);
      pauseToast(id);
      jest.advanceTimersByTime(20_000);
    });
    expect(screen.getByText('Saved')).toBeTruthy();
    await act(async () => {
      resumeToast(id);
      jest.advanceTimersByTime(1900);
    });
    expect(screen.getByText('Saved')).toBeTruthy();
    await act(async () => {
      jest.advanceTimersByTime(200);
    });
    expect(screen.queryByText('Saved')).toBeNull();
  });

  it('stays held while either the pointer or focus still holds it', async () => {
    await mountHost();
    let id = 0;
    await act(async () => {
      id = toast({ title: 'Removed', action: { label: 'Undo', onPress: jest.fn() } });
    });
    // Focus is on Undo and the pointer passes over and away: the toast must not time out
    // under the keyboard.
    await act(async () => {
      pauseToast(id, 'focus');
      pauseToast(id, 'pointer');
      resumeToast(id, 'pointer');
      jest.advanceTimersByTime(20_000);
    });
    expect(screen.getByText('Removed')).toBeTruthy();
    await act(async () => {
      resumeToast(id, 'focus');
      jest.advanceTimersByTime(8000);
    });
    expect(screen.queryByText('Removed')).toBeNull();
  });
});

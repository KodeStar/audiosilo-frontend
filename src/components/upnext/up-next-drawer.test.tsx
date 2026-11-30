import { act, render } from '@testing-library/react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { createGestureController } from 'react-native-gesture-handler/jest-utils';

import { UpNextDrawer } from './up-next-drawer';
import { useUpNext } from './up-next-store';

jest.mock('./use-up-next', () => ({
  useUpNextServer: () => ({ cid: 'c', supported: true }),
  useUpNextData: () => ({ entries: [], queuedSeconds: 0 }),
}));
jest.mock('./up-next-panel', () => ({ UpNextPanel: () => null, useQueuedLine: () => '' }));

it('remembers the clamped width on release and resizes from there on the next drag', async () => {
  await render(
    <GestureHandlerRootView>
      <UpNextDrawer />
    </GestureHandlerRootView>,
  );
  const drag = createGestureController('upnext-resize');
  const width = () => useUpNext.getState().drawerWidth;
  const resize = async (translationX: number) => {
    const before = width();
    await act(async () => {
      drag.begin();
      drag.activate();
      drag.update({ translationX });
    });
    expect(width()).toBe(before);
    await act(async () => drag.end());
  };
  await resize(-200);
  expect(width()).toBe(480);
  await resize(30);
  expect(width()).toBe(450);
  await resize(200);
  expect(width()).toBe(300);
});

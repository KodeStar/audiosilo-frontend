import { act, renderHook } from '@testing-library/react-native';

import type { HostChannel, HostMessage } from './protocol';
import type { ReaderHostProps } from './reader-host-types';
import { useReaderReadalong } from './use-reader-readalong';

// The one rule both hosts share for holding a map back (fe#235), with the channel faked: the
// hosts' own suites check that each tells the hook what it opened.

const MAP = {
  sections: [{ href: 'ch1.xhtml', spans: [{ cfi: 'epubcfi(/6/4!/4/2)', start: 1, end: 2 }] }],
};
type Props = Partial<Pick<ReaderHostProps, 'readalongMap' | 'readalongEbookSha256' | 'onEbook'>>;

async function mount(props: Props) {
  const sent: HostMessage[] = [];
  const channel = {
    current: {
      send: (message: HostMessage) => sent.push(message),
      isReady: () => true,
      ready: () => {},
    } as unknown as HostChannel,
  };
  const view = await renderHook((p: Props) => useReaderReadalong(channel, p, false), {
    initialProps: {
      onEbook: jest.fn(),
      readalongMap: MAP,
      readalongEbookSha256: 'sha-a',
      ...props,
    },
  });
  const types = () => sent.map((m) => m.type);
  /** The host names the file it opened. */
  const identified = (sha256: string) =>
    view.result.current.identify(
      async () => ({ source: 'server', size: 1, sha256 }),
      () => async () => ({ source: 'server', size: 1, sha256 }),
    );
  return { sent, types, identified, link: () => view.result.current, rerender: view.rerender };
}

describe('useReaderReadalong: the map waits for its EPUB', () => {
  it('says nothing of a map held back, never a null one, then sends it once', async () => {
    const along = await mount({});
    await act(async () => along.link().documentReady());
    await act(async () => along.link().syncPosition());
    expect(along.sent).toEqual([]);
    await act(async () => void (await along.identified('sha-a')));
    expect(along.sent).toEqual([{ type: 'readalong', map: MAP }]);
  });

  it('never sends a map of another EPUB, however often the document is ready', async () => {
    const along = await mount({});
    await act(async () => void (await along.identified('sha-b')));
    await act(async () => along.link().documentReady());
    expect(along.sent).toEqual([]);
  });

  it('holds the map back from a reloaded document before the state has rendered', async () => {
    const along = await mount({});
    await act(async () => void (await along.identified('sha-a')));
    along.sent.length = 0;
    // As the web host does on a reload: the file is being read again, and the same `ready`
    // goes on to the read-along at once.
    await act(async () => {
      along.link().opening();
      along.link().documentReady();
    });
    expect(along.sent).toEqual([]);
  });

  it('sends a reloaded document its map though neither it nor the file changed', async () => {
    const along = await mount({});
    await act(async () => void (await along.identified('sha-a')));
    along.sent.length = 0;
    await act(async () => {
      along.link().opening();
      await along.identified('sha-a');
    });
    expect(along.sent).toEqual([{ type: 'readalong', map: MAP }]);
  });

  it('keeps the follow choice while the map is held back', async () => {
    const along = await mount({});
    await act(async () => void (await along.identified('sha-a')));
    along.link().receive({ type: 'following', value: true });
    along.sent.length = 0;
    await act(async () => along.link().opening());
    await act(async () => void (await along.identified('sha-a')));
    expect(along.types()).toEqual(['readalong', 'follow']);
  });

  it('says none once the map is really gone', async () => {
    const along = await mount({});
    await act(async () => void (await along.identified('sha-a')));
    along.sent.length = 0;
    await act(async () => along.rerender({ onEbook: jest.fn(), readalongMap: null }));
    expect(along.sent).toEqual([{ type: 'readalong', map: null }]);
  });
});

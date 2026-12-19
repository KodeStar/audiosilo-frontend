import { act, renderHook } from '@testing-library/react-native';

import { useSession } from '@/stores/session';

import { feedIdentity, noteRequestFeeds, useRequestFeeds } from './request-feeds';

describe('feedIdentity', () => {
  it('reads two spellings of one feed as one, as the server does', () => {
    const feed = feedIdentity('http://nas.lan/feed.xml');
    for (const same of [
      ' http://nas.lan/feed.xml ',
      'HTTP://NAS.lan/feed.xml',
      'http://nas.lan:80/feed.xml',
      'http://nas.lan./feed.xml',
      'http://nas.lan/feed.xml#top',
    ]) {
      expect(feedIdentity(same)).toBe(feed);
    }
    expect(feedIdentity('http://nas.lan')).toBe(feedIdentity('http://nas.lan/'));
    expect(feedIdentity('http://nas.lan?x=1')).toBe(feedIdentity('http://nas.lan/?x=1'));
  });

  it('keeps different feeds apart: the path and query as they are, the scheme, port and user', () => {
    const feeds = [
      'http://nas.lan/feed.xml',
      'http://nas.lan/Feed.xml',
      'http://nas.lan/other.xml',
      'http://nas.lan/feed.xml?t=1',
      'http://nas.lan/feed.xml?t=2',
      'https://nas.lan/feed.xml',
      'http://nas.lan:8080/feed.xml',
      'http://me@nas.lan/feed.xml',
    ].map(feedIdentity);
    expect(new Set(feeds).size).toBe(feeds.length);
  });

  it('is null for anything but a web address', () => {
    expect(feedIdentity('not a url')).toBeNull();
    expect(feedIdentity('ftp://nas.lan/feed.xml')).toBeNull();
  });
});

describe('noteRequestFeeds', () => {
  it("keeps each connection's requests, and tells nothing it was not told", async () => {
    noteRequestFeeds('c1', [
      { id: 1, feedUrl: 'http://nas.lan/feed.xml' },
      { id: 2, feedUrl: 'not a url' },
    ]);
    noteRequestFeeds('c1', [{ id: 3, feedUrl: 'http://nas.lan:80/feed.xml' }]);
    const { result } = await renderHook(() => useRequestFeeds('c1'));
    expect([...result.current.keys()]).toEqual([1, 3]);
    expect(result.current.get(3)).toBe(result.current.get(1));
    const other = await renderHook(() => useRequestFeeds('c2'));
    expect(other.result.current.size).toBe(0);
  });

  it('forgets them with the connection, and only its own', async () => {
    noteRequestFeeds('gone', [{ id: 1, feedUrl: 'http://nas.lan/private.xml' }]);
    noteRequestFeeds('kept', [{ id: 1, feedUrl: 'http://nas.lan/feed.xml' }]);
    const { result } = await renderHook(() => ({
      gone: useRequestFeeds('gone'),
      kept: useRequestFeeds('kept'),
    }));
    expect(result.current.gone.size).toBe(1);
    await act(() => useSession.getState().removeConnection('gone'));
    expect(result.current.gone.size).toBe(0);
    expect(result.current.kept.size).toBe(1);
  });
});

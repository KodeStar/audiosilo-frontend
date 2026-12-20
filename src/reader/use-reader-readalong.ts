import { type RefObject, useEffect, useMemo, useRef, useState } from 'react';

import { useLatestRef } from '@/lib/use-latest';

import { readalongMessages } from './book-chunks';
import type { HostChannel, HostMessage, ReadalongPosition } from './protocol';
import type { OpenedEbook } from './ebook-identity';
import type { ReaderHostProps, ReaderReadalongProps } from './reader-host-types';
import type { ReadalongLink } from './reader-session';

/** How often the narration's place is sent while a map is in: the reader's clock moves the
 * highlight on between samples (`PositionClock`, reader/src/readalong.js). */
const POSITION_MS = 1000;

/** What both hosts' read-along side is: the session's link, the handle's commands, and the
 * EPUB the host opened. */
export type ReaderReadalong = ReadalongLink & {
  follow(): void;
  syncPosition(): void;
  /** The host starts on a reader document's EPUB: the map waits until it is known (`holds`),
   * and an identification put off for the last document is dropped. */
  opening(): void;
  /**
   * The file is there: `name` reads and hashes it (null: its session ended, or the file is
   * not the one opened any more), then the screen hears of it (`onEbook`) and its map goes.
   * Put off while the book has no map that could apply (`readalongPossible`): `defer` is
   * called at once, while the host still has the file, for what names it later, should a map
   * come after all. Resolves whether it was named now; rejects as `name` does.
   */
  identify(name: NameEbook, defer: () => NameEbook): Promise<boolean>;
};

type NameEbook = () => Promise<OpenedEbook | null>;

type LinkProps = ReaderReadalongProps & Pick<ReaderHostProps, 'onEbook'>;

/** Whether the map is held back: the host identifies the EPUB it opens (`onEbook`), and
 * `opened`, that EPUB's digest (null: not known yet), is not the one the map describes. */
const holds = (p: LinkProps, opened: string | null): boolean =>
  !!p.onEbook && (opened === null || opened !== p.readalongEbookSha256);

const mapPossible = (p: LinkProps): boolean => p.readalongPossible !== false || !!p.readalongMap;

/** A position worth sending: finite, not negative, a speed above 0. */
function checkPosition(p: ReadalongPosition | null | undefined): ReadalongPosition | null {
  if (!p || typeof p.playing !== 'boolean') return null;
  const { t, rate } = p;
  if (!Number.isFinite(t) || t < 0 || !Number.isFinite(rate) || rate <= 0) return null;
  return { t, rate, playing: p.playing };
}

/**
 * The read-along side both reader hosts share (Bridge Phase 3c): the map (`readalong`; in
 * the app, `chunked`, a large one in pieces, `readalongMessages`), the narration's place
 * every POSITION_MS while a map is in (`position`) and `follow`, sent to each reader document
 * once it is `ready` (`documentReady`) and again when the map changes; the reader's
 * `seek`, `following` and `readalong` handed to the props' callbacks. A document made again
 * follows if the last one last said it followed (else `followNarration`). Nothing is held
 * for a document that is not ready yet: it gets the latest of everything when it is.
 *
 * A map is held back until the host has identified the EPUB its document has as the one the
 * map describes (`identify`, `holds`). Held back is not gone: nothing is said of it
 * meanwhile. A null map would have the document answer `readalong: none` (a Text tab would
 * take that as a map naming nothing in this ebook) and stop following.
 */
export function useReaderReadalong(
  channel: RefObject<HostChannel | null>,
  props: LinkProps,
  chunked: boolean,
): ReaderReadalong {
  const latest = useLatestRef(props);
  // What the reader last said of following (null: nothing yet for this map).
  const following = useRef<boolean | null>(null);
  // The opened EPUB's digest: the ref for a document that says `ready` before the state has
  // rendered, the state (a new object each time) to send the map once it is known.
  const opened = useRef<string | null>(null);
  const [identity, setIdentity] = useState<{ sha256: string | null }>({ sha256: null });
  // Names the opened EPUB, put off until a map could apply to it.
  const deferred = useRef<NameEbook | null>(null);

  const link = useMemo(() => {
    const readyChannel = () => (channel.current?.isReady() ? channel.current : null);
    /** The map this document may have now: null for none, undefined while it is held back. */
    const currentMap = () => {
      const map = latest.current.readalongMap ?? null;
      return map && holds(latest.current, opened.current) ? undefined : map;
    };
    const publish = async (name: NameEbook) => {
      const ebook = await name();
      if (!ebook) return;
      opened.current = ebook.sha256;
      setIdentity({ sha256: ebook.sha256 });
      latest.current.onEbook?.(ebook);
    };
    const syncPosition = () => {
      const ch = readyChannel();
      if (!ch || !currentMap()) return;
      const position = checkPosition(latest.current.readalongPosition?.());
      if (position) ch.send({ type: 'position', ...position });
    };
    const sendMap = () => {
      const ch = readyChannel();
      const map = currentMap();
      if (!ch || map === undefined) return;
      // Made for each send (a map, a document made again): a large map's pieces are not
      // held between them.
      const messages: HostMessage[] = chunked
        ? readalongMessages(map)
        : [{ type: 'readalong', map }];
      for (const message of messages) ch.send(message);
      if (!map) return;
      // The place first, so a follow turns to the sentence being read now.
      syncPosition();
      if (following.current ?? latest.current.followNarration === true) {
        ch.send({ type: 'follow' });
      }
    };
    return {
      sendMap,
      // A document that never had a map is sent none (a map going away is: the effect).
      documentReady: () => {
        if (currentMap()) sendMap();
      },
      syncPosition,
      opening() {
        deferred.current = null;
        opened.current = null;
        setIdentity({ sha256: null });
      },
      async identify(name, defer) {
        if (!latest.current.onEbook) return false;
        if (!mapPossible(latest.current)) {
          deferred.current = defer();
          return false;
        }
        await publish(name);
        return true;
      },
      publish,
      follow() {
        following.current = true;
        readyChannel()?.send({ type: 'follow' });
      },
      receive(message) {
        const p = latest.current;
        switch (message.type) {
          case 'seek':
            p.onSeek?.(message.t);
            return;
          case 'following':
            following.current = message.value;
            p.onFollowing?.(message.value);
            return;
          case 'readalong':
            p.onReadalongState?.({ state: message.state, unresolved: message.unresolved });
            return;
        }
      },
    } satisfies ReaderReadalong & { sendMap(): void; publish(name: NameEbook): Promise<void> };
  }, [channel, latest, chunked]);

  const map = props.readalongMap ?? null;
  const held = map !== null && holds(props, identity.sha256);
  // A document identified again (a reload) may have the same file and the same map.
  const identifiedFor = map && props.onEbook ? identity : null;
  useEffect(() => {
    if (!map) following.current = null;
    link.sendMap();
  }, [link, map, held, identifiedFor]);

  // A map could apply after all: the EPUB already open is named now, then its map goes. One
  // that can't be read any more stays unnamed, and the map held back.
  const possible = mapPossible(props);
  useEffect(() => {
    const name = deferred.current;
    if (!possible || !name) return;
    deferred.current = null;
    link.publish(name).catch(() => undefined);
  }, [link, possible]);

  const sending = map !== null && !held;
  useEffect(() => {
    if (!sending) return;
    const timer = setInterval(link.syncPosition, POSITION_MS);
    return () => clearInterval(timer);
  }, [link, sending]);

  return link;
}

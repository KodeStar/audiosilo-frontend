import { isReachable, onReconnect } from '@/api/reachability';
import { isDeviceOnline } from '@/lib/device-online';

/** What `failedImages` hands back. */
export type FailedImages = {
  has: (uri: string) => boolean;
  /** `uri`, from `connectionId`'s server, failed to load: remembered only while the device
   * and that server are online (a failure offline says nothing about the image). */
  note: (uri: string, connectionId: string) => void;
  /** Forget every failure (tests). */
  clear: () => void;
};

/**
 * The server image URIs of one kind that failed to load this session (fe#616), shared by
 * every reader of that kind (`BookCover`'s covers, `Portrait`'s portraits), so a tile, a
 * row, a chip or a remount of the same image doesn't each ask again. A new image changes
 * its version, and so its URI, which is asked again. Cleared past `limit` URIs, and
 * whenever a server answers again: a server is thought up until a check finds it down, so
 * the images that failed before that check (a launch away from a LAN-only server) were
 * not missing.
 */
export function failedImages(limit: number): FailedImages {
  const uris = new Set<string>();
  onReconnect(() => uris.clear());
  return {
    has: (uri) => uris.has(uri),
    note: (uri, connectionId) => {
      if (isDeviceOnline() === false || !isReachable(connectionId)) return;
      if (uris.size >= limit) uris.clear();
      uris.add(uri);
    },
    clear: () => uris.clear(),
  };
}

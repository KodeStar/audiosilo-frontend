import { useEffect, useState } from 'react';
import { View } from 'react-native';

import { useOptionalApi } from '@/api/provider';
import { CoverImage } from '@/components/ui/cover-image';
import { Icon } from '@/components/ui/icon';
import { useThemeColors } from '@/theme/use-theme-colors';

import { artworkRetryDelay, probeArtwork } from './artwork-retry';

/**
 * A directory result's artwork (Bridge Phase 2d-2), from this server's proxy with the
 * media token (`discoveryArtworkUrl`; never the directory's own image host). No artwork,
 * or one that keeps failing, is the microphone placeholder. A failed load (the server
 * fetches uncached images a few at a time, so some get 429 / 503) asks the URL once to hear
 * why (`probeArtwork`) and mounts the image again when `artworkRetryDelay` says: at once
 * with the bytes that answer brought (fe#466: no second request), never for artwork that is
 * gone, else on its fixed schedule or after the server's longer `Retry-After`. Rows mount
 * as the list windows them in, so artwork loads lazily.
 */
export function DiscoveryArtwork({
  connectionId,
  artworkUrl,
  size,
}: {
  connectionId: string;
  artworkUrl: string | null;
  size: number;
}) {
  const themed = useThemeColors();
  const api = useOptionalApi(connectionId);
  const uri = api?.discoveryArtworkUrl(artworkUrl) ?? null;
  // Failed tries of this URL, and whether the latest try failed (the placeholder shows
  // until the next try mounts). Another URL (a later search's row with the same key, a new
  // media token) starts over.
  const [failures, setFailures] = useState(0);
  const [failed, setFailed] = useState(false);
  // The image a probe brought (a `data:` URI), shown in place of asking the URL again.
  const [probed, setProbed] = useState<string | null>(null);
  const [triedUri, setTriedUri] = useState(uri);
  if (triedUri !== uri) {
    setTriedUri(uri);
    setFailures(0);
    setFailed(false);
    setProbed(null);
  }
  useEffect(() => {
    if (!failed || !uri || !api || artworkRetryDelay(failures) === null) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    void probeArtwork(() => api.probeDiscoveryArtwork(uri, abort.signal)).then((probe) => {
      if (abort.signal.aborted) return;
      const delay = artworkRetryDelay(failures, probe);
      if (delay === null) return;
      timer = setTimeout(() => {
        if (probe.kind === 'ready') setProbed(probe.src);
        setFailed(false);
      }, delay);
    });
    return () => {
      abort.abort();
      clearTimeout(timer);
    };
  }, [failed, failures, uri, api]);
  return (
    <View
      className="items-center justify-center overflow-hidden rounded-lg bg-muted"
      style={{ width: size, height: size }}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {uri && !failed ? (
        <CoverImage
          // A new key per try: the same URL mounted again is a new request.
          key={`${uri}#${failures}`}
          testID="discovery-artwork-image"
          // The URL has the media token; a server behind an auth proxy also takes the
          // connection's proxy headers (fe#167; the web's `<img>` sends none).
          source={probed ? { uri: probed } : { uri, headers: api?.proxyHeadersFor(uri) }}
          style={{ width: '100%', height: '100%' }}
          contentFit="cover"
          transition={150}
          onError={() => {
            setFailures((n) => n + 1);
            setFailed(true);
          }}
        />
      ) : (
        <Icon name="microphone" size={Math.round(size * 0.36)} color={themed.subtleForeground} />
      )}
    </View>
  );
}

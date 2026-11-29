import { useIsFocused, useNavigation } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';

import { useRouteParams } from '@/lib/route-params';

type LinkNavigation = {
  replaceParams(p: Record<string, never>): void;
  getParent(): { addListener(event: 'blur', cb: () => void): () => void } | undefined;
};

/** Take the Downloads link off the route, keeping its account for this visit: until the tab is
 * left, so a page opened over Downloads (Open account) comes back to it. A second link to the
 * same account has its own arrival time and should reveal the section again. */
export function useWatchDownloadLink() {
  const { watch, at } = useRouteParams<{ watch?: string; at?: string }>();
  const focused = useIsFocused();
  const navigation = useNavigation<LinkNavigation>();
  const incoming = useMemo(() => (typeof watch === 'string' ? { watch, at } : null), [watch, at]);
  const [visit, setVisit] = useState<typeof incoming>(null);
  if (focused && incoming && visit !== incoming) setVisit(incoming);
  // The tab's own route blurs when another tab (or a page over the whole shell) takes over, not
  // when a page is pushed on this tab's stack.
  useEffect(() => navigation.getParent()?.addListener('blur', () => setVisit(null)), [navigation]);
  useEffect(() => {
    // watch and at are this tab root's only params. setParams would leave both keys in the URL.
    if (focused && incoming) navigation.replaceParams({});
  }, [focused, incoming, navigation]);
  return visit;
}

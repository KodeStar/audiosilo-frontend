import { useIsFocused, useNavigation } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';

import { useRouteParams } from '@/lib/route-params';

/** Take the Downloads link off the route, keeping its account for this visit. A second link
 * to the same account has its own arrival time and should reveal the section again. */
export function useWatchDownloadLink() {
  const { watch, at } = useRouteParams<{ watch?: string; at?: string }>();
  const focused = useIsFocused();
  const navigation = useNavigation<{ replaceParams(p: Record<string, never>): void }>();
  const incoming = useMemo(() => (typeof watch === 'string' ? { watch, at } : null), [watch, at]);
  const [visit, setVisit] = useState<typeof incoming>(null);
  if (focused && incoming && visit !== incoming) setVisit(incoming);
  if (!focused && visit) setVisit(null);
  useEffect(() => {
    // watch and at are this tab root's only params. setParams would leave both keys in the URL.
    if (focused && incoming) navigation.replaceParams({});
  }, [focused, incoming, navigation]);
  return focused ? (incoming ?? visit) : null;
}

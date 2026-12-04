import { Platform } from 'react-native';

import type { ProxyRefusalStatus } from '@/api/client';

/** The shell and kids mode use the browser's proxy sign-in for a current refusal. */
export function browserProxyRefusalKey(kid: boolean, status: ProxyRefusalStatus | undefined) {
  if (Platform.OS !== 'web' || status === undefined) return;
  if (!kid) return 'proxyHeaders.refusedBannerWeb';
  return status === 401 ? 'proxyHeaders.refusedKidPairWeb' : 'proxyHeaders.refusedKidWeb';
}

export function reloadProxyPage() {
  window.location.reload();
}

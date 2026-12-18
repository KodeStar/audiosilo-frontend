import { t } from 'i18next';

import { isServerBusyError, isServerStartingError } from '@/api/client';

/** The title of the toast for a request to the server that failed: a busy server says so, to
 * try again in a moment (`common.serverBusy`: a 503, the server's own or a proxy's, which
 * reads busy too, `isServerBusyError`); a server at its start gate says it is starting
 * (`common.serverStarting`, fe#610: its database opening or migrating, a moment too);
 * anything else is `fallback`, the action's own failure. */
export function failureTitle(e: unknown, fallback: string): string {
  if (isServerStartingError(e)) return t('common.serverStarting');
  return isServerBusyError(e) ? t('common.serverBusy') : fallback;
}

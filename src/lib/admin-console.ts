import type { Connection } from '@/stores/session';

/** A console page the player links to: `setup` is its "Set up your server" flow, where an
 * admin adds the first library; `server?topic=` is Server > Settings, one topic of it. */
export type AdminConsolePage = 'setup' | 'server?topic=bridge' | 'server?topic=modules';

/** The server's admin console (`/admin`), or one of its pages. */
export function adminConsoleUrl(serverUrl: string, page: '' | AdminConsolePage = ''): string {
  return `${serverUrl.replace(/\/+$/, '')}/admin${page ? `/${page}` : ''}`;
}

/** The first of `connections` (in order) whose signed-in user is the server's admin: the
 * one an empty library state points at its console (CONNECT-02). */
export function adminConnection(
  connections: readonly Connection[],
  ids?: readonly string[],
): Connection | undefined {
  const pool = ids ? connections.filter((c) => ids.includes(c.id)) : connections;
  return pool.find((c) => c.user?.role === 'admin');
}

import { isBridgeAdmin } from '@/lib/bridge-jobs';
import { type Connection, useSession } from '@/stores/session';

/** A console page the player links to: `setup` is its "Set up your server" flow, where an
 * admin adds the first library; `server?topic=` is Server > Settings, one topic of it. */
export type AdminConsolePage = 'setup' | 'server?topic=bridge' | 'server?topic=modules';

/** The server's admin console (`/admin`), or one of its pages. */
export function adminConsoleUrl(serverUrl: string, page: '' | AdminConsolePage = ''): string {
  return `${serverUrl.replace(/\/+$/, '')}/admin${page ? `/${page}` : ''}`;
}

/** The first of `connections` (in order) whose signed-in user is the server's admin
 * (`isBridgeAdmin`: never a household member, a kid's or the demo account): the one an empty
 * library state points at its console (CONNECT-02). */
export function adminConnection(
  connections: readonly Connection[],
  ids?: readonly string[],
): Connection | undefined {
  const pool = ids ? connections.filter((c) => ids.includes(c.id)) : connections;
  return pool.find((c) => isBridgeAdmin(c.user));
}

/** The connection's address when the listener is its server's admin (`adminConnection`),
 * else null: who may be told what to change on the server, and where its console is. */
export function useAdminServerUrl(connectionId: string): string | null {
  return useSession((s) => adminConnection(s.connections, [connectionId])?.serverUrl ?? null);
}

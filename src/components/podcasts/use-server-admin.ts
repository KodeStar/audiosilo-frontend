import { isBridgeAdmin } from '@/lib/bridge-jobs';
import { useSession } from '@/stores/session';

/** The connection's address when the listener is its server's admin (`isBridgeAdmin`: never
 * a household member, a kid's or the demo account), else null: who may be told what to
 * change on the server, and where its console is. */
export function useAdminServerUrl(connectionId: string): string | null {
  return useSession((s) => {
    const connection = s.connections.find((c) => c.id === connectionId);
    return connection && isBridgeAdmin(connection.user) ? connection.serverUrl : null;
  });
}

import type { ReactNode } from 'react';

/**
 * Native: the first screen never waits for its answers (`startup-gate.web.tsx` is the
 * web's): a native start is not a page load, and its queries live as long as the app.
 */
export function StartupGate({ children }: { children: ReactNode; fallback: ReactNode }) {
  return children;
}

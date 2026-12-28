import { useEffect, useState } from 'react';

/** How long a book's figures (its percent, its chapter) wait for the chapters they are counted
 * on: shown at once from the save's own length, the percent changed as they landed. Not for
 * long, on a server slow to answer. */
export const FIGURES_WAIT_MS = 2_000;

/** `value`, but true only once it has stayed true for `ms`: a loading state that ends
 * sooner (an answer already on its way) never shows, so it never blinks. */
export function useDelayed(value: boolean, ms: number): boolean {
  const [shown, setShown] = useState(false);
  if (!value && shown) setShown(false);
  useEffect(() => {
    if (!value) return;
    const id = setTimeout(() => setShown(true), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return value && shown;
}

import { useEffect, useState } from 'react';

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

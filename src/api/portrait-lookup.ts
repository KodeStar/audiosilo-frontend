import type { PersonPortrait, PortraitRole } from '@/api/types';

/** `GET /people/portraits` by role, then by exact name: a portrait is looked up only in
 * the role it is drawn for, never the other (a name linked only as a narrator draws an
 * author's monogram: a wrong face is worse than a monogram). */
export type PortraitLookup = Record<PortraitRole, Map<string, PersonPortrait>>;

/** The people of `GET /people/portraits` as a `PortraitLookup`. An entry in a role this
 * player doesn't know is left out (an own key only: a role such as `constructor` names
 * no `Map`). */
export function portraitLookup(people: readonly PersonPortrait[]): PortraitLookup {
  const lookup: PortraitLookup = { author: new Map(), narrator: new Map() };
  for (const p of people) if (Object.hasOwn(lookup, p.role)) lookup[p.role].set(p.name, p);
  return lookup;
}

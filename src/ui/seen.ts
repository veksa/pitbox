// Screens seen a moment ago, for where a target that is not on screen now must be. A list scrolled away from a row
// and come back to (a back from a detail screen opened from further down) still has that row where it was: the
// screens read before show it, with rows the screen shows now, so how far those rows moved says whether it is above
// or below. A press then scrolls that way first, instead of down to the end of the list and back up.

import {resolveTarget, type Snapshot, type UiNode} from './snapshot.ts';

/** How many distinct screens are kept to look back at. */
export const SEEN_KEPT = 20;

/** What names a node across reads: its class with its id or text. A node with neither is not told apart. */
const keyOf = (n: UiNode): string | undefined => (n.id || n.t ? `${n.c}|${n.id ?? ''}|${n.t ?? ''}` : undefined);

/** Top edges of nodes whose key is theirs alone on the screen, by key: a key twice over says nothing of where. */
const placed = (snap: Snapshot): Map<string, number> => {
  const tops = new Map<string, number>();
  const twice = new Set<string>();
  for (const n of snap.nodes) {
    if (snap.windows[n.w]?.type !== 'app') continue;
    const k = keyOf(n);
    if (!k) continue;
    if (tops.has(k)) twice.add(k);
    tops.set(k, n.b[1]);
  }
  for (const k of twice) tops.delete(k);
  return tops;
};

/** The least rows a screen seen before shares with this one, moved by the same distance, to be taken as the same list. */
const SHARED_MIN = 2;

/** The distance most of the rows two screens share moved between them (the list's scroll); undefined when too few. */
const shiftOf = (before: Snapshot, now: Snapshot): number | undefined => {
  const here = placed(now);
  const moves = new Map<number, number>();
  for (const [k, top] of placed(before)) {
    const at = here.get(k);
    if (at !== undefined) moves.set(at - top, (moves.get(at - top) ?? 0) + 1);
  }
  const [shift, count] = [...moves].sort((a, b) => b[1] - a[1])[0] ?? [0, 0];
  return count < SHARED_MIN ? undefined : shift;
};

/** How far a list moved between two reads of the screen, as a distance: undefined when they share too few rows. */
export const scrolledBy = (before: Snapshot, now: Snapshot): number | undefined => {
  const shift = shiftOf(before, now);
  return shift === undefined ? undefined : Math.abs(shift);
};

/**
 * Which way to scroll for `selector`, not on `now`: `up` when a screen seen before shows it above what is on the
 * screen now, `down` when below, undefined when no screen seen before shows it with rows of this one.
 */
export const sideOf = (seen: Snapshot[], now: Snapshot, selector: string, height: number): 'up' | 'down' | undefined => {
  for (let i = seen.length - 1; i >= 0; i--) {
    const before = seen[i]!;
    let index: number | undefined;
    try {
      index = resolveTarget(before, selector, {hint: false}).index;
    } catch {
      continue;
    }
    if (index === undefined) continue;
    // The distance most shared rows moved: the list's scroll since. Rows that stayed put (a title bar) are fewer.
    const shift = shiftOf(before, now);
    if (shift === undefined) continue;
    const top = before.nodes[index]!.b[1] + shift;
    // On the screen's span but not in sight now: under a bar at that end.
    return top < height / 2 ? 'up' : 'down';
  }
  return undefined;
};

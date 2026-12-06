// Does a target stand still? Judged from the last reads of the screen, each with when it was sent and answered and
// where the target was in it.
//
// Two reads that agree prove nothing on their own. The XCUITest runner answers a read sent less than 50 ms after
// its last one with that same tree, so a read right after a wait or a press's own look is the frame seen before, not
// a second look. A control on a spring (a banner dropping in, swinging past where it rests and back) is at the same
// height either side of each turning point, so two real reads straddling a peak can agree too. Three reads running
// over a quarter second never agree while it swings.

import type {Bounds} from './snapshot.ts';

/**
 * How far a target's frame may move between reads and still count as standing still (points on iOS, pixels on
 * Android): STEADY_PX, or an eighth of its smaller side for a bigger target. A banner settling by a few points either
 * side of its rest for a second more is tapped well inside wherever it is; a small control is held to 2.
 */
export const STEADY_PX = 2;
const steadyPx = (b: Bounds) => Math.max(STEADY_PX, Math.min(b[2] - b[0], b[3] - b[1]) / 8);
/** A target stands still once this many separate reads running, spanning STEADY_SPAN_MS at least, have it where the newest has it. */
export const STEADY_READS = 3;
export const STEADY_SPAN_MS = 250;
/** Reads further apart than this do not show what the target did between them: the run of reads starts again. */
export const STEADY_GAP_MS = 400;
/** A read sent sooner than this after the answer before it may be that same tree again (the runner's 50 ms cache). */
export const FRESH_MS = 60;

/** One read of the screen: when it was sent and answered, and the target's frame in it (none when it was not there). */
export type Look = {sent: number; answered: number; b?: Bounds};

const near = (a: Bounds, b: Bounds) => a.every((v, i) => Math.abs(v - b[i]!) <= steadyPx(b));
const same = (a?: Bounds, b?: Bounds) => !!a && !!b && a.every((v, i) => v === b[i]);

/**
 * Whether the reads (oldest first) show the target standing still at `now`: the newest read is recent and has it, and
 * the separate reads running back from it agree on its frame (within `steadyPx` of the newest) over STEADY_READS reads
 * and STEADY_SPAN_MS. A read that may be the tree before it again (sent within FRESH_MS of that one's answer, and
 * identical) counts once.
 */
export const standsStill = (looks: readonly Look[], now: number): boolean => {
  const separate: Look[] = [];
  for (const look of looks) {
    const prev = separate.at(-1);
    if (prev && look.sent - prev.answered < FRESH_MS && same(look.b, prev.b)) continue;
    separate.push(look);
  }
  const newest = separate.at(-1);
  if (!newest?.b || now - newest.answered > STEADY_GAP_MS) return false;
  let reads = 1;
  let oldest = newest;
  for (let i = separate.length - 2; i >= 0; i--) {
    const look = separate[i]!;
    if (!look.b || oldest.sent - look.answered > STEADY_GAP_MS || !near(look.b, newest.b)) break;
    reads++;
    oldest = look;
  }
  return reads >= STEADY_READS && newest.sent - oldest.sent >= STEADY_SPAN_MS;
};

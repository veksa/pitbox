// Keyboard focus before typing. A runner whose `text` types into whichever field holds the keyboard focus
// (XCUITest's typeText) types into the field focused before a tap when the tap has not moved the focus yet: the tap
// returns before the app has made the tapped field the first responder. A fill therefore types only once its field
// holds the focus.

import type {UiNode} from './snapshot.ts';

/** How long a field may take to hold the keyboard focus after its tap, before it is tapped again or typing is refused. */
export const FOCUS_MS = 1500;
/** Between two looks at the focus while waiting for it. */
const FOCUS_LOOK_MS = 60;

/** What waiting for the focus needs from the device. */
export type FocusProbe = {
  /** The node holding the keyboard focus, as the runner reports it; undefined when none does. */
  focused(): Promise<UiNode | undefined>;
  /** The target where it is now (a keyboard coming up can move the layout); undefined when it is gone. */
  relocate(): Promise<UiNode | undefined>;
  /** Taps a node at its centre. */
  tap(node: UiNode): Promise<void>;
};

const sameBox = (a: UiNode['b'], b: UiNode['b']) => a.every((v, i) => Math.abs(v - b[i]!) <= 1);

/**
 * Whether the focused node is the target. An id tells: the same one is the target wherever it is now (a form scrolls a
 * field above the keyboard while it is typed into), another one never is. Without ids, the same kind of field at the
 * same bounds; a target moved since is found again by its selector (`awaitFocus`).
 */
export const holdsFocus = (focused: UiNode | undefined, node: UiNode): boolean => {
  if (!focused) return false;
  if (node.id || focused.id) return focused.id === node.id;
  return focused.c === node.c && sameBox(focused.b, node.b);
};

const line = (n: UiNode) => [n.c, n.id && `#${n.id}`, n.t && JSON.stringify(n.t)].filter(Boolean).join(' ');

/**
 * Waits up to FOCUS_MS for the target to hold the keyboard focus, then, with `retap`, taps it once more and waits
 * again. Answers the target as it is now — the one to type into. Throws, typing nothing, when another node holds the
 * focus at the end: typed, the text would go there. When no node holds it, answers the target too: the runner then
 * types into the field itself by its bounds, or answers that nothing took the text.
 */
export const awaitFocus = async (selector: string, node: UiNode, probe: FocusProbe, retap: boolean): Promise<{node: UiNode; retapped: boolean}> => {
  const wait = async (target: UiNode): Promise<{held: boolean; focused?: UiNode; node: UiNode}> => {
    const end = Date.now() + FOCUS_MS;
    let focused: UiNode | undefined;
    for (;;) {
      focused = await probe.focused();
      // Answered where the focused field is now: a form scrolled under it since the tap moved it.
      if (focused && holdsFocus(focused, target)) return {held: true, focused, node: {...target, b: focused.b}};
      if (Date.now() >= end) break;
      await new Promise(r => setTimeout(r, FOCUS_LOOK_MS));
    }
    // Taken for the target only when it is the same kind of field, with the same id when it has one.
    const found = await probe.relocate();
    const moved = found && found.c === target.c && (!target.id || found.id === target.id) ? found : undefined;
    if (moved && holdsFocus(focused, moved)) return {held: true, focused, node: moved};
    return {held: false, focused, node: moved ?? target};
  };
  let r = await wait(node);
  let retapped = false;
  if (!r.held && retap) {
    await probe.tap(r.node);
    retapped = true;
    r = await wait(r.node);
  }
  if (!r.held && r.focused) {
    const taps = retapped ? 'after two taps' : `within ${FOCUS_MS} ms`;
    throw new Error(`"${selector}" did not take the keyboard focus ${taps}: ${line(r.focused)} holds it — nothing typed, the text would have gone there`);
  }
  return {node: r.node, retapped};
};

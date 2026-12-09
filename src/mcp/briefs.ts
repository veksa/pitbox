// The slim profile of the MCP server (`pitbox mcp --slim`): each tool listed with a line of what it does instead of
// its full text and its parameters by name and type only, so an agent's every session pays for less schema (the
// list is about 15 KB instead of 26 KB). The full text of a tool, its parameters with it, comes on request:
// `docs tool=<name>`.

/** One line per tool: what it is for and the names of its actions, not how each is used. */
export const BRIEFS: Record<string, string> = {
  status: 'Services, dev server, devices, forwarded ports.',
  stand: 'Services: up, down, restart, logs <name>, stop (the daemon).',
  trace: 'What the services logged for an action, by its trace id.',
  actor: 'Extra app users: start, stop, call.',
  llm: 'The LLM mock: log, reply, fail, delay, clear, reload.',
  dev: 'Dev server: status, fresh, prewarm, reload, qr, embed.',
  js: "The app's JS runtime: eval, log (logpoints), hits, clear.",
  net: 'Network rules inside the app: fail, mock, delay, freeze, offline, clear, list.',
  device: 'Devices: list, boot, shutdown, lease, release, clean, info, reverse, location, pair, posture, rotate, window, wear, xr, car, widget, mic, camera, library, call, audio.',
  app: 'The app: open, install, build, stop, clear, uninstall, logs, downloads.',
  settings: 'Device settings: font, dark, reduce motion, animations, size, locale, permissions, network; web emulation.',
  snapshot: 'The screen as lines with refs, and its hash; since=<hash> for what changed, grep/in/interactive to cut it.',
  press: 'Tap a target or x,y (kind: longpress, doubletap, right, hover).',
  fill: "Replace a field's text.",
  type: 'Append text to the focused field.',
  touchpad: 'The touchpad of AI glasses.',
  key: 'Keys: back, home, arrows, enter, media, combos, keycodes.',
  swipe: 'Swipe a direction or x1,y1,x2,y2; until=<target> to scroll to it.',
  touch: 'A finger held across calls: down, move, up.',
  wait: 'Wait for a target (or for it to go), or pause.',
  inspect: 'Checks: media, visual, focus, focus_map, perf, tree, network, errors, console, screenshot.',
  capture: 'Record the screen or sound to a file: start, stop, frames, check, status.',
  push: 'Push notifications without credentials: send, tap, respond, clear, grant, status, log; Live Activities.',
  run: 'Run a flow, a matrix or a suite: one verdict.',
  goto: 'Open a screen by a config route.',
  as: 'Sign in as a user.',
  state: 'App state: save, restore, list.',
  record: 'Record actions as flow steps: start, stop.',
  doctor: 'Known problems with remedies.',
  docs: 'Project documents (list, toc, section, grep, lines), and tool=<name>: the full text of a tool.',
};

/** Text in parentheses is how a thing is used: left out, the line still names everything. */
const unexplained = (s: string): string => {
  let out = '';
  let depth = 0;
  for (const ch of s) {
    if (ch === '(') depth++;
    else if (ch === ')' && depth) depth--;
    else if (!depth) out += ch;
  }
  return out.replace(/ {2,}/g, ' ').replace(/\s+([,;:.])/g, '$1').trim();
};

/** The most a line of a tool without a brief of its own (a project's tool from the config) keeps. */
const AUTO_MAX = 160;

/** A tool's line in the slim profile: its brief, or its text without explanations, cut short. */
export const brief = (name: string, description: string): string => {
  const own = BRIEFS[name];
  if (own) return own;
  const s = unexplained(description);
  return s.length <= AUTO_MAX ? s : `${s.slice(0, s.lastIndexOf(' ', AUTO_MAX - 1))}…`;
};

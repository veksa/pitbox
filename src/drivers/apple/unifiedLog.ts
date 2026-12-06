// The `log show` arguments for a level pitbox's logs tools take, shared by simulators and the Mac.

/**
 * What `log show` needs for a level: a predicate on the message type and the flags that let in the quieter types.
 * The unified log has no warning type (default, info, debug, error, fault), so a warning level shows errors and
 * faults: a stricter level never shows more than a looser one. Fault alone is `f`.
 */
export const logShowLevel = (level?: string): {predicate?: string; flags: string[]} => {
  const l = level?.toLowerCase();
  if (l === 'e' || l === 'error' || l === 'w' || l === 'warn') return {predicate: 'messageType >= error', flags: []};
  if (l === 'f' || l === 'fault') return {predicate: 'messageType == fault', flags: []};
  if (l === 'd' || l === 'debug' || l === 'v') return {flags: ['--debug', '--info']};
  return {flags: ['--info']};
};

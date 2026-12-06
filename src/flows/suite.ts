// A suite: every flow of a folder, picked by tags, split over devices, with one verdict and a JUnit report.
// A flow says its tags in a comment line near its top: `# tags: smoke, checkout`. Files whose name starts with `_`
// are sub-flows (`run _sign-in`), never run on their own.

import type {FlowResult} from './run.ts';

export type SuiteFlow = {name: string; source: string; tags: string[]};
export type SuiteResult = {flow: string; device?: string; ok: boolean; ms: number; failed?: string; steps: number; cached?: true};

/** The tags a flow names in a `# tags: a, b` comment among its first lines. */
export const flowTags = (source: string): string[] => {
  for (const line of source.split(/\r?\n/).slice(0, 20)) {
    const m = /^\s*#\s*tags?\s*:\s*(.*)$/i.exec(line);
    if (m) return m[1]!.split(/[\s,]+/).map(t => t.trim().toLowerCase()).filter(Boolean);
  }
  return [];
};

/** The flows to run: with any of `include` (all when empty), without any of `exclude`, by name. */
export const pickFlows = (flows: SuiteFlow[], include: string[] = [], exclude: string[] = []): SuiteFlow[] => {
  const inc = include.map(t => t.toLowerCase());
  const exc = exclude.map(t => t.toLowerCase());
  return flows
    .filter(f => !f.name.split('/').some(part => part.startsWith('_')))
    .filter(f => !inc.length || f.tags.some(t => inc.includes(t)))
    .filter(f => !f.tags.some(t => exc.includes(t)))
    .sort((a, b) => a.name.localeCompare(b.name));
};

/**
 * Runs the flows over the devices: each device takes the next flow as soon as it is free, so a slow flow does not
 * hold the others back. Without devices, one after another on the current one.
 */
export const runShards = async (flows: SuiteFlow[], devices: (string | undefined)[], run: (flow: SuiteFlow, device: string | undefined) => Promise<FlowResult & {cached?: true}>): Promise<SuiteResult[]> => {
  const queue = [...flows];
  const out: SuiteResult[] = [];
  const worker = async (device: string | undefined) => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      const t0 = Date.now();
      try {
        const r = await run(f, device);
        out.push({flow: f.name, ...(device ? {device} : {}), ok: r.ok, ms: r.ms, steps: r.steps, ...(r.cached ? {cached: true as const} : {}), ...(r.failed ? {failed: `line ${r.failed.line} (${r.failed.step}): ${r.failed.error.split('\n')[0]}`} : {})});
      } catch (e) {
        out.push({flow: f.name, ...(device ? {device} : {}), ok: false, ms: Date.now() - t0, steps: 0, failed: (e as Error).message.split('\n')[0]});
      }
    }
  };
  await Promise.all((devices.length ? devices : [undefined]).map(worker));
  return flows.map(f => out.find(r => r.flow === f.name)!).filter(Boolean);
};

const xml = (s: string) => s.replace(/[<>&"']/g, c => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;'})[c]!).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');

/** A JUnit report (what CI shows as test results): one test case per flow. */
export const junitReport = (name: string, results: SuiteResult[]): string => {
  const failures = results.filter(r => !r.ok).length;
  const time = (ms: number) => (ms / 1000).toFixed(3);
  const cases = results.map(r => {
    const head = `  <testcase classname="${xml(name)}" name="${xml(r.flow)}"${r.device ? ` file="${xml(r.device)}"` : ''} time="${time(r.ms)}"`;
    return r.ok ? `${head}/>` : `${head}>\n    <failure message="${xml(r.failed ?? 'failed')}">${xml(r.failed ?? '')}</failure>\n  </testcase>`;
  });
  const total = results.reduce((s, r) => s + r.ms, 0);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${xml(name)}" tests="${results.length}" failures="${failures}" errors="0" time="${time(total)}">\n${cases.join('\n')}\n</testsuite>\n`;
};

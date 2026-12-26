// The documentation against the code: links lead somewhere, the config's tables list the schema's fields, the flow
// reference knows every step, and each example's README names its flows. A page left behind by a change says nothing.

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {configSchema} from './config/schema.ts';
import {STEP_COMMANDS} from './flows/flow.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const withoutCode = (text: string) => text.replace(/```[\s\S]*?```/g, '');

const pages = execFileSync('git', ['ls-files', '*.md'], {cwd: root, encoding: 'utf8'}).trim().split('\n');

/** The anchors GitHub gives a page's headings, and those written by hand. */
const anchors = (text: string): Set<string> => {
  const ids = [...text.matchAll(/<a id="([^"]+)"/g)].map(m => m[1]!);
  const headings = [...withoutCode(text).matchAll(/^#{1,6} +(.*)$/gm)].map(m => m[1]!.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-'));
  return new Set([...ids, ...headings]);
};

type Schema = {def: {type: string; innerType?: Schema; valueType?: Schema}; shape?: Record<string, Schema>};

/** The fields of a config section: through `optional`, and of one entry when the section is a map of them. */
const fields = (s: Schema): string[] => {
  if (s.def.type === 'optional') return fields(s.def.innerType!);
  if (s.def.type === 'record') return fields(s.def.valueType!);
  return s.def.type === 'object' ? Object.keys(s.shape!) : [];
};

describe('documentation', () => {
  it('links to files and headings that exist', () => {
    const broken = pages.flatMap(page =>
      [...withoutCode(read(page)).matchAll(/\]\(([^)\s]+)\)/g)]
        .map(m => m[1]!)
        .filter(link => !/^(https?|mailto):/.test(link))
        .filter(link => {
          const [file, anchor] = link.split('#');
          const target = file ? path.join(path.dirname(page), file) : page;
          if (!fs.existsSync(path.join(root, target))) return true;
          return !!anchor && target.endsWith('.md') && !anchors(read(target)).has(anchor);
        })
        .map(link => `${page}: ${link}`),
    );
    expect(broken).toEqual([]);
  });

  it('lists in each table of config.md the fields the schema takes', () => {
    const sections = new Map(
      read('docs/config.md')
        .split(/^## /m)
        .slice(1)
        .map(s => [s.slice(0, s.indexOf('\n')).trim(), s.split(/^### /m)[0]!]),
    );
    const wrong: string[] = [];
    for (const [name, section] of Object.entries((configSchema as unknown as Schema).shape!)) {
      const table = /^\| Field \| Meaning \|\n\|[-|]+\|\n((?:\|.*\n?)+)/m.exec(sections.get(name) ?? '')?.[1];
      if (!table) continue;
      const listed = table.split('\n').flatMap(row => [...(/^\| ([^|]*) \|/.exec(row)?.[1] ?? '').matchAll(/`(\w+)`/g)].map(m => m[1]!));
      const known = fields(section);
      wrong.push(...known.filter(f => !listed.includes(f)).map(f => `${name}.${f} is not in config.md`));
      wrong.push(...listed.filter(f => !known.includes(f)).map(f => `config.md lists ${name}.${f}, which the schema does not take`));
    }
    expect(wrong).toEqual([]);
  });

  it('describes every flow step in flows.md', () => {
    const steps = read('docs/flows.md');
    expect(STEP_COMMANDS.filter(step => !steps.includes(`\`${step} `) && !steps.includes(`\`${step}\``))).toEqual([]);
  });

  it('names every flow of an example in its README', () => {
    const missing = pages
      .filter(page => /^examples\/[^/]+\/README\.md$/.test(page))
      .flatMap(page => {
        const dir = path.join(path.dirname(page), 'flows');
        const flows = fs.readdirSync(path.join(root, dir)).filter(f => f.endsWith('.flow') && !f.startsWith('_'));
        return flows.filter(f => !read(page).includes(`\`${f.slice(0, -5)}\``)).map(f => `${page}: ${f}`);
      });
    expect(missing).toEqual([]);
  });
});

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Node runtime pin (Phase 3 closure). Render picks the Node version from (highest precedence
 * first) the NODE_VERSION env var, `.node-version`, `.nvmrc`, then package.json `engines`.
 * NOTE: this service has NODE_VERSION set on Render, which overrides `.node-version` until it
 * is removed or set to the same value at deploy time.
 */
const root = join(import.meta.dirname, '..');
const read = (rel: string): string => readFileSync(join(root, rel), 'utf8');

type Version = [number, number, number];

function parseVersion(text: string): Version {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(text.trim());
  if (!match) throw new Error(`not an exact x.y.z version: ${JSON.stringify(text)}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
}

/** Accepts exactly the bounded form used here: ">=x.y.z <M". */
function satisfies(version: Version, range: string): boolean {
  const match = /^>=(\d+\.\d+\.\d+) <(\d+)$/.exec(range.trim());
  if (!match) throw new Error(`engines.node must be a bounded ">=x.y.z <M" range, got ${JSON.stringify(range)}`);
  return compare(version, parseVersion(match[1] ?? '')) >= 0 && version[0] < Number(match[2]);
}

const pinned = parseVersion(read('.node-version'));

describe('Node runtime pin', () => {
  it('pins an exact Node 26 (Active LTS) release', () => {
    expect(pinned[0]).toBe(26);
  });

  it.each(['package.json', 'package-lock.json'])(
    '%s engines.node is bounded and admits the pinned version',
    (file) => {
      const json = JSON.parse(read(file)) as {
        engines?: { node?: string };
        packages?: Record<string, { engines?: { node?: string } }>;
      };
      const range = file === 'package-lock.json' ? json.packages?.['']?.engines?.node : json.engines?.node;
      expect(range).toBeDefined();
      expect(satisfies(pinned, range ?? '')).toBe(true);
    },
  );

  it('every CI setup-node step reads the pin instead of hard-coding a version', () => {
    const dir = join(root, '.github', 'workflows');
    const workflows = readdirSync(dir).filter((f) => f.endsWith('.yml'));
    expect(workflows.length).toBeGreaterThan(0);
    for (const wf of workflows) {
      const text = readFileSync(join(dir, wf), 'utf8');
      const setups = text.match(/uses: actions\/setup-node@/g) ?? [];
      const fromFile = text.match(/node-version-file: \.node-version/g) ?? [];
      expect({ wf, hardCoded: /\bnode-version: /.test(text) }).toEqual({ wf, hardCoded: false });
      expect({ wf, steps: fromFile.length }).toEqual({ wf, steps: setups.length });
    }
  });
});

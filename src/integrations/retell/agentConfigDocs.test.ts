import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import { TOOL, logIssueArgsSchema, identifyCallerArgsSchema } from './functionSchemas.js';

/**
 * Regression guard: the two brand Retell agent-config docs must stay consistent with
 * the ACTUAL backend tool contract. These are the human-applied instructions for the
 * live agents, so drift between them and the code is a real production hazard (an agent
 * told to call a tool or pass a field the backend does not implement, or vice versa).
 *
 * The test reads the docs as data and checks the invariants the docs depend on; it does
 * not parse the prose. If the backend tool set or a key parameter changes, this fails
 * and points at the doc that must be updated.
 */

const DOCS = ['docs/retell-agent-config.md', 'docs/patagoniahero-retell-agent-config.md'] as const;

function readDoc(rel: string): string {
  return readFileSync(resolve(process.cwd(), rel), 'utf8');
}

/** Tool declarations in the jsonc blocks look like `{ "name": "identify_caller", ...`. */
function declaredToolNames(doc: string): Set<string> {
  const names = new Set<string>();
  for (const m of doc.matchAll(/"name":\s*"([a-z_]+)"/g)) names.add(m[1] as string);
  return names;
}

describe('Retell agent-config docs vs backend tool contract', () => {
  const backendTools = new Set<string>(Object.values(TOOL));

  it.each(DOCS)('%s declares exactly the backend tool set', (rel) => {
    const declared = declaredToolNames(readDoc(rel));
    expect([...declared].sort()).toEqual([...backendTools].sort());
  });

  it.each(DOCS)('%s documents the identify_caller email param (re-identify fix)', (rel) => {
    const doc = readDoc(rel);
    // The email re-identification parameter the backend now accepts must be documented.
    expect(identifyCallerArgsSchema.shape).toHaveProperty('email');
    const identifyBlock = doc.slice(doc.indexOf('"name": "identify_caller"'));
    expect(identifyBlock).toMatch(/"email":\s*\{/);
  });

  it.each(DOCS)('%s documents the log_issue kind param with the backend enum', (rel) => {
    const doc = readDoc(rel);
    const logIssueBlock = doc.slice(doc.indexOf('"name": "log_issue"'));
    expect(logIssueBlock).toMatch(/"kind":\s*\{/);
    // Every kind the backend accepts must appear in the documented enum.
    const kindEnum = logIssueArgsSchema.shape.kind.unwrap().options;
    for (const kind of kindEnum) {
      expect(logIssueBlock).toContain(`"${kind}"`);
    }
  });

  it.each(DOCS)('%s documents submit_inquiry on_existing_lead reuse', (rel) => {
    expect(readDoc(rel)).toContain('on_existing_lead');
  });

  it.each(DOCS)('%s documents the per-call issue deduplication semantics', (rel) => {
    expect(readDoc(rel)).toContain('deduplicated');
  });
});

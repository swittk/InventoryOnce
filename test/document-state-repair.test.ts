import { expect, it } from 'vitest';
import { applyInventoryDocumentStatePlan } from '../src/document-storage-api.js';

/** Exact selected roots and an ordered pair of immutable page references. */
const plan = { roots: { position: 'root' }, pages: ['a', 'b'] };

it('checks the authority roots before reading any immutable page', async () => {
  const writes: string[] = [];
  await expect(applyInventoryDocumentStatePlan({
    revision: 7,
    expectedRootsJson: '{"position":"other"}',
    plan,
    readPage: async ref => { writes.push(ref); return { rows: [ref] }; },
    apply: async () => { writes.push('write'); },
  })).rejects.toThrow('roots disagree');
  expect(writes).toEqual([]);
});

it('streams pages and records evidence before applying each page, stopping at the first failed write', async () => {
  const writes: string[] = [];
  const input = {
    revision: 7,
    expectedRootsJson: JSON.stringify(plan.roots),
    plan: { ...plan, pages: ['a', 'b', 'c'] },
    readPage: async (ref: string) => { writes.push('read ' + ref); return { rows: [ref] }; },
    beforeApply: async (revision: number, page: number, rows: readonly string[]) => {
      writes.push('evidence ' + revision + '/' + page + ' ' + rows[0]);
    },
    apply: async (revision: number, roots: typeof plan.roots, rows: readonly string[]) => {
      expect(roots).toEqual(plan.roots);
      writes.push('write ' + revision + ' ' + rows[0]);
      if (rows[0] === 'b') throw Error('interrupted');
    },
  };
  await expect(applyInventoryDocumentStatePlan(input)).rejects.toThrow('interrupted');
  expect(writes).toEqual([
    'read a', 'evidence 7/0 a', 'write 7 a', 'read b', 'evidence 7/1 b', 'write 7 b',
  ]);
});

it('applies inline tombstones unchanged with no app projection hook', async () => {
  const rows = [{ key: 'issue', present: false }];
  let appliedCalls = 0;
  await applyInventoryDocumentStatePlan({
    revision: 8,
    expectedRootsJson: JSON.stringify(plan.roots),
    plan: { roots: plan.roots, rows },
    readPage: async () => { throw Error('inline repair must not load a page'); },
    apply: async (revision, roots, applied) => {
      appliedCalls += 1;
      expect(revision).toBe(8);
      expect(roots).toBe(plan.roots);
      expect(applied).toBe(rows);
    },
  });
  expect(appliedCalls).toBe(1);
});

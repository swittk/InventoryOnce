import { describe, expect, it } from 'vitest';
import {
  InventoryDocumentPublicationRepair,
  type InventoryDocumentPublicationHead,
} from '../src/document-storage-api.js';

/** A persisted head and writes shared by fresh repair instances in the tests. */
function fixture() {
  let head: InventoryDocumentPublicationHead = {
    revision: 1, recordSequence: 2, journalIndexedThrough: 0, stateIndexedRevision: 0,
  };
  const writes: string[] = [];
  let events = [1, 2];
  let failState = false;
  let race = false;
  const makeRepair = () => new InventoryDocumentPublicationRepair({
    readHead: async () => head,
    readPublishedEvents: async () => events.map(recordSequence => ({ recordSequence })),
    appendJournalEvent: async event => { writes.push('event ' + event.recordSequence); },
    advanceJournal: async (observed, through) => {
      if (observed !== head) return false;
      writes.push('journal ' + through);
      head = { ...head, journalIndexedThrough: through };
      return true;
    },
    applyPublishedState: async observed => {
      writes.push('state ' + observed.revision);
      if (failState) throw Error('crash after first page');
    },
    advanceState: async observed => {
      if (race) {
        race = false;
        events = [3];
        head = { ...head, revision: 2, recordSequence: 3, stateIndexedRevision: 1 };
        return false;
      }
      if (observed !== head) return false;
      writes.push('marker ' + observed.revision);
      head = { ...head, stateIndexedRevision: observed.revision };
      return true;
    },
  });
  return {
    get head() { return head; }, writes, makeRepair,
    gap: () => { events = [2]; },
    failAppliedPage: (fail: boolean) => { failState = fail; },
    publishPeerWinner: () => { race = true; },
  };
}

describe('published document index repair', () => {
  it('orders journal before state and shares one in-flight repair', async () => {
    const store = fixture();
    const repair = store.makeRepair();
    const [first, second] = await Promise.all([repair.repair(store.head), repair.repair(store.head)]);
    expect(first).toEqual(second);
    expect(store.writes).toEqual(['event 1', 'event 2', 'journal 2', 'state 1', 'marker 1']);
  });

  it('leaves state pending after a page failure, and a new instance resumes without replaying journal', async () => {
    const store = fixture();
    store.failAppliedPage(true);
    await expect(store.makeRepair().repair(store.head)).rejects.toThrow('crash after first page');
    expect(store.head).toMatchObject({ journalIndexedThrough: 2, stateIndexedRevision: 0 });
    store.failAppliedPage(false);
    await expect(store.makeRepair().repair(store.head)).resolves.toMatchObject({ stateIndexedRevision: 1 });
    expect(store.writes).toEqual(['event 1', 'event 2', 'journal 2', 'state 1', 'state 1', 'marker 1']);
  });

  it('repairs a winning revision from its own journal before applying its state', async () => {
    const store = fixture();
    store.publishPeerWinner();
    await expect(store.makeRepair().repair(store.head)).resolves.toMatchObject({
      journalIndexedThrough: 3, stateIndexedRevision: 2,
    });
    expect(store.writes).toEqual([
      'event 1', 'event 2', 'journal 2', 'state 1', 'event 3', 'journal 3', 'state 2', 'marker 2',
    ]);
  });

  it('refuses a noncontiguous journal without touching state', async () => {
    const store = fixture();
    store.gap();
    await expect(store.makeRepair().repair(store.head)).rejects.toThrow('not contiguous');
    expect(store.writes).toEqual([]);
  });
});

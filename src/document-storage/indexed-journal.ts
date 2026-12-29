import { extendInventoryOccurrenceBound } from '../stock-age.js';
import type {
  InventoryCommittedEvent,
  InventoryEventPage,
  InventoryEventQuery,
} from '../index.js';
import {
  createInventoryEventPage,
  inventoryEventDependencyIndexKeys,
  inventoryEventEffectiveKinds,
  inventoryEventMatchesQuery,
  inventoryEventQueryResourceKeyGroups,
  inventoryEventQuerySequenceWindow,
  inventoryEventResourceKeys,
  normalizeInventoryEventQuery,
} from '../kernel.js';
import type {
  InventorySegmentedEventResourceQuery,
  InventorySegmentedResourceEventPage,
} from '../storage-api.js';
import type {
  InventoryOnceAtomicClassFields,
  InventoryOnceAtomicDocument,
  InventoryOnceIndexedJournalPort,
} from './document-port.js';
import { inventoryOnceDurableDigest, inventoryOnceDurableObjectId } from './immutable-blob-store.js';

/** Document family containing immutable committed event envelopes. */
export const INVENTORY_ONCE_JOURNAL_EVENT_FAMILY = 'journal-event';
/** Document family containing indexed resource and dependency postings. */
export const INVENTORY_ONCE_JOURNAL_POSTING_FAMILY = 'journal-posting';

/** Fields of the original committed-event document encoding. */
const eventFields: InventoryOnceAtomicClassFields = {
  namespaceId: 'String', recordSequence: 'Number', eventJson: 'String', eventDigest: 'String',
  occurrenceBound: 'Number',
};
/** Fields of the original journal posting document encoding. */
const postingFields: InventoryOnceAtomicClassFields = {
  namespaceId: 'String', resourceKey: 'String', recordSequence: 'Number',
};

/** Verified scalar row used only on journal reads. */
interface JournalPosting {
  /** Namespace selected by the indexed read. */
  readonly namespaceId: string;
  /** Exact filter or resource key carried by the row. */
  readonly resourceKey: string;
  /** Retained positive event sequence. */
  readonly recordSequence: number;
}

/** Read one persisted posting without casting or copying arbitrary document columns. */
function readJournalPosting(row: InventoryOnceAtomicDocument | undefined): JournalPosting {
  const namespaceId = row?.namespaceId;
  const resourceKey = row?.resourceKey;
  const recordSequence = row?.recordSequence;
  if (
    typeof namespaceId !== 'string' || typeof resourceKey !== 'string' ||
    typeof recordSequence !== 'number' || !Number.isSafeInteger(recordSequence) || recordSequence <= 0
  ) {
    throw new Error('InventoryOnce retained journal posting is malformed.');
  }
  return { namespaceId, resourceKey, recordSequence };
}

/** Maximum records in one database read, independent of total journal size. */
const JOURNAL_PAGE_SIZE = 128;

/** Read a committed sequence interval in durable order. */
interface JournalWindow {
  /** Inclusive first sequence in this traversal. */
  first: number;
  /** Inclusive last sequence in this traversal. */
  last: number;
  /** Ascending or descending sequence order. */
  step: 1 | -1;
}

/** Persist only committed events. The publication head fences visibility of all journal pages. */
export class InventoryOnceIndexedJournal {
  /** Remember only the last successfully stored prefix so sequential appends require no extra read. */
  private indexedThrough = 0;
  /** Even negative epoch timestamps are valid. Sequence zero has no limiting occurrence. */
  private occurrenceBound = Number.MIN_SAFE_INTEGER;

  /** Resolve one immutable prefix after a reopen or a peer append. Missing evidence never proves a cut. */
  async occurrenceBoundThrough(sequence: number): Promise<number | undefined> {
    if (sequence === 0) return Number.MIN_SAFE_INTEGER;
    if (sequence === this.indexedThrough) return this.occurrenceBound;
    const row = await this.documents.read(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, this.eventId(sequence));
    if (row?.namespaceId !== this.namespaceId || row.recordSequence !== sequence ||
        typeof row.occurrenceBound !== 'number' || !Number.isSafeInteger(row.occurrenceBound)) return undefined;
    return row.occurrenceBound;
  }

  /** Bind the posting index to one portable document namespace. */
  constructor(
    /** Portable row storage with bounded posting reads. */
    private readonly documents: InventoryOnceIndexedJournalPort,
    /** Stable isolated inventory stream. */
    private readonly namespaceId: string
  ) {}

  /** Register the journal document families through the storage port. */
  async ensureSchema(): Promise<void> {
    await this.documents.ensureClass(
      INVENTORY_ONCE_JOURNAL_EVENT_FAMILY,
      eventFields
    );
    await this.documents.ensureClass(
      INVENTORY_ONCE_JOURNAL_POSTING_FAMILY,
      postingFields
    );
  }

  /** Identity of one published event sequence, independent of process and operation retries. */
  private eventId(sequence: number): string {
    return inventoryOnceDurableObjectId(
      JSON.stringify(['inventory-journal', this.namespaceId, sequence])
    );
  }

  /** Create a committed row once; a resumed publication may repeat the identical write. */
  private async createRow(
    className: string,
    id: string,
    row: InventoryOnceAtomicDocument
  ): Promise<void> {
    const result = await this.documents.create(className, id, row);
    if (result === 'created') return;
    const existing = await this.documents.read(className, id);
    for (const [key, value] of Object.entries(row)) {
      if (existing?.[key] !== value)
        throw new Error(
          'InventoryOnce committed journal row disagrees with its retained identity.'
        );
    }
  }

  /** Decode a row only at its exact committed sequence. */
  private decode(
    row: InventoryOnceAtomicDocument | undefined,
    sequence: number
  ): InventoryCommittedEvent {
    const eventJson = row?.eventJson;
    if (
      row?.namespaceId !== this.namespaceId || row?.recordSequence !== sequence ||
      !Number.isSafeInteger(sequence) || sequence <= 0 || typeof eventJson !== 'string' ||
      inventoryOnceDurableDigest(eventJson) !== row.eventDigest
    ) {
      throw new Error('InventoryOnce retained journal row disagrees with its published sequence.');
    }
    const event = JSON.parse(eventJson) as InventoryCommittedEvent;
    if (event.recordSequence !== sequence)
      throw new Error('InventoryOnce retained event has a different durable sequence.');
    return event;
  }

  /** Exact retained event by durable sequence, without loading any unrelated history. */
  async readEvent(sequence: number): Promise<InventoryCommittedEvent> {
    return this.decode(
      await this.documents.read(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, this.eventId(sequence)),
      sequence
    );
  }

  /** Read one exact event identity only within the published journal prefix. */
  async findEventById(
    eventId: string,
    through: number
  ): Promise<InventoryCommittedEvent | undefined> {
    if (through === 0) return undefined;
    const rows = await this.documents.readJournalPostings({
      namespaceId: this.namespaceId,
      resourceKeys: ['identity:event:' + eventId],
      from: 1,
      through,
      direction: -1,
      limit: 1,
    });
    if (rows.length === 0) return undefined;
    const row = readJournalPosting(rows[0]);
    const event = await this.readEvent(row.recordSequence);
    if (event.eventId !== eventId)
      throw new Error('InventoryOnce identity posting disagrees with retained event.');
    return event;
  }

  /** Find one accepted outer event by operation id, including events with custom event ids. */
  async findEventByOperationId(
    operationId: string,
    through: number
  ): Promise<InventoryCommittedEvent | undefined> {
    if (through === 0) return undefined;
    const rows = await this.documents.readJournalPostings({
      namespaceId: this.namespaceId,
      resourceKeys: ['identity:operation:' + operationId],
      from: 1,
      through,
      direction: -1,
      limit: 1,
    });
    if (rows.length === 0) return undefined;
    const row = readJournalPosting(rows[0]);
    const event = await this.readEvent(row.recordSequence);
    if (event.operationId !== operationId)
      throw new Error('InventoryOnce operation posting disagrees with retained event.');
    return event;
  }

  /** A correction must name a retained event in the already committed prefix. */
  private async readEventById(eventId: string, through: number): Promise<InventoryCommittedEvent> {
    const event = await this.findEventById(eventId, through);
    if (!event) throw new Error('InventoryOnce correction target has no retained event.');
    return event;
  }

  /** A repair omission must include the previous assertion's resource keys, not just its identity. */
  private async readOmittedAssertionKeys(
    assertionId: string,
    through: number
  ): Promise<readonly string[]> {
    const rows = await this.documents.readJournalPostings({
      namespaceId: this.namespaceId,
      resourceKeys: ['identity:assertion:' + assertionId],
      from: 1,
      through,
      direction: -1,
      limit: 1,
    });
    const row = readJournalPosting(rows[0]);
    const envelope = await this.readEvent(row.recordSequence);
    let assertion: NonNullable<InventoryCommittedEvent['historicalRepair']>['assertions'][number] | undefined;
    for (const entry of envelope.historicalRepair?.assertions ?? []) {
      if (entry.assertionId === assertionId) {
        assertion = entry;
        break;
      }
    }
    if (!assertion)
      throw new Error('InventoryOnce omitted assertion has no retained active provider.');
    return [
      ...inventoryEventResourceKeys(assertion.event),
      ...inventoryEventDependencyIndexKeys(assertion.event),
    ];
  }

  /** Index one event already published by the native storage fence; never index a proposed/aborted event. */
  async append(event: InventoryCommittedEvent): Promise<void> {
    // The library owns event resource semantics, including embedded assertions and history dependencies.
    const keys = new Set([
      ...inventoryEventResourceKeys(event),
      ...inventoryEventDependencyIndexKeys(event),
    ]);
    keys.add('identity:event:' + event.eventId);
    // The receipt belongs to the outer event, including seeded and migrated facts.
    keys.add('identity:operation:' + event.operationId);
    for (const kind of inventoryEventEffectiveKinds(event)) keys.add('filter:kind:' + kind);
    if (event.correction) {
      const correctedId = event.correction.correctsEventId;
      const root = await this.readEventById(correctedId, event.recordSequence - 1);
      for (const key of inventoryEventResourceKeys(root)) keys.add(key);
      for (const key of inventoryEventDependencyIndexKeys(root)) keys.add(key);
      keys.add('filter:corrects:' + correctedId);
    }
    // An assertion can have its earlier resource evidence replaced by a later repair.
    for (const assertionId of event.historicalRepair?.omittedAssertionIds ?? []) {
      keys.add('identity:assertion:' + assertionId);
      for (const key of await this.readOmittedAssertionKeys(assertionId, event.recordSequence - 1))
        keys.add(key);
    }
    for (const assertion of event.historicalRepair?.assertions ?? []) {
      keys.add('identity:assertion:' + assertion.assertionId);
      for (const key of inventoryEventResourceKeys(assertion.event)) keys.add(key);
      for (const key of inventoryEventDependencyIndexKeys(assertion.event)) keys.add(key);
    }
    // Never infer the entire prefix from the last event. A late receipt can predate any earlier row.
    const previous = await this.occurrenceBoundThrough(event.recordSequence - 1);
    const occurrenceBound = previous === undefined ? undefined : extendInventoryOccurrenceBound(previous, event);
    const eventJson = JSON.stringify(event);
    await this.createRow(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, this.eventId(event.recordSequence), {
      namespaceId: this.namespaceId,
      recordSequence: event.recordSequence,
      eventJson,
      eventDigest: inventoryOnceDurableDigest(eventJson),
      ...(occurrenceBound === undefined ? {} : { occurrenceBound }),
    });
    if (occurrenceBound !== undefined) {
      this.indexedThrough = event.recordSequence;
      this.occurrenceBound = occurrenceBound;
    }
    // Keep bounded parallel writes for independent postings from the same event.
    const postings: Promise<void>[] = [];
    for (const key of keys) {
      const id = inventoryOnceDurableObjectId(
        JSON.stringify(['inventory-posting', this.namespaceId, key, event.recordSequence])
      );
      postings.push(
        this.createRow(INVENTORY_ONCE_JOURNAL_POSTING_FAMILY, id, {
          namespaceId: this.namespaceId,
          resourceKey: key,
          recordSequence: event.recordSequence,
        })
      );
      if (postings.length === 8) {
        await Promise.all(postings);
        postings.length = 0;
      }
    }
    await Promise.all(postings);
  }

  /** Yield bounded pages of exact retained event rows; postings identify only relevant sequences. */
  private async *pages(
    window: JournalWindow,
    limit: number,
    resourceKeys?: readonly string[]
  ): AsyncGenerator<readonly InventoryCommittedEvent[]> {
    // Fetch the requested window plus the cursor witness. Grow only when filtering is sparse.
    let pageSize = Math.min(JOURNAL_PAGE_SIZE, limit + 1);
    let first = window.first;
    while (window.step === 1 ? first <= window.last : first >= window.last) {
      const sequences: number[] = [];
      if (resourceKeys) {
        const postings = await this.documents.readJournalPostings({
          namespaceId: this.namespaceId,
          resourceKeys,
          from: Math.min(first, window.last),
          through: Math.max(first, window.last),
          direction: window.step,
          limit: pageSize,
        });
        for (const document of postings) {
          const row = readJournalPosting(document);
          if (row.namespaceId !== this.namespaceId)
            throw new Error('InventoryOnce journal posting belongs to a different stream.');
          // Several union keys can point to the same sequence. Once that event has been read,
          // remaining duplicate postings at the page boundary need not be visited.
          if (sequences[sequences.length - 1] !== row.recordSequence)
            sequences.push(row.recordSequence);
        }
      } else {
        for (
          let sequence = first;
          sequences.length < pageSize &&
          (window.step === 1 ? sequence <= window.last : sequence >= window.last);
          sequence += window.step
        ) {
          sequences.push(sequence);
        }
      }
      if (sequences.length === 0) return;
      const ids: string[] = [];
      for (const sequence of sequences) ids.push(this.eventId(sequence));
      const rows = await this.documents.readMany(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, ids);
      const events: InventoryCommittedEvent[] = [];
      for (let index = 0; index < sequences.length; index++)
        events.push(this.decode(rows[index], sequences[index]!));
      yield events;
      pageSize = Math.min(JOURNAL_PAGE_SIZE, pageSize * 2);
      first = sequences[sequences.length - 1]! + window.step;
    }
  }

  /** Query a stable retained-event snapshot using a library-owned cursor and exact match predicate. */
  async query(input: InventoryEventQuery, through: number): Promise<InventoryEventPage> {
    const query = normalizeInventoryEventQuery(input);
    const window = inventoryEventQuerySequenceWindow(query, through);
    const groups = inventoryEventQueryResourceKeyGroups(query);
    // Exact serial/lot postings are usually narrower than a room-wide or item-wide history.
    // Otherwise prefer the revision/item group over the placement group; the library predicate
    // still intersects every requested filter and validates the event itself.
    let preferred: ReadonlySet<string> | undefined;
    let priority = -1;
    for (const group of groups) {
      const first = group.values().next().value;
      if (first === undefined) continue;
      const rank = first.startsWith('serial:')
        ? 3
        : first.startsWith('lot:')
        ? 2
        : first.startsWith('revision:')
        ? 1
        : 0;
      if (rank > priority) {
        preferred = group;
        priority = rank;
      }
    }
    let keys: readonly string[] | undefined = preferred === undefined ? undefined : [...preferred];
    if (!keys && query.correctsEventIds) {
      const resourceKeys: string[] = [];
      for (const id of query.correctsEventIds) resourceKeys.push('filter:corrects:' + id);
      keys = resourceKeys;
    }
    if (!keys && query.kinds) {
      const resourceKeys: string[] = [];
      for (const kind of query.kinds) resourceKeys.push('filter:kind:' + kind);
      keys = resourceKeys;
    }
    const matches: InventoryCommittedEvent[] = [];
    for await (const page of this.pages(
      {
        first: window.firstRecordSequence,
        last: window.lastRecordSequence,
        step: window.step,
      },
      query.limit,
      keys
    )) {
      for (const event of page) {
        if (!inventoryEventMatchesQuery(event, query)) continue;
        if (matches.length === query.limit)
          return createInventoryEventPage(query, through, matches, true);
        matches.push(event);
      }
    }
    return createInventoryEventPage(query, through, matches, false);
  }

  /** Read the exact union of retained resource postings for historical dependency closure. */
  async queryResources(
    input: InventorySegmentedEventResourceQuery,
    through: number
  ): Promise<InventorySegmentedResourceEventPage> {
    const limit = input.limit ?? 1000;
    const after = input.afterRecordSequence ?? 0;
    let invalidKeys = !input.resourceKeys.length;
    for (const key of input.resourceKeys) {
      if (!key) {
        invalidKeys = true;
        break;
      }
    }
    if (
      invalidKeys ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      !Number.isSafeInteger(after) ||
      after < 0
    )
      throw new Error('Invalid InventoryOnce resource event query.');
    const keys = [...new Set(input.resourceKeys)];
    const events: InventoryCommittedEvent[] = [];
    for await (const page of this.pages({ first: after + 1, last: through, step: 1 }, limit, keys)) {
      for (const event of page) {
        if (events.length === limit) {
          return {
            throughRecordSequence: through,
            events,
            nextAfterRecordSequence: events[events.length - 1]!.recordSequence,
          };
        }
        events.push(event);
      }
    }
    return { throughRecordSequence: through, events };
  }
}

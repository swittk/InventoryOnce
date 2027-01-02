import { extendInventoryOccurrenceBound } from '../stock-age.js';
import type {
  InventoryCommittedEvent,
  InventoryEventPage,
  InventoryEventQuery,
} from '../index.js';
import {
  createInventoryEventPage,
  inventoryAssertionEventKey,
  inventoryEventTimeKeys,
  inventoryEventDayKeys,
  inventoryDisplacedEventKeys,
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
  InventoryOnceJournalPostingQuery,
  InventoryOncePublicationDocumentPort,
} from './document-port.js';
import { inventoryOnceDurableDigest, inventoryOnceDurableObjectId } from './immutable-blob-store.js';
import {
  inventoryEventPositionMovements,
  combinePositionHistoryKeys,
  inventoryPositionHistoryKey,
  inventoryPositionHistoryKeys,
  type InventoryPositionHistoryEntry,
  type InventoryPositionHistoryPage,
  type InventoryPositionHistoryQuery,
  type InventoryPositionMovement,
} from '../position-history.js';

/** Document family containing immutable committed event envelopes. */
export const INVENTORY_ONCE_JOURNAL_EVENT_FAMILY = 'journal-event';
/** Document family containing indexed resource and dependency postings. */
export const INVENTORY_ONCE_JOURNAL_POSTING_FAMILY = 'journal-posting';

/** Fields of the original committed-event document encoding. */
const eventFields: InventoryOnceAtomicClassFields = {
  namespaceId: 'String', recordSequence: 'Number', eventJson: 'String', eventDigest: 'String',
  occurrenceBound: 'Number', occurrenceStart: 'Number', recordedStart: 'Number', recordedEnd: 'Number',
};
/** Fields of the original journal posting document encoding. */
const postingFields: InventoryOnceAtomicClassFields = {
  namespaceId: 'String', resourceKey: 'String', recordSequence: 'Number', movementJson: 'String',
};

/** Time range of one immutable sequence prefix, including superseded timestamps. */
interface JournalTimes {
  /** Earliest occurrence on any envelope or assertion. */
  readonly occurrenceStart: number;
  /** Latest possible physical observation boundary. */
  readonly occurrenceBound: number;
  /** Earliest durable clock time. */
  readonly recordedStart: number;
  /** Latest durable clock time. */
  readonly recordedEnd: number;
}

/** One event body with the prefix it extends. */
interface PreparedJournalEvent {
  /** Event exactly as its stored JSON reads back. */
  readonly event: InventoryCommittedEvent;
  /** Complete stored row. */
  readonly row: InventoryOnceAtomicDocument & JournalTimes & {
    /** Digest naming this exact body. */
    readonly eventDigest: string;
  };
  /** Time range before this event. */
  readonly previous: JournalTimes;
}

/** Exact body selected by a published operation. */
export interface InventoryOnceJournalEventReference {
  /** Sequence assigned to the event. */
  readonly recordSequence: number;
  /** Digest of its stored JSON. */
  readonly eventSha256: string;
}

/** Bodies read together when an explicit world replays many operations. */
const EVENT_BODY_BATCH = 64;

/** Before the first append neither time domain constrains a search. */
const emptyTimes: JournalTimes = {
  occurrenceStart: Number.MAX_SAFE_INTEGER, occurrenceBound: Number.MIN_SAFE_INTEGER,
  recordedStart: Number.MAX_SAFE_INTEGER, recordedEnd: Number.MIN_SAFE_INTEGER,
};

/** Verified scalar row used only on journal reads. */
interface JournalPosting {
  /** Namespace selected by the indexed read. */
  readonly namespaceId: string;
  /** Exact filter or resource key carried by the row. */
  readonly resourceKey: string;
  /** Retained positive event sequence. */
  readonly recordSequence: number;
  /** Stock change carried by an exact position posting. */
  readonly movementJson?: string;
}

/** Read one persisted posting without casting or copying arbitrary document columns. */
function readJournalPosting(row: InventoryOnceAtomicDocument | undefined): JournalPosting {
  const namespaceId = row?.namespaceId;
  const resourceKey = row?.resourceKey;
  const recordSequence = row?.recordSequence;
  const movementJson = row?.movementJson;
  if (
    typeof namespaceId !== 'string' || typeof resourceKey !== 'string' ||
    typeof recordSequence !== 'number' || !Number.isSafeInteger(recordSequence) || recordSequence <= 0
  ) {
    throw new Error('InventoryOnce retained journal posting is malformed.');
  }
  return { namespaceId, resourceKey, recordSequence, ...(typeof movementJson === 'string' ? { movementJson } : {}) };
}

/** Maximum records in one database read, independent of total journal size. */
const JOURNAL_PAGE_SIZE = 128;
/** Compact movements are read without event bodies, so a longer page stays small. */
const POSITION_HISTORY_PAGE_SIZE = 1000;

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
  /** Both ranges travel with the last successfully persisted event. */
  private times = emptyTimes;

  /** Reuse a small window of committed bodies across correction planning, admission and posting repair. */
  private readonly recent = new Map<number, {
    /** Outer event identity, never a replacement or embedded assertion. */
    readonly id: string;
    /** Immutable text avoids retaining any caller-owned decoded object. */
    readonly json: string;
    /** Includes the prefix bounds used for a late entry. */
    readonly row: InventoryOnceAtomicDocument;
  }>();

  /** Never retain a proposed body or an oversized event. */
  private published(row: InventoryOnceAtomicDocument | undefined, sequence: number): InventoryCommittedEvent {
    const event = this.decode(row, sequence);
    if (row && typeof row.eventJson === 'string' && row.eventJson.length <= 32768) {
      if (this.recent.size === 8) this.recent.delete(this.recent.keys().next().value!);
      this.recent.set(sequence, { id: event.eventId, json: row.eventJson, row });
    }
    return event;
  }

  /** Every process can recover the bounds with one exact immutable read. */
  private async timesThrough(sequence: number): Promise<JournalTimes> {
    if (sequence === 0) return emptyTimes;
    if (sequence === this.indexedThrough) return this.times;
    const row = this.recent.get(sequence)?.row ?? await this.documents.read(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, this.eventId(sequence));
    if (row?.namespaceId !== this.namespaceId || row.recordSequence !== sequence ||
        typeof row.occurrenceBound !== 'number' || typeof row.occurrenceStart !== 'number' ||
        typeof row.recordedStart !== 'number' || typeof row.recordedEnd !== 'number')
      throw new Error('InventoryOnce journal time bounds are unavailable at the published sequence.');
    return { occurrenceStart: row.occurrenceStart, occurrenceBound: row.occurrenceBound,
      recordedStart: row.recordedStart, recordedEnd: row.recordedEnd };
  }

  /** Share the exact prefix bound with the count planner. */
  async occurrenceBoundThrough(sequence: number): Promise<number> {
    return (await this.timesThrough(sequence)).occurrenceBound;
  }

  /** Body written by this adapter and not yet appended. */
  private prepared: PreparedJournalEvent & {
    /** False when another writer occupied the sequence first. */
    readonly inPlace: boolean;
  } | undefined;

  /** Bind the posting index to one portable document namespace. */
  constructor(
    /** Portable row storage with bounded posting reads. */
    private readonly documents: InventoryOnceIndexedJournalPort & InventoryOncePublicationDocumentPort,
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

  /** A losing writer can already occupy the sequence. Its competitor stores the body here first. The row stays after repair. */
  private contendedEventId(sequence: number, digest: string): string {
    return inventoryOnceDurableObjectId(
      JSON.stringify(['inventory-journal-contended', this.namespaceId, sequence, digest])
    );
  }

  /** Encode one event and extend the times of its immutable prefix. */
  private async encode(event: InventoryCommittedEvent): Promise<PreparedJournalEvent> {
    // Never infer the entire prefix from the last event. A late receipt can predate any earlier row.
    const previous = await this.timesThrough(event.recordSequence - 1);
    let occurrenceStart = Math.min(previous.occurrenceStart, event.occurredAtEpochMs,
      event.correctionReplacement?.occurredAtEpochMs ?? Infinity);
    for (const assertion of event.historicalRepair?.assertions ?? [])
      occurrenceStart = Math.min(occurrenceStart, assertion.event.occurredAtEpochMs);
    const eventJson = JSON.stringify(event);
    return {
      event: JSON.parse(eventJson) as InventoryCommittedEvent,
      previous,
      row: {
        namespaceId: this.namespaceId,
        recordSequence: event.recordSequence,
        eventJson,
        eventDigest: inventoryOnceDurableDigest(eventJson),
        occurrenceStart,
        occurrenceBound: extendInventoryOccurrenceBound(previous.occurrenceBound, event),
        recordedStart: Math.min(previous.recordedStart, event.recordedAtEpochMs),
        recordedEnd: Math.max(previous.recordedEnd, event.recordedAtEpochMs),
      },
    };
  }

  /** Name the exact body the journal stores for this event, without writing it. */
  reference(event: InventoryCommittedEvent): InventoryOnceJournalEventReference {
    return { recordSequence: event.recordSequence, eventSha256: inventoryOnceDurableDigest(JSON.stringify(event)) };
  }

  /**
   * Store the full body of an event before its publication is attempted.
   * Nothing reads beyond the published sequence, so a body whose operation loses stays invisible.
   */
  async prepare(event: InventoryCommittedEvent): Promise<InventoryOnceJournalEventReference> {
    const prepared = await this.encode(event);
    const { recordSequence } = event;
    const { row } = prepared;
    const id = this.eventId(recordSequence);
    const inPlace = await this.documents.create(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, id, row) === 'created' ||
      (await this.documents.read(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, id))?.eventDigest === row.eventDigest;
    if (!inPlace)
      await this.createRow(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, this.contendedEventId(recordSequence, row.eventDigest), row);
    this.prepared = { ...prepared, inPlace };
    return { recordSequence, eventSha256: row.eventDigest };
  }

  /** Read exact bodies in order, including one that is published but not yet indexed. */
  async readBodies(
    references: readonly InventoryOnceJournalEventReference[]
  ): Promise<(InventoryCommittedEvent | undefined)[]> {
    const prepared = this.prepared;
    if (prepared && references.length === 1 && references[0]!.eventSha256 === prepared.row.eventDigest) return [prepared.event];
    const events: (InventoryCommittedEvent | undefined)[] = [];
    for (let start = 0; start < references.length; start += EVENT_BODY_BATCH) {
      const batch = references.slice(start, start + EVENT_BODY_BATCH);
      const rows = await this.documents.readMany(
        INVENTORY_ONCE_JOURNAL_EVENT_FAMILY,
        batch.map(/** Read each published sequence directly. */ ({ recordSequence }) => this.eventId(recordSequence))
      );
      for (const [index, { recordSequence, eventSha256 }] of batch.entries()) {
        let row = rows[index];
        // Only the last publication can still have a competitor in its place.
        if (row?.eventDigest !== eventSha256)
          row = await this.documents.read(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, this.contendedEventId(recordSequence, eventSha256));
        events.push(row === undefined ? undefined : this.decode(row, recordSequence));
      }
    }
    return events;
  }

  /** Put a published body at its sequence, replacing a writer that can no longer publish there. */
  private async storePublished(row: PreparedJournalEvent['row'], sequence: number): Promise<void> {
    const id = this.eventId(sequence);
    if (await this.documents.create(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, id, row) === 'created') return;
    const retained = (await this.documents.read(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, id))?.eventDigest;
    if (retained === row.eventDigest) return;
    if (typeof retained === 'string' &&
        await this.documents.compareAndSet(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, id, { eventDigest: retained }, row)) return;
    // Another worker can finish the same repair first.
    if ((await this.documents.read(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, id))?.eventDigest !== row.eventDigest)
      throw new Error('InventoryOnce committed journal row disagrees with its retained identity.');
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
    const known = this.recent.get(sequence);
    if (known) return JSON.parse(known.json) as InventoryCommittedEvent;
    return this.published(await this.documents.read(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, this.eventId(sequence)), sequence);
  }

  /** Read one exact event identity only within the published journal prefix. */
  async findEventById(
    eventId: string,
    through: number
  ): Promise<InventoryCommittedEvent | undefined> {
    if (through === 0) return undefined;
    for (const [sequence, entry] of this.recent)
      if (entry.id === eventId) return sequence <= through ? JSON.parse(entry.json) as InventoryCommittedEvent : undefined;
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
      resourceKeys: [inventoryAssertionEventKey(assertionId)],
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
    for (const key of inventoryEventTimeKeys(event.recordedAtEpochMs, true)) keys.add(key);
    keys.add('identity:event:' + event.eventId);
    // The receipt belongs to the outer event, including seeded and migrated facts.
    keys.add('identity:operation:' + event.operationId);
    for (const kind of inventoryEventEffectiveKinds(event)) keys.add('filter:kind:' + kind);
    let root: InventoryCommittedEvent | undefined;
    if (event.correction) {
      const correctedId = event.correction.correctsEventId;
      root = await this.readEventById(correctedId, event.recordSequence - 1);
      for (const key of inventoryEventResourceKeys(root)) keys.add(key);
      for (const key of inventoryEventDependencyIndexKeys(root)) keys.add(key);
      // The next correction can move a replacement out of a different day than its root.
      const priorId = event.correction.supersedesCorrectionEventId;
      if (priorId !== undefined) {
        const prior = await this.readEventById(priorId, event.recordSequence - 1);
        if (prior.correctionReplacement)
          for (const key of inventoryEventTimeKeys(prior.correctionReplacement.occurredAtEpochMs)) keys.add(key);
      }
      keys.add('filter:corrects:' + correctedId);
    }
    // An assertion can have its earlier resource evidence replaced by a later repair.
    for (const assertionId of event.historicalRepair?.omittedAssertionIds ?? []) {
      for (const key of await this.readOmittedAssertionKeys(assertionId, event.recordSequence - 1))
        keys.add(key);
    }
    for (const assertion of event.historicalRepair?.assertions ?? []) {
      for (const key of inventoryEventResourceKeys(assertion.event)) keys.add(key);
      for (const key of inventoryEventDependencyIndexKeys(assertion.event)) keys.add(key);
    }
    // The publisher usually stored this body before its head moved. Nothing can have replaced it since.
    // A staged plan decodes its own copy of the same body.
    const prepared = this.prepared && (this.prepared.event === event || (this.prepared.row.recordSequence === event.recordSequence &&
      this.prepared.row.eventJson === JSON.stringify(event))) ? this.prepared : undefined;
    const { row, previous } = prepared ?? await this.encode(event);
    for (const key of inventoryDisplacedEventKeys({
      event, occurrenceBound: previous.occurrenceBound,
      ...(root === undefined ? {} : {
        root: { event: root, occurrenceBound: await this.occurrenceBoundThrough(root.recordSequence - 1) },
      }),
    })) keys.add(key);
    if (!prepared?.inPlace) await this.storePublished(row, event.recordSequence);
    this.prepared = undefined;
    this.indexedThrough = event.recordSequence;
    this.times = row;
    // An exact position posting also answers balance questions without a second row or event read.
    const movements = new Map<string, string>();
    for (const [positionId, movement] of inventoryEventPositionMovements(event))
      movements.set(inventoryPositionHistoryKey(positionId, movement.measurementsDelta, movement.kind), JSON.stringify(movement));
    if (event.correction || event.historicalRepair) combinePositionHistoryKeys(keys);
    // Keep bounded parallel writes for independent postings from the same event.
    const postings: Promise<void>[] = [];
    for (const key of keys) {
      const id = inventoryOnceDurableObjectId(
        JSON.stringify(['inventory-posting', this.namespaceId, key, event.recordSequence])
      );
      const movementJson = movements.get(key);
      postings.push(
        this.createRow(INVENTORY_ONCE_JOURNAL_POSTING_FAMILY, id, {
          namespaceId: this.namespaceId,
          resourceKey: key,
          recordSequence: event.recordSequence,
          ...(movementJson === undefined ? {} : { movementJson }),
        })
      );
      if (postings.length === 8) {
        await Promise.all(postings);
        postings.length = 0;
      }
    }
    await Promise.all(postings);
  }

  /** Repeated dependency probes in one historical repair often select the same immutable prefix.
   * Retain sequence numbers only. A changed prefix, cursor or page size gets a different key.
   */
  private readonly ranges = new Map<string, readonly number[]>();

  /** Read a bounded union from an already indexed journal cut, including empty ranges. */
  private async postingSequences(query: InventoryOnceJournalPostingQuery): Promise<readonly number[]> {
    const key = query.resourceKeys.length <= 32 ? JSON.stringify(query) : undefined;
    const previous = key && this.ranges.get(key);
    if (previous) return previous;
    const page = await this.documents.readJournalPostings(query);
    const sequences = page.map(/** Keep the ordered sequence and discard any movement payload. */ document => {
      const row = readJournalPosting(document);
      if (row.namespaceId !== this.namespaceId)
        throw new Error('InventoryOnce journal posting belongs to a different stream.');
      return row.recordSequence;
    });
    if (key && key.length <= 4096 && sequences.length <= 256) {
      if (this.ranges.size >= 16) this.ranges.delete(this.ranges.keys().next().value!);
      this.ranges.set(key, sequences);
    }
    return sequences;
  }

  /** Seek ordered postings before decoding payloads, including the cursor witness. */
  private async *sequencePages(
    window: JournalWindow,
    limit: number,
    groups: readonly (readonly string[])[],
    known?: ReadonlySet<number>
  ): AsyncGenerator<readonly number[]> {
    // Fetch the requested window plus the cursor witness. Grow only when filtering is sparse.
    let pageSize = Math.min(JOURNAL_PAGE_SIZE, limit + 1);
    let first = window.first;
    while (window.step === 1 ? first <= window.last : first >= window.last) {
      const sequences: number[] = [];
      if (groups.length) {
        // Each dimension is an ordered union. Intersect scalar sequence numbers before
        // loading payloads, advancing only over the prefix seen by every dimension.
        const pages = await Promise.all(groups.map(
          /** Each posting range can skip directly to the current cursor. */
          resourceKeys => this.postingSequences({
            namespaceId: this.namespaceId, resourceKeys,
            from: Math.min(first, window.last), through: Math.max(first, window.last),
            direction: window.step, limit: pageSize,
          })
        ));
        let boundary = window.last;
        let furthestStart = first;
        let common: Set<number> | undefined;
        for (const page of pages) {
          if (!page.length) return;
          const hits = new Set<number>();
          for (const sequence of page) if (!common || common.has(sequence)) hits.add(sequence);
          common = hits;
          const start = page[0]!;
          const end = page[page.length - 1]!;
          if ((start - furthestStart) * window.step > 0) furthestStart = start;
          // A complete short posting range imposes no limit on the other dimensions.
          if ((!this.documents.fillsPages || page.length === pageSize) && (end - boundary) * window.step < 0) boundary = end;
        }
        for (const hit of common!) sequences.push(hit);
        first = (furthestStart - boundary) * window.step > 0 ? furthestStart : boundary + window.step;
      } else {
        for (
          let sequence = first;
          sequences.length < pageSize &&
          (window.step === 1 ? sequence <= window.last : sequence >= window.last);
          sequence += window.step
        ) {
          sequences.push(sequence);
        }
        first = sequences[sequences.length - 1]! + window.step;
      }
      pageSize = Math.min(JOURNAL_PAGE_SIZE, pageSize * 2);
      // Advance past known postings even when the whole page overlaps earlier queries.
      const unread = known ? sequences.filter(/** Exclude previously hydrated dependencies. */ sequence => !known.has(sequence)) : sequences;
      if (unread.length) yield unread;
    }
  }

  /** Read one requested page of immutable events in posting order. */
  private async readEvents(sequences: readonly number[]): Promise<InventoryCommittedEvent[]> {
    const ids: string[] = [];
    const events: InventoryCommittedEvent[] = new Array(sequences.length);
    for (const [index, sequence] of sequences.entries()) {
      const known = this.recent.get(sequence);
      if (known) events[index] = JSON.parse(known.json) as InventoryCommittedEvent;
      else ids.push(this.eventId(sequence));
    }
    if (ids.length) {
      const rows = await this.documents.readMany(INVENTORY_ONCE_JOURNAL_EVENT_FAMILY, ids);
      let offset = 0;
      for (let index = 0; index < sequences.length; index++)
        if (!events[index]) events[index] = this.published(rows[offset++], sequences[index]!);
    }
    return events;
  }

  /** Query a stable retained-event snapshot using a library-owned cursor and exact match predicate. */
  async query(input: InventoryEventQuery, through: number): Promise<InventoryEventPage> {
    const query = normalizeInventoryEventQuery(input);
    const window = inventoryEventQuerySequenceWindow(query, through);
    const groups: string[][] = [];
    for (const group of inventoryEventQueryResourceKeyGroups(query)) groups.push([...group]);
    if (query.correctsEventIds) {
      const keys: string[] = [];
      for (const id of query.correctsEventIds) keys.push('filter:corrects:' + id);
      groups.push(keys);
    }
    if (query.kinds) {
      const keys: string[] = [];
      for (const kind of query.kinds) keys.push('filter:kind:' + kind);
      groups.push(keys);
    }
    // Intersect open ranges with the published prefix. Keep narrow resource selectors
    // when an annual report spans every day of the stream.
    if (query.occurredFromEpochMs !== undefined || query.occurredThroughEpochMs !== undefined ||
        query.recordedFromEpochMs !== undefined || query.recordedThroughEpochMs !== undefined) {
      const times = await this.timesThrough(window.throughRecordSequence);
      for (const recorded of [false, true]) {
        const start = recorded ? times.recordedStart : times.occurrenceStart;
        const end = recorded ? times.recordedEnd : times.occurrenceBound;
        const from = Math.max(start, (recorded ? query.recordedFromEpochMs : query.occurredFromEpochMs) ?? start);
        const to = Math.min(end, (recorded ? query.recordedThroughEpochMs : query.occurredThroughEpochMs) ?? end);
        if (from > to) return createInventoryEventPage(query, through, [], false);
        if (from <= start && to >= end) continue;
        groups.push(inventoryEventDayKeys(from, to, recorded));
      }
    }
    const matches: InventoryCommittedEvent[] = [];
    for await (const sequences of this.sequencePages(
      {
        first: window.firstRecordSequence,
        last: window.lastRecordSequence,
        step: window.step,
      },
      query.limit,
      groups
    )) {
      for (const event of await this.readEvents(sequences)) {
        if (!inventoryEventMatchesQuery(event, query)) continue;
        if (matches.length === query.limit)
          return createInventoryEventPage(query, through, matches, true);
        matches.push(event);
      }
    }
    return createInventoryEventPage(query, through, matches, false);
  }

  /** A host projection can require the canonical reducer after an indexed preview.
   * The second pass can reuse a small movement page at identical published bounds.
   */
  private movementPage?: {
    /** Item-qualified balance, exclusive cursor and inclusive end. */
    readonly key: string;
    /** Only immutable posting evidence, never a decoded caller-visible movement. */
    readonly rows: readonly JournalPosting[];
  };

  /** Page one exact balance from its postings, hydrating only corrections and repairs. */
  async queryPositionHistory(
    { positionId, afterRecordSequence, throughRecordSequence }: InventoryPositionHistoryQuery,
    published: number,
  ): Promise<InventoryPositionHistoryPage> {
    const through = Math.min(throughRecordSequence ?? published, published);
    const key = JSON.stringify([positionId, afterRecordSequence, through]);
    let postings = this.movementPage?.key === key ? this.movementPage.rows : undefined;
    if (!postings) {
      const rows = afterRecordSequence >= through ? [] : await this.documents.readJournalPostings({
        namespaceId: this.namespaceId, resourceKeys: inventoryPositionHistoryKeys(positionId),
        from: afterRecordSequence + 1, through, direction: 1, limit: POSITION_HISTORY_PAGE_SIZE,
      });
      postings = rows.map(/** Keep the compact evidence for this published range. */ row => readJournalPosting(row));
      let size = key.length;
      for (const row of postings) size += row.resourceKey.length + (row.movementJson?.length ?? 0);
      if (size <= 32768) this.movementPage = { key, rows: postings };
    }
    const edited: number[] = [];
    for (const posting of postings) if (posting.movementJson === undefined) edited.push(posting.recordSequence);
    const events = edited.length === 0 ? [] : await this.readEvents(edited);
    let nextEvent = 0;
    const entries: InventoryPositionHistoryEntry[] = [];
    for (const { recordSequence, movementJson } of postings) {
      entries.push(movementJson === undefined
        ? { recordSequence, event: events[nextEvent++]! }
        : { recordSequence, movement: JSON.parse(movementJson) as InventoryPositionMovement });
    }
    // Ports may return a short page. Only ports promising full pages can omit the final probe.
    const last = postings[postings.length - 1]?.recordSequence;
    return {
      publishedRecordSequence: published, entries,
      ...(last === undefined || last === through || (this.documents.fillsPages && postings.length < POSITION_HISTORY_PAGE_SIZE) ? {} : { nextAfterRecordSequence: last }),
    };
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
    for await (const sequences of this.sequencePages({ first: after + 1, last: through, step: 1 }, limit, [keys], input.knownRecordSequences)) {
      // A resource union has no residual predicate. The posting alone proves another page.
      const remaining = limit - events.length;
      if (remaining) events.push(...await this.readEvents(sequences.length <= remaining ? sequences : sequences.slice(0, remaining)));
      if (sequences.length > remaining)
        return { throughRecordSequence: through, events, nextAfterRecordSequence: events[events.length - 1]!.recordSequence };
    }
    return { throughRecordSequence: through, events };
  }
}

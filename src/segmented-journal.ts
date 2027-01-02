import { extendInventoryOccurrenceBound } from "./stock-age.js";
import {
  inventoryEventPositionMovements,
  combinePositionHistoryKeys,
  inventoryPositionHistoryKeys,
  type InventoryPositionHistoryEntry,
  type InventoryPositionHistoryPage,
  type InventoryPositionHistoryQuery,
  type InventoryPositionMovement,
} from "./position-history.js";
import { inventoryEventWhereaboutsMembership } from "./whereabouts-membership.js";
import { inventoryIntentFingerprint } from "./canonical.js";
import { inventorySha256 } from "./digest.js";
import {
  inventoryEventIntentFingerprint,
  InventoryEventKind,
  type InventoryCommittedEvent,
} from "./events.js";
import {
  snapshotInventoryOwnedValue,
  createInventorySparseRecord,
  setInventorySparseRecordValue,
} from "./sparse-record.js";
import {
  createInventoryEventPage,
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
  type InventoryEventPage,
  type InventoryEventQuery,
  type InventoryEventQuerySequenceWindow,
} from "./event-query.js";

/** Adapter-local journal reads may be synchronous or asynchronous. */
export type InventorySegmentedJournalResult<T> = T | Promise<T>;

/** Canonical flat journal/index projection materialized only for export/proof compatibility. */
export interface InventoryEventJournalMaterialization {
  /** Every retained committed event keyed by event id. */
  readonly events: Readonly<Record<string, InventoryCommittedEvent>>;
  /** Durable sequence -> event id. */
  readonly eventIdsBySequence: Readonly<Record<string, string>>;
  /** Stable operation id -> event id. */
  readonly eventIdByOperationId: Readonly<Record<string, string>>;
  /** Whereabouts lifecycle -> durable sequences touching that cohort. */
  readonly eventSequencesByWhereaboutsId: Readonly<
    Record<string, readonly number[]>
  >;
  /** Retained root event -> current direct correction event. */
  readonly correctionEventIdByCorrectedEventId: Readonly<
    Record<string, string>
  >;
  /** Highest appended durable sequence. */
  readonly lastRecordSequence: number;
}

/** Read-only append journal/index contract suitable for database/native adapters. */
export interface InventorySegmentedEventJournalReader {
  /** Highest committed sequence currently retained. */
  lastRecordSequence(): InventorySegmentedJournalResult<number>;
  /** Authenticated root over every exact committed event. */
  contentRoot(): InventorySegmentedJournalResult<string>;
  /** Read one event by stable event identity. */
  event(eventId: string): InventorySegmentedJournalResult<InventoryCommittedEvent | undefined>;
  /** Read one event by idempotency operation identity. */
  eventByOperation(
    operationId: string
  ): InventorySegmentedJournalResult<InventoryCommittedEvent | undefined>;
  /** Read one event by durable total-order sequence. */
  eventBySequence(
    recordSequence: number
  ): InventorySegmentedJournalResult<InventoryCommittedEvent | undefined>;
  /** Read durable sequences touching one exact whereabouts lifecycle. */
  sequencesForWhereabouts(
    whereaboutsId: string
  ): InventorySegmentedJournalResult<readonly number[]>;
  /** Read the current direct correction event for one retained root event. */
  currentCorrectionFor(
    correctedEventId: string
  ): InventorySegmentedJournalResult<InventoryCommittedEvent | undefined>;
  /** Explicitly materialize the canonical flat journal/index projection for export and proof. */
  materialize(): InventorySegmentedJournalResult<InventoryEventJournalMaterialization>;
}

/** Internal/resource-index query used by scoped historical replay planners. */
export interface InventorySegmentedEventResourceQuery {
  /** Non-empty domain-separated keys from inventoryEventResourceKeys and inventoryEventDependencyIndexKeys. */
  readonly resourceKeys: readonly string[];
  /** Entries already delivered to this dependency traversal at the same journal cut. */
  readonly knownRecordSequences?: ReadonlySet<number>;
  /** Stable pagination cursor. */
  readonly afterRecordSequence?: number;
  /** Maximum events returned; defaults/caps at 1,000. */
  readonly limit?: number;
}

/** Cursor page for the internal resource-indexed historical dependency planner. */
export interface InventorySegmentedResourceEventPage extends InventoryEventPage {
  /** Exclusive durable sequence for the next internal dependency page. */
  readonly nextAfterRecordSequence?: number;
}

/** Optional indexed event-query capability, separate from the canonical event journal. */
export interface InventorySegmentedEventQueryReader {
  /** Query exact retained envelopes/events in durable order using adapter-native indexes. */
  queryEvents(
    input: InventoryEventQuery
  ): InventorySegmentedJournalResult<InventoryEventPage>;
  /**
   * Query the union of exact resource-index rows in durable order.
   * Adapters index both inventoryEventResourceKeys and inventoryEventDependencyIndexKeys for each retained event.
   * Public postings include exact whereabouts cohorts; dependency postings locate assertion envelopes for historical omission.
   * Corrections also retain both key families of their original root; historical omissions retain both families of the omitted assertions.
   */
  queryEventsByResourceKeys(
    input: InventorySegmentedEventResourceQuery
  ): InventorySegmentedJournalResult<InventorySegmentedResourceEventPage>;
}

/** Mutable journal contract used inside one adapter-native publication transaction. */
export interface InventorySegmentedEventJournal
  extends InventorySegmentedEventJournalReader {
  /** Append exactly the next committed event under monotonic durable order. */
  append(
    event: InventoryCommittedEvent
  ): InventorySegmentedJournalResult<void>;
}

/** Inputs for constructing the reference segmented journal. */
export interface CreateInMemoryInventorySegmentedEventJournalInput {
  /** Existing committed events in arbitrary input order. */
  readonly events?: readonly InventoryCommittedEvent[];
}

/** One fully validated active-assertion index mutation. */
interface InventoryPreparedJournalAssertionMutation {
  /** Stable embedded assertion identity. */
  readonly assertionId: string;
  /** Exact public/dependency keys retained for that assertion. */
  readonly resourceKeys: readonly string[];
}

/** Side-effect-free preparation for one append-only journal mutation. */
interface InventoryPreparedJournalAppend {
  /** Defensive retained copy of the event being appended. */
  readonly retained: InventoryCommittedEvent;
  /** Exact whereabouts cohorts touched directly or through correction roots. */
  readonly touchedWhereaboutsIds: readonly string[];
  /** Complete resource-key set for the envelope and embedded evidence. */
  readonly resourceKeys: readonly string[];
  /** Existing assertion rows removed only after every validation passes. */
  readonly omittedAssertions: readonly InventoryPreparedJournalAssertionMutation[];
  /** New assertion rows inserted only after every validation passes. */
  readonly addedAssertions: readonly InventoryPreparedJournalAssertionMutation[];
  /** Top-level and embedded physical event kinds. */
  readonly kinds: readonly InventoryEventKind[];
  /** Precomputed authenticated event-root leaf. */
  readonly leaf: InventoryJournalRootLeaf;
}

/** One direction-aware pointer into sorted resource-sequence postings. */
interface InventoryResourcePostingCursor {
  /** Immutable ascending record sequences for one indexed resource key. */
  readonly rows: readonly number[];
  /** Index of this cursor's next unconsumed sequence. */
  index: number;
}

/** Reference append-only indexed event journal. */
export class InMemoryInventorySegmentedEventJournal
  implements InventorySegmentedEventJournal, InventorySegmentedEventQueryReader
{
  /** Event rows keyed by exact event identity. */
  private readonly eventsById = new Map<string, InventoryCommittedEvent>();
  /** Durable sequence -> event id. */
  private readonly eventIdBySequence = new Map<number, string>();
  /** Stable operation id -> event id. */
  private readonly eventIdByOperation = new Map<string, string>();
  /** Whereabouts lifecycle -> ordered durable sequences. */
  private readonly sequencesByWhereabouts = new Map<string, number[]>();
  /** Root event -> current direct correction event id. */
  private readonly correctionByRootEvent = new Map<string, string>();
  /** Resource identity -> ordered durable sequences touching that resource. */
  private readonly sequencesByResourceKey = new Map<string, number[]>();
  /** Top-level/embedded assertion kind -> ordered durable envelope sequences. */
  private readonly sequencesByKind = new Map<InventoryEventKind, number[]>();
  /** Compact movements of queried events, so an event with many positions is expanded once. */
  private readonly movementsByEvent = new WeakMap<InventoryCommittedEvent, ReadonlyMap<string, InventoryPositionMovement>>();
  /** Corrected retained root -> every correction sequence. */
  private readonly sequencesByCorrectionRoot = new Map<string, number[]>();
  /** Active embedded assertion -> its public/dependency resource index keys. */
  private readonly resourceKeysByAssertionId = new Map<
    string,
    readonly string[]
  >();
  /** Span of all retained physical times, including embedded facts. */
  private readonly occurredRange = { first: Infinity, last: -Infinity };
  /** Span of durable record times, which need not increase on a new writer. */
  private readonly recordedRange = { first: Infinity, last: -Infinity };
  /** Highest appended sequence. */
  private lastSequence = 0;
  /** Upper physical time bound for each contiguous prefix, including the empty prefix. */
  private readonly occurrenceBounds: number[] = [Number.MIN_SAFE_INTEGER];
  /** Order-independent primary 256-bit event aggregate. */
  private primaryRootSum = 0n;
  /** Independent secondary 256-bit event aggregate. */
  private secondaryRootSum = 0n;

  /** Build one indexed journal from already-committed events. */
  constructor(input: CreateInMemoryInventorySegmentedEventJournalInput = {}) {
    const events = [...(input.events ?? [])];
    events.sort(
      /** Rebuild in durable order regardless of input order. */
      (left, right) => left.recordSequence - right.recordSequence
    );
    for (const event of events) this.append(event);
  }

  /** Return the highest committed sequence. */
  lastRecordSequence(): number {
    return this.lastSequence;
  }

  /** Read the time bound at the requested cut even when newer facts have been appended. */
  occurrenceBoundThrough(sequence: number): number | undefined {
    return this.occurrenceBounds[sequence];
  }

  /** Return one constant-size authenticated root over exact retained events. */
  contentRoot(): string {
    return inventorySha256(
      inventoryIntentFingerprint([
        "inventory-event-segment-root-v1",
        this.eventsById.size,
        this.lastSequence,
        inventoryJournalRootHex(this.primaryRootSum),
        inventoryJournalRootHex(this.secondaryRootSum),
      ])
    );
  }

  /** Read one exact retained event. */
  event(eventId: string): InventoryCommittedEvent | undefined {
    return this.eventsById.get(eventId);
  }

  /** Read one exact event through its operation/idempotency index. */
  eventByOperation(operationId: string): InventoryCommittedEvent | undefined {
    const eventId = this.eventIdByOperation.get(operationId);
    return eventId === undefined ? undefined : this.event(eventId);
  }

  /** Read one exact event through durable total order. */
  eventBySequence(recordSequence: number): InventoryCommittedEvent | undefined {
    const eventId = this.eventIdBySequence.get(recordSequence);
    return eventId === undefined ? undefined : this.event(eventId);
  }

  /** Read immutable lifecycle sequence evidence for one whereabouts cohort. */
  sequencesForWhereabouts(whereaboutsId: string): readonly number[] {
    return [...(this.sequencesByWhereabouts.get(whereaboutsId) ?? [])];
  }

  /** Read the current direct correction event for one retained root event. */
  currentCorrectionFor(
    correctedEventId: string
  ): InventoryCommittedEvent | undefined {
    const eventId = this.correctionByRootEvent.get(correctedEventId);
    return eventId === undefined ? undefined : this.event(eventId);
  }

  /** Query one indexed durable page without materializing the complete journal. */
  queryEvents(input: InventoryEventQuery): InventoryEventPage {
    const query = normalizeInventoryEventQuery(input);
    const window = inventoryEventQuerySequenceWindow(query, this.lastSequence);
    // An empty sequence window must not admit a posting outside the captured cursor cut.
    if ((window.lastRecordSequence - window.firstRecordSequence) * window.step < 0) {
      return createInventoryEventPage(query, this.lastSequence, [], false);
    }
    /** Each conjunctive filter owns an ordered union of already retained posting lists. */
    const candidateGroups: (readonly number[])[][] = [];
    const groups = [...inventoryEventQueryResourceKeyGroups(query)];
    for (const recorded of [false, true]) {
      const from = recorded ? query.recordedFromEpochMs : query.occurredFromEpochMs;
      const through = recorded ? query.recordedThroughEpochMs : query.occurredThroughEpochMs;
      if (from === undefined && through === undefined) continue;
      const range = recorded ? this.recordedRange : this.occurredRange;
      const keys = inventoryEventDayKeys(Math.max(range.first, from ?? range.first), Math.min(range.last, through ?? range.last), recorded);
      groups.push(new Set(keys));
    }
    for (const resourceKeys of groups) {
      /** Alternative keys in one public dimension share this candidate group. */
      const postings: (readonly number[])[] = [];
      for (const key of resourceKeys) {
        /** The append-only list is already in durable order. */
        const rows = this.sequencesByResourceKey.get(key);
        if (rows !== undefined) postings.push(rows);
      }
      candidateGroups.push(postings);
    }
    if (query.kinds !== undefined) {
      /** Top-level and embedded kinds retain their existing OR semantics. */
      const postings: (readonly number[])[] = [];
      for (const kind of query.kinds) {
        /** Only kinds present in this journal contribute candidates. */
        const rows = this.sequencesByKind.get(kind);
        if (rows !== undefined) postings.push(rows);
      }
      candidateGroups.push(postings);
    }
    if (query.correctsEventIds !== undefined) {
      /** Correction roots form one alternative group without broad journal enumeration. */
      const postings: (readonly number[])[] = [];
      for (const correctedEventId of query.correctsEventIds) {
        /** Every retained correction sequence remains available at historical cuts. */
        const rows = this.sequencesByCorrectionRoot.get(correctedEventId);
        if (rows !== undefined) postings.push(rows);
      }
      candidateGroups.push(postings);
    }
    /** Undefined means the query has no indexable filter and uses the sequence window directly. */
    let selectedPostings: readonly (readonly number[])[] | undefined;
    /** Posting counts within the cursor window choose the smallest available candidate union. */
    let selectedCount = Infinity;
    /** Ascending bounds permit the same binary seeks for either traversal direction. */
    const lowerSequence = Math.min(window.firstRecordSequence, window.lastRecordSequence);
    /** The upper endpoint stays inside the first page's captured journal cut. */
    const upperSequence = Math.max(window.firstRecordSequence, window.lastRecordSequence);
    for (const postings of candidateGroups) {
      /** Duplicate hits across alternatives may overestimate work but never omit a match. */
      let count = 0;
      for (const rows of postings) {
        count += inventoryJournalPostingLowerBound(rows, upperSequence + 1) -
          inventoryJournalPostingLowerBound(rows, lowerSequence);
      }
      if (count < selectedCount) {
        selectedPostings = postings;
        selectedCount = count;
      }
      if (count === 0) break;
    }

    const events: InventoryCommittedEvent[] = [];
    let hasMore = false;
    /** Visit one in-window candidate; true means one further match filled the page. */
    const visit = (sequence: number): boolean => {
      const eventId = this.eventIdBySequence.get(sequence);
      const event = eventId === undefined ? undefined : this.eventsById.get(eventId);
      if (event === undefined || event.recordSequence !== sequence) {
        throw new Error(
          `Segmented event-query index disagrees at recordSequence ${sequence}.`
        );
      }
      if (!inventoryEventMatchesQuery(event, query)) return false;
      if (events.length === query.limit) {
        hasMore = true;
        return true;
      }
      events.push(event);
      return false;
    };

    if (selectedPostings === undefined) {
      for (
        let sequence = window.firstRecordSequence;
        window.step === 1
          ? sequence <= window.lastRecordSequence
          : sequence >= window.lastRecordSequence;
        sequence += window.step
      ) {
        if (visit(sequence)) break;
      }
    } else {
      /** The smallest in-window union leads the ordered intersection. */
      const sequences = inventoryJournalPostingSequences({
        /** Retain the selected group without materializing its union. */
        postings: selectedPostings,
        /** Preserve direction, explicit bounds and the captured continuation head. */
        window,
      });
      /** Each other dimension retains one current union value and advances only toward the next possible match. */
      const otherGroups: InventoryJournalPostingIntersectionCursor[] = [];
      for (const postings of candidateGroups) {
        if (postings === selectedPostings) continue;
        otherGroups.push({
          /** Alternative postings merge lazily in the same durable direction. */
          sequences: inventoryJournalPostingSequences({
            /** Preserve the dimension's OR semantics without scanning each list for every candidate. */
            postings,
            /** All conjunctive groups share the first page's captured sequence window. */
            window,
          }),
          /** Delay heap initialization until the selected group has an actual candidate. */
          current: undefined,
        });
      }
      /** A nonterminal result identifies the next candidate in the selected union. */
      let candidate = sequences.next();
      intersection: while (!candidate.done) {
        /** Only a sequence present in every dimension may acquire an event body. */
        const sequence = candidate.value;
        for (const group of otherGroups) {
          if (group.current === undefined) group.current = group.sequences.next();
          if (!group.current.done && (group.current.value - sequence) * window.step < 0) {
            group.current = group.sequences.next(sequence);
          }
          if (group.current.done) break intersection;
          if (group.current.value !== sequence) {
            // This group's next value is ahead: skip the selected union directly to that possible match.
            candidate = sequences.next(group.current.value);
            continue intersection;
          }
        }
        if (visit(sequence)) break;
        candidate = sequences.next();
      }
    }
    return createInventoryEventPage(
      query,
      this.lastSequence,
      events,
      hasMore
    );
  }

  /** Query exact resource-index rows for a dependency-closure planner. */
  queryEventsByResourceKeys(
    input: InventorySegmentedEventResourceQuery
  ): InventorySegmentedResourceEventPage {
    if (input.resourceKeys.length === 0) {
      throw new Error("Resource event query needs at least one resource key.");
    }
    const limit = input.limit ?? 1_000;
    if (!Number.isSafeInteger(limit) || limit <= 0 || limit > 1_000) {
      throw new Error(
        "Resource event query limit must be a positive safe integer at most 1,000."
      );
    }
    const after = input.afterRecordSequence ?? 0;
    if (!Number.isSafeInteger(after) || after < 0) {
      throw new Error(
        "Resource event query afterRecordSequence must be a non-negative safe integer."
      );
    }
    /** Share the same bounded sorted merge used by public event-query cursors. */
    const postings: (readonly number[])[] = [];
    for (const key of new Set(input.resourceKeys)) {
      if (key.length === 0) {
        throw new Error("Resource event query key must not be empty.");
      }
      /** Retained resource postings are already in durable order. */
      const rows = this.sequencesByResourceKey.get(key);
      if (rows !== undefined) postings.push(rows);
    }
    /** One extra distinct result determines whether a resource continuation exists. */
    const ordered: number[] = [];
    for (const sequence of inventoryJournalPostingSequences({
      /** Resource queries select the union of their exact keys. */
      postings,
      /** Keep the existing forward-only resource cursor and current journal cut. */
      window: {
        /** Resource pages expose the same head used by their scoped reader. */
        throughRecordSequence: this.lastSequence,
        /** Exclude every previously returned durable sequence. */
        firstRecordSequence: after + 1,
        /** Never read beyond the journal's published head. */
        lastRecordSequence: this.lastSequence,
        /** Internal resource queries retain ascending durable order. */
        step: 1,
      },
    })) {
      if (input.knownRecordSequences?.has(sequence)) continue;
      ordered.push(sequence);
      if (ordered.length > limit) break;
    }
    const events: InventoryCommittedEvent[] = [];
    for (const sequence of ordered.slice(0, limit)) {
      const eventId = this.eventIdBySequence.get(sequence);
      const event = eventId === undefined ? undefined : this.eventsById.get(eventId);
      if (event === undefined || event.recordSequence !== sequence) {
        throw new Error(
          `Segmented resource index disagrees at recordSequence ${sequence}.`
        );
      }
      events.push(event);
    }
    return {
      throughRecordSequence: this.lastSequence,
      events,
      ...(ordered.length > limit && events.length !== 0
        ? {
            nextAfterRecordSequence:
              events[events.length - 1]!.recordSequence,
          }
        : {}),
    };
  }

  /** Read compact movements from the same posting list as historical replay. */
  queryPositionHistory({
    positionId, afterRecordSequence, throughRecordSequence = this.lastSequence,
  }: InventoryPositionHistoryQuery): InventoryPositionHistoryPage {
    const page = this.queryEventsByResourceKeys({
      resourceKeys: inventoryPositionHistoryKeys(positionId), afterRecordSequence,
    });
    const entries: InventoryPositionHistoryEntry[] = [];
    for (const event of page.events) {
      const { recordSequence } = event;
      if (recordSequence > throughRecordSequence) return { publishedRecordSequence: this.lastSequence, entries };
      let movements = this.movementsByEvent.get(event);
      if (movements === undefined) this.movementsByEvent.set(event, movements = inventoryEventPositionMovements(event));
      const movement = movements.get(positionId);
      entries.push(movement === undefined ? { recordSequence, event } : { recordSequence, movement });
    }
    return {
      publishedRecordSequence: this.lastSequence, entries,
      ...(page.nextAfterRecordSequence === undefined ? {} : { nextAfterRecordSequence: page.nextAfterRecordSequence }),
    };
  }

  /** Validate every append invariant without mutating journal rows or indexes. */
  validateAppend(event: InventoryCommittedEvent): void {
    this.prepareAppend(event);
  }

  /** Append one exact committed event and update only its touched indexes/root leaves. */
  append(event: InventoryCommittedEvent): void {
    // Establish ownership once on append. Admitted immutable graphs pass through unchanged.
    const prepared = this.prepareAppend(snapshotInventoryOwnedValue(event));
    const retained = prepared.retained;
    const correction = retained.correction;

    for (const key of prepared.resourceKeys) {
      appendJournalSequence(
        this.sequencesByResourceKey,
        key,
        retained.recordSequence
      );
    }
    for (const kind of prepared.kinds) {
      appendJournalSequence(
        this.sequencesByKind,
        kind,
        retained.recordSequence
      );
    }
    if (correction !== undefined) {
      appendJournalSequence(
        this.sequencesByCorrectionRoot,
        correction.correctsEventId,
        retained.recordSequence
      );
    }
    for (const omitted of prepared.omittedAssertions) {
      this.resourceKeysByAssertionId.delete(omitted.assertionId);
    }
    for (const added of prepared.addedAssertions) {
      this.resourceKeysByAssertionId.set(
        added.assertionId,
        added.resourceKeys
      );
    }

    this.eventsById.set(retained.eventId, retained);
    this.eventIdBySequence.set(retained.recordSequence, retained.eventId);
    this.eventIdByOperation.set(retained.operationId, retained.eventId);
    for (const whereaboutsId of prepared.touchedWhereaboutsIds) {
      const sequences = this.sequencesByWhereabouts.get(whereaboutsId) ?? [];
      sequences.push(retained.recordSequence);
      this.sequencesByWhereabouts.set(whereaboutsId, sequences);
    }
    if (correction !== undefined) {
      this.correctionByRootEvent.set(
        correction.correctsEventId,
        retained.eventId
      );
    }
    this.primaryRootSum = inventoryNormalizeJournalRootSum(
      this.primaryRootSum + prepared.leaf.primary
    );
    this.secondaryRootSum = inventoryNormalizeJournalRootSum(
      this.secondaryRootSum + prepared.leaf.secondary
    );
    this.occurrenceBounds.push(extendInventoryOccurrenceBound(this.occurrenceBounds[this.lastSequence]!, retained));
    this.occurredRange.last = this.occurrenceBounds[retained.recordSequence]!;
    this.occurredRange.first = Math.min(this.occurredRange.first, retained.occurredAtEpochMs,
      retained.correctionReplacement?.occurredAtEpochMs ?? Infinity);
    for (const assertion of retained.historicalRepair?.assertions ?? [])
      this.occurredRange.first = Math.min(this.occurredRange.first, assertion.event.occurredAtEpochMs);
    this.recordedRange.first = Math.min(this.recordedRange.first, retained.recordedAtEpochMs);
    this.recordedRange.last = Math.max(this.recordedRange.last, retained.recordedAtEpochMs);
    this.lastSequence = retained.recordSequence;
  }

  /** Compute every fallible append decision before any journal mutation occurs. */
  private prepareAppend(
    retained: InventoryCommittedEvent
  ): InventoryPreparedJournalAppend {
    if (
      !Number.isSafeInteger(retained.recordSequence) ||
      retained.recordSequence <= 0
    ) {
      throw new Error(
        "Segmented journal recordSequence must be a positive safe integer."
      );
    }
    if (retained.recordSequence !== this.lastSequence + 1) {
      throw new Error(
        `Segmented journal expected recordSequence ${this.lastSequence + 1}, not ${retained.recordSequence}.`
      );
    }
    if (this.eventsById.has(retained.eventId)) {
      throw new Error(
        `Segmented journal eventId '${retained.eventId}' already exists.`
      );
    }
    if (this.eventIdByOperation.has(retained.operationId)) {
      throw new Error(
        `Segmented journal operationId '${retained.operationId}' already exists.`
      );
    }

    /** The retained ordinary root also contributes its direct cohort evidence. */
    let correctedRoot: InventoryCommittedEvent | undefined;
    const resourceKeys = new Set([
      "identity:event:" + retained.eventId,
      ...inventoryEventTimeKeys(retained.recordedAtEpochMs, true),
      ...inventoryEventResourceKeys(retained),
      ...inventoryEventDependencyIndexKeys(retained),
    ]);
    const correction = retained.correction;
    if (correction !== undefined) {
      const corrected = this.eventsById.get(correction.correctsEventId);
      correctedRoot = corrected;
      if (corrected === undefined) {
        throw new Error(
          `Segmented journal correction target '${correction.correctsEventId}' does not exist.`
        );
      }
      if (corrected.kind === InventoryEventKind.Correction) {
        throw new Error(
          "Segmented journal correction must name the retained root event."
        );
      }
      const currentCorrection = this.correctionByRootEvent.get(
        correction.correctsEventId
      );
      if (currentCorrection === undefined) {
        if (correction.supersedesCorrectionEventId !== undefined) {
          throw new Error(
            "First segmented journal correction cannot supersede a missing correction."
          );
        }
      } else if (
        correction.supersedesCorrectionEventId !== currentCorrection
      ) {
        throw new Error(
          `Segmented journal correction must supersede '${currentCorrection}'.`
        );
      }
      // The superseding edit must also invalidate its predecessor in the old reporting window.
      const prior = currentCorrection === undefined ? undefined : this.eventsById.get(currentCorrection);
      if (prior?.correctionReplacement)
        for (const key of inventoryEventTimeKeys(prior.correctionReplacement.occurredAtEpochMs)) resourceKeys.add(key);
      for (const key of [
        ...inventoryEventResourceKeys(corrected),
        ...inventoryEventDependencyIndexKeys(corrected),
      ]) {
        resourceKeys.add(key);
      }
    }

    const omittedAssertions: InventoryPreparedJournalAssertionMutation[] = [];
    const addedAssertions: InventoryPreparedJournalAssertionMutation[] = [];
    const repair = retained.historicalRepair;
    if (repair !== undefined) {
      const omittedIds = new Set<string>();
      for (const assertionId of repair.omittedAssertionIds) {
        if (omittedIds.has(assertionId)) {
          throw new Error(
            `Segmented journal historical repair repeats omitted assertion '${assertionId}'.`
          );
        }
        omittedIds.add(assertionId);
        const earlierKeys = this.resourceKeysByAssertionId.get(assertionId);
        if (earlierKeys === undefined) {
          throw new Error(
            `Segmented journal historical repair omits unknown assertion '${assertionId}'.`
          );
        }
        omittedAssertions.push({
          assertionId,
          resourceKeys: earlierKeys,
        });
        for (const key of earlierKeys) resourceKeys.add(key);
      }

      const addedIds = new Set<string>();
      for (const assertion of repair.assertions) {
        if (
          addedIds.has(assertion.assertionId) ||
          (this.resourceKeysByAssertionId.has(assertion.assertionId) &&
            !omittedIds.has(assertion.assertionId))
        ) {
          throw new Error(
            `Segmented journal historical assertion '${assertion.assertionId}' already exists.`
          );
        }
        addedIds.add(assertion.assertionId);
        const assertionKeys = [
          ...new Set([
            ...inventoryEventResourceKeys(assertion.event),
            ...inventoryEventDependencyIndexKeys(assertion.event),
          ]),
        ].sort();
        addedAssertions.push({
          assertionId: assertion.assertionId,
          resourceKeys: assertionKeys,
        });
        for (const key of assertionKeys) resourceKeys.add(key);
      }
    }

    for (const key of inventoryDisplacedEventKeys({
      event: retained, occurrenceBound: this.occurrenceBounds[this.lastSequence]!,
      ...(correctedRoot === undefined ? {} : {
        root: { event: correctedRoot, occurrenceBound: this.occurrenceBounds[correctedRoot.recordSequence - 1]! },
      }),
    })) resourceKeys.add(key);

    if (retained.correction || retained.historicalRepair) combinePositionHistoryKeys(resourceKeys);
    const kinds = inventoryEventEffectiveKinds(retained);
    return {
      retained,
      touchedWhereaboutsIds: inventoryEventWhereaboutsMembership(retained, correctedRoot),
      resourceKeys: [...resourceKeys].sort(),
      omittedAssertions,
      addedAssertions,
      kinds,
      leaf: inventoryJournalEventLeaf(retained),
    };
  }

  /** Materialize the canonical flat event/index projection on explicit request only. */
  materialize(): InventoryEventJournalMaterialization {
    const events = createInventorySparseRecord<InventoryCommittedEvent>();
    const eventIdsBySequence = createInventorySparseRecord<string>();
    const eventIdByOperationId = createInventorySparseRecord<string>();
    const eventSequencesByWhereaboutsId =
      createInventorySparseRecord<readonly number[]>();
    const correctionEventIdByCorrectedEventId =
      createInventorySparseRecord<string>();

    const eventIds = [...this.eventsById.keys()];
    eventIds.sort();
    for (const eventId of eventIds) {
      const event = this.eventsById.get(eventId);
      if (event !== undefined) {
        setInventorySparseRecordValue(
          events,
          eventId,
          event
        );
      }
    }
    for (let sequence = 1; sequence <= this.lastSequence; sequence += 1) {
      const eventId = this.eventIdBySequence.get(sequence);
      if (eventId !== undefined) {
        setInventorySparseRecordValue(
          eventIdsBySequence,
          String(sequence),
          eventId
        );
      }
    }
    const operationIds = [...this.eventIdByOperation.keys()];
    operationIds.sort();
    for (const operationId of operationIds) {
      const eventId = this.eventIdByOperation.get(operationId);
      if (eventId !== undefined) {
        setInventorySparseRecordValue(
          eventIdByOperationId,
          operationId,
          eventId
        );
      }
    }
    const whereaboutsIds = [...this.sequencesByWhereabouts.keys()];
    whereaboutsIds.sort();
    for (const whereaboutsId of whereaboutsIds) {
      setInventorySparseRecordValue(
        eventSequencesByWhereaboutsId,
        whereaboutsId,
        [...(this.sequencesByWhereabouts.get(whereaboutsId) ?? [])]
      );
    }
    const correctedEventIds = [...this.correctionByRootEvent.keys()];
    correctedEventIds.sort();
    for (const correctedEventId of correctedEventIds) {
      const correctionEventId = this.correctionByRootEvent.get(
        correctedEventId
      );
      if (correctionEventId !== undefined) {
        setInventorySparseRecordValue(
          correctionEventIdByCorrectedEventId,
          correctedEventId,
          correctionEventId
        );
      }
    }

    return {
      events,
      eventIdsBySequence,
      eventIdByOperationId,
      eventSequencesByWhereaboutsId,
      correctionEventIdByCorrectedEventId,
      lastRecordSequence: this.lastSequence,
    };
  }
}

/** Create the reference segmented event journal. */
export function createInMemoryInventorySegmentedEventJournal(
  input: CreateInMemoryInventorySegmentedEventJournalInput = {}
): InMemoryInventorySegmentedEventJournal {
  return new InMemoryInventorySegmentedEventJournal(input);
}

/** Append one monotonically increasing sequence to an index row. */
function appendJournalSequence<Key>(
  index: Map<Key, number[]>,
  key: Key,
  sequence: number
): void {
  const sequences = index.get(key) ?? [];
  sequences.push(sequence);
  index.set(key, sequences);
}

/** Seek the first retained sequence at or above one page boundary. */
function inventoryJournalPostingLowerBound(rows: readonly number[], sequence: number): number {
  /** The candidate interval is half-open over one dense append-only posting list. */
  let low = 0;
  /** Every midpoint below this bound addresses an existing retained sequence. */
  let high = rows.length;
  while (low < high) {
    /** Halve the remaining sorted interval without reading its skipped prefix. */
    const middle = Math.floor((low + high) / 2);
    // Journal append creates dense arrays, and this midpoint is strictly below rows.length.
    if (rows[middle]! < sequence) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Existing sorted postings and one captured durable-order page window. */
interface InventoryJournalPostingTraversalInput {
  /** Alternative lists whose distinct union supplies candidate events. */
  readonly postings: readonly (readonly number[])[];
  /** Stable cursor bounds and traversal direction for this page. */
  readonly window: InventoryEventQuerySequenceWindow;
}

/** One conjunctive dimension's lazy union and last yielded durable sequence. */
interface InventoryJournalPostingIntersectionCursor {
  /** Resuming with a sequence skips the union toward that value in the captured direction. */
  readonly sequences: Generator<number, void, number | undefined>;
  /** Undefined means unstarted; done means this dimension cannot supply another intersection. */
  current: IteratorResult<number, void> | undefined;
}

/** Merge a bounded posting window; a resumed sequence seeks directly toward the next possible intersection. */
function* inventoryJournalPostingSequences({
  postings, window,
}: InventoryJournalPostingTraversalInput): Generator<number, void, number | undefined> {
  if ((window.lastRecordSequence - window.firstRecordSequence) * window.step < 0) return;
  /** At most one bounded cursor per posting; the root is next in the requested direction. */
  const heap: InventoryResourcePostingCursor[] = [];
  for (const rows of postings) {
    /** Descending traversal starts immediately below the first value greater than its boundary. */
    const index = window.step === 1
      ? inventoryJournalPostingLowerBound(rows, window.firstRecordSequence)
      : inventoryJournalPostingLowerBound(rows, window.firstRecordSequence + 1) - 1;
    if (index < 0 || index >= rows.length) continue;
    // All cursor indices are checked against dense retained lists before entering the dense heap.
    /** First candidate in this posting at the requested page boundary. */
    const sequence = rows[index]!;
    if ((sequence - window.lastRecordSequence) * window.step > 0) continue;
    /** Mutable pointer advances without changing the immutable posting itself. */
    const cursor: InventoryResourcePostingCursor = {
      /** Retain the original sorted sequence list. */
      rows,
      /** Begin at the binary-seek result rather than its retained prefix. */
      index,
    };
    /** Insert this cursor by the next sequence in the selected direction. */
    let position = heap.length;
    while (position > 0) {
      /** Every parent slot precedes the new dense heap slot. */
      const parent = Math.floor((position - 1) / 2);
      /** An admitted parent always addresses an existing posting element. */
      const parentCursor = heap[parent]!;
      if ((parentCursor.rows[parentCursor.index]! - sequence) * window.step <= 0) break;
      heap[position] = parentCursor;
      position = parent;
    }
    heap[position] = cursor;
  }
  /** Overlapping alternative postings must return each durable event only once. */
  let previous: number | undefined;
  /** An intersecting union can skip earlier entries without enumerating its gaps. */
  let seekSequence: number | undefined;
  while (heap.length > 0) {
    /** The dense nonempty heap exposes its next bounded posting cursor. */
    const first = heap[0]!;
    /** This cursor was admitted only after its index and window bounds were checked. */
    const sequence = first.rows[first.index]!;
    if ((seekSequence === undefined || (sequence - seekSequence) * window.step >= 0) &&
        sequence !== previous) {
      previous = sequence;
      seekSequence = yield sequence;
    }
    /** Advance beside the current posting before seeking across a genuinely skipped retained range. */
    let nextIndex = first.index + window.step;
    if (seekSequence !== undefined && (seekSequence - sequence) * window.step > 1 &&
        nextIndex >= 0 && nextIndex < first.rows.length &&
        (first.rows[nextIndex]! - seekSequence) * window.step < 0) {
      nextIndex = window.step === 1
        ? inventoryJournalPostingLowerBound(first.rows, seekSequence)
        : inventoryJournalPostingLowerBound(first.rows, seekSequence + 1) - 1;
    }
    /** Replace the consumed root with its successor or the last remaining cursor. */
    let nextCursor: InventoryResourcePostingCursor;
    if (nextIndex >= 0 && nextIndex < first.rows.length &&
        (first.rows[nextIndex]! - window.lastRecordSequence) * window.step <= 0) {
      first.index = nextIndex;
      nextCursor = first;
    } else {
      // The loop's nonempty heap guarantees that pop returns its last admitted cursor.
      nextCursor = heap.pop()!;
      if (heap.length === 0) break;
    }
    /** Restore heap order without sorting or copying the retained sequence union. */
    let position = 0;
    while (2 * position + 1 < heap.length) {
      /** The loop condition establishes a real left child. */
      const left = 2 * position + 1;
      /** A right child exists only below the current dense heap length. */
      const right = left + 1;
      /** Choose the earlier child in the requested traversal direction. */
      let selected = left;
      if (right < heap.length &&
          (heap[right]!.rows[heap[right]!.index]! - heap[left]!.rows[heap[left]!.index]!) * window.step < 0) {
        selected = right;
      }
      if ((nextCursor.rows[nextCursor.index]! - heap[selected]!.rows[heap[selected]!.index]!) * window.step <= 0) break;
      heap[position] = heap[selected]!;
      position = selected;
    }
    heap[position] = nextCursor;
  }
}

/** 256-bit modular field used by the order-independent event segment root. */
const inventoryJournalRootModulus = 1n << 256n;

/** Two independent authenticated leaf contributions for one retained journal event. */
interface InventoryJournalRootLeaf {
  /** Primary 256-bit modular contribution. */
  readonly primary: bigint;
  /** Independent secondary 256-bit modular contribution. */
  readonly secondary: bigint;
}

/** Bind one exact committed event to two independent leaf hashes. */
function inventoryJournalEventLeaf(
  event: InventoryCommittedEvent
): InventoryJournalRootLeaf {
  const eventFingerprint = inventoryEventIntentFingerprint(event);
  const common = [
    event.eventId,
    event.operationId,
    event.recordSequence,
    event.recordedAtEpochMs,
    eventFingerprint,
  ] as const;
  return {
    primary: BigInt(
      "0x" +
        inventorySha256(
          inventoryIntentFingerprint([
            "inventory-event-segment-leaf-primary-v1",
            common,
          ])
        )
    ),
    secondary: BigInt(
      "0x" +
        inventorySha256(
          inventoryIntentFingerprint([
            "inventory-event-segment-leaf-secondary-v1",
            common,
          ])
        )
    ),
  };
}

/** Normalize one signed journal aggregate into the canonical unsigned 256-bit domain. */
function inventoryNormalizeJournalRootSum(value: bigint): bigint {
  const normalized = value % inventoryJournalRootModulus;
  return normalized < 0n
    ? normalized + inventoryJournalRootModulus
    : normalized;
}

/** Encode one journal aggregate as exactly 64 lower-case hexadecimal digits. */
function inventoryJournalRootHex(value: bigint): string {
  return value.toString(16).padStart(64, "0");
}

import type { InventoryCommittedEvent } from '../index.js';
import type { InventoryOnceAtomicDocument, InventoryOncePublicationDocumentPort } from './document-port.js';
import { inventoryOnceDurableDigest, inventoryOnceDurableObjectId } from './immutable-blob-store.js';
import { INVENTORY_ONCE_HEAD_CLASS, InventoryOnceFenceKind } from './publication-documents.js';

/** Portable immutable world-delta document family. */
export const INVENTORY_ONCE_WORLD_DELTA_FAMILY = 'world-delta';

/** Retained payload and digests of the original native world-delta encoding. */
export interface InventoryOnceWorldDeltaDocument {
  /** Namespace shared by the head and delta chain. */
  readonly namespaceId: string;
  /** Frozen operation retry identity. */
  readonly operationId: string;
  /** Intent frozen by the authority for this operation. */
  readonly intentFingerprint: string;
  /** Previous immutable delta within this published checkpoint. */
  readonly previousDeltaId: string;
  /** Revision on which the planner operated. */
  readonly baseRevision: number;
  /** Exact revision selected when this native append commits. */
  readonly nextRevision: number;
  /** Original authority time used for replay. */
  readonly recordedAtEpochMs: number;
  /** Canonical accepted event, or literal JSON null. */
  readonly eventJson: string;
  /** Digest of the exact retained event JSON. */
  readonly eventSha256: string;
  /** Count-book delta, or literal JSON null. */
  readonly countDeltaJson: string;
  /** Digest of the exact retained count delta JSON. */
  readonly countDeltaSha256: string;
  /** Reservation-book delta, or literal JSON null. */
  readonly reservationDeltaJson: string;
  /** Digest of the exact retained reservation delta JSON. */
  readonly reservationDeltaSha256: string;
  /** Exact state plan for bounded repair of the published revision. */
  readonly stateChangesJson: string;
  /** Digest of the exact retained state plan JSON. */
  readonly stateChangesSha256: string;
}

/** Frozen operation data needed to produce a native append; no costing or planner policy. */
export interface InventoryOnceWorldDeltaStageInput {
  /** Frozen operation retry identity. */
  readonly operationId: string;
  /** Intent frozen by the authority for this operation. */
  readonly intentFingerprint: string;
  /** Previous immutable delta within this published checkpoint. */
  readonly previousDeltaId: string;
  /** Revision on which the planner operated. */
  readonly baseRevision: number;
  /** Exact revision selected when this native append commits. */
  readonly nextRevision: number;
  /** Original authority time used for replay. */
  readonly recordedAtEpochMs: number;
  /** Selected event; eventless plans use the staged fence path. */
  readonly event?: InventoryCommittedEvent | undefined;
  /** Already accepted count-book changes. */
  readonly countDelta?: object | undefined;
  /** Already accepted reservation-book changes. */
  readonly reservationDelta?: object | undefined;
  /** Already accepted state repair plan. */
  readonly statePlan: object;
}

/** Published head fields compared by the unfenced native append. */
export interface InventoryOnceAppendHead {
  /** Number of committed events before the append. */
  readonly recordSequence: number;
  /** Published revision before the append. */
  readonly revision: number;
  /** Base world commitment when the planner selected its work. */
  readonly worldRoot: string;
  /** Generation of the last exclusive claimant, including an already released claimant. */
  readonly fenceEpoch: number;
  /** Exact previously published delta chain tip. */
  readonly worldDeltaHeadId: string;
  /** Number of retained deltas since the checkpoint. */
  readonly worldDeltaCount: number;
}

/** Own deterministic world-delta rows and their native pointer update in the document protocol. */
export class InventoryOnceWorldDeltaDocuments {
  /** One selected row can be shared between journal and state repair. */
  private cachedDelta: {
    /** Identity of the last verified immutable row. */
    readonly id: string;
    /** Evidence retained for the second repair pass. */
    readonly value: InventoryOnceWorldDeltaDocument;
  } | undefined;

  /** Bind a namespace, singleton head, and selected durable row codec. */
  constructor(
    /** Atomic document persistence. */
    private readonly documents: InventoryOncePublicationDocumentPort,
    /** Namespace included in row identities. */
    private readonly namespaceId: string,
    /** Exact singleton head identity. */
    private readonly headObjectId: string,
    /** Storage-boundary decoder for the already deployed scalar layout. */
    private readonly decode: (row: InventoryOnceAtomicDocument | undefined) => InventoryOnceWorldDeltaDocument,
  ) {}

  /** One compact append slot per operation and base revision. */
  id(baseRevision: number, operationId: string): string {
    return inventoryOnceDurableObjectId(
      JSON.stringify(['inventoryonce:world-delta:v1', this.namespaceId, baseRevision, operationId]),
    );
  }

  /** A claimed plan owns a staging address distinct from all speculative appends. */
  claimedId(baseRevision: number, operationId: string, frozenPlanId: string): string {
    return inventoryOnceDurableObjectId(
      JSON.stringify(['inventoryonce:claimed-world-delta:v1', this.namespaceId, baseRevision, operationId, frozenPlanId]),
    );
  }

  /** Decode and verify the state evidence used by both published-index repair passes. */
  async readPublished(id: string): Promise<InventoryOnceWorldDeltaDocument> {
    if (this.cachedDelta?.id === id) return this.cachedDelta.value;
    const value = this.decode(await this.documents.read(INVENTORY_ONCE_WORLD_DELTA_FAMILY, id));
    if (value.namespaceId !== this.namespaceId)
      throw new Error('InventoryOnce delta namespace mismatch.');
    if (inventoryOnceDurableDigest(value.stateChangesJson) !== value.stateChangesSha256)
      throw new Error('InventoryOnce state repair evidence digest mismatch.');
    this.cachedDelta = { id, value };
    return value;
  }

  /** Produce the same immutable scalar row for both append and claimed staging. */
  private stageRow(input: InventoryOnceWorldDeltaStageInput): InventoryOnceAtomicDocument {
    const eventJson = JSON.stringify(input.event ?? null);
    const countDeltaJson = JSON.stringify(input.countDelta ?? null);
    const reservationDeltaJson = JSON.stringify(input.reservationDelta ?? null);
    const stateChangesJson = JSON.stringify(input.statePlan);
    return {
      namespaceId: this.namespaceId, operationId: input.operationId,
      intentFingerprint: input.intentFingerprint, previousDeltaId: input.previousDeltaId,
      baseRevision: input.baseRevision, nextRevision: input.nextRevision,
      recordedAtEpochMs: input.recordedAtEpochMs,
      eventJson, eventSha256: inventoryOnceDurableDigest(eventJson),
      countDeltaJson, countDeltaSha256: inventoryOnceDurableDigest(countDeltaJson),
      reservationDeltaJson, reservationDeltaSha256: inventoryOnceDurableDigest(reservationDeltaJson),
      stateChangesJson, stateChangesSha256: inventoryOnceDurableDigest(stateChangesJson),
    };
  }

  /** Freeze one exact plan; report a competing same-id row without modifying the retained row. */
  async stage(input: InventoryOnceWorldDeltaStageInput, id = this.id(input.baseRevision, input.operationId)): Promise<boolean> {
    const row = this.stageRow(input);
    if (await this.documents.create(INVENTORY_ONCE_WORLD_DELTA_FAMILY, id, row) === 'created') return true;
    return this.matchesStageRow(row, id);
  }

  /** Verify that an Applying head still has its exact frozen stage. */
  async matchesStage(input: InventoryOnceWorldDeltaStageInput, id: string): Promise<boolean> {
    return this.matchesStageRow(this.stageRow(input), id);
  }

  /** Compare one prepared row without serializing its event and indexes again. */
  private async matchesStageRow(expected: InventoryOnceAtomicDocument, id: string): Promise<boolean> {
    const retained = await this.documents.read(INVENTORY_ONCE_WORLD_DELTA_FAMILY, id);
    return retained !== undefined &&
      JSON.stringify(this.decode(retained)) === JSON.stringify(this.decode(expected));
  }

  /** Freeze the exact event and state plan, then append their pointer against the repaired head. */
  async publishAppend<Roots extends object>(
    head: InventoryOnceAppendHead,
    event: InventoryCommittedEvent,
    statePlan: {
      /** Complete roots for the selected repair plan. */
      readonly roots: Roots;
    },
    intentFingerprint: string,
    recordedAtEpochMs: number,
  ): Promise<{
    /** Exact committed event retained by the first valid stage. */
    readonly event: InventoryCommittedEvent;
    /** Original authority time associated with that event. */
    readonly recordedAtEpochMs: number;
  } | 'changed-plan' | 'contended'> {
    const id = this.id(head.revision, event.operationId);
    const row = this.stageRow({
      operationId: event.operationId,
      intentFingerprint,
      previousDeltaId: head.worldDeltaHeadId,
      baseRevision: head.revision,
      nextRevision: head.revision + 1,
      recordedAtEpochMs,
      event,
      statePlan,
    });
    // Seed both repair passes only with a confirmed create. A collision belongs to the first writer.
    if (await this.documents.create(INVENTORY_ONCE_WORLD_DELTA_FAMILY, id, row) === 'created')
      this.cachedDelta = { id, value: this.decode(row) };
    const retained = await this.readPublished(id);
    if (retained.operationId !== event.operationId || retained.intentFingerprint !== intentFingerprint ||
        retained.previousDeltaId !== head.worldDeltaHeadId || retained.baseRevision !== head.revision ||
        retained.nextRevision !== head.revision + 1)
      return 'changed-plan';
    // The retry time is not part of the intent. Publish the immutable event and
    // repair plan chosen by the first stage, not a newly computed replacement.
    const frozenEvent = JSON.parse(retained.eventJson) as InventoryCommittedEvent;
    const frozenPlan = JSON.parse(retained.stateChangesJson) as typeof statePlan;

    const published = await this.documents.compareAndSet(
      INVENTORY_ONCE_HEAD_CLASS,
      this.headObjectId,
      {
        revision: head.revision,
        worldRoot: head.worldRoot,
        fenceKind: InventoryOnceFenceKind.None,
        fenceEpoch: head.fenceEpoch,
        worldDeltaHeadId: head.worldDeltaHeadId,
        worldDeltaCount: head.worldDeltaCount,
        journalIndexedThrough: head.recordSequence,
        stateIndexedRevision: head.revision,
      },
      {
        revision: head.revision + 1,
        recordSequence: frozenEvent.recordSequence,
        worldRoot: '',
        stateRootsJson: JSON.stringify(frozenPlan.roots),
        worldDeltaHeadId: id,
        worldDeltaCount: head.worldDeltaCount + 1,
      },
    );
    return published ? { event: frozenEvent, recordedAtEpochMs: retained.recordedAtEpochMs } : 'contended';
  }
}

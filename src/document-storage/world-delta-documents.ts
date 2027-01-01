import type { InventoryOnceAtomicDocument, InventoryOncePublicationDocumentPort } from './document-port.js';
import type { InventoryOnceJournalEventReference } from './indexed-journal.js';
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
  /** Sequence of the published event, or zero without one. */
  readonly recordSequence: number;
  /** Digest of the event body kept by the journal, or an empty string without an event. */
  readonly eventSha256: string;
  /** Inline repair plan, or only the lifecycle rows of a staged operation. */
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
  /** Body already stored by the journal; absent for an eventless operation. */
  readonly event?: InventoryOnceJournalEventReference | undefined;
  /** Accepted repair rows to retain with this operation. */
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
    /** Resolve the exact original intent if an earlier writer left a different event in this slot. */
    private readonly eventIntent: (row: InventoryOnceWorldDeltaDocument) => Promise<string | undefined>,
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
    const stateChangesJson = JSON.stringify(input.statePlan);
    return {
      namespaceId: this.namespaceId, operationId: input.operationId,
      intentFingerprint: input.event ? '' : input.intentFingerprint, previousDeltaId: input.previousDeltaId,
      baseRevision: input.baseRevision, nextRevision: input.nextRevision,
      recordedAtEpochMs: input.recordedAtEpochMs,
      recordSequence: input.event?.recordSequence ?? 0, eventSha256: input.event?.eventSha256 ?? '',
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

  /** Freeze one accepted operation, then append its pointer against the repaired head. */
  async publishAppend<Roots extends object>({ head, statePlan, ...operation }: {
    /** Repaired head against which the operation was planned. */
    readonly head: InventoryOnceAppendHead;
    /** Frozen operation retry identity. */
    readonly operationId: string;
    /** Intent frozen by the authority for this operation. */
    readonly intentFingerprint: string;
    /** Authority time associated with this attempt. */
    readonly recordedAtEpochMs: number;
    /** Body already stored by the journal; absent for an eventless operation. */
    readonly event: InventoryOnceJournalEventReference | undefined;
    /** Changed rows selected for repair. */
    readonly statePlan: {
      /** Complete roots for the selected repair plan. */
      readonly roots: Roots;
      /** Only changed facts are repaired. */
      readonly rows: readonly object[];
      /** Previous values selected by a host extension. */
      readonly previousRows?: readonly object[];
    };
  }): Promise<{
    /** The first writer's immutable evidence. */
    readonly delta: InventoryOnceWorldDeltaDocument;
    /** Only fields changed by the successful head CAS. */
    readonly changes: Omit<InventoryOnceAppendHead, 'fenceEpoch'> & {
      /** Component roots selected by that immutable evidence. */
      readonly stateRootsJson: string;
    };
  } | 'changed-plan' | 'contended'> {
    const { operationId, intentFingerprint } = operation;
    const id = this.id(head.revision, operationId);
    const row = this.stageRow({
      ...operation,
      previousDeltaId: head.worldDeltaHeadId,
      baseRevision: head.revision,
      nextRevision: head.revision + 1,
      statePlan,
    });
    // Seed both repair passes only with a confirmed create. A collision belongs to the first writer.
    if (await this.documents.create(INVENTORY_ONCE_WORLD_DELTA_FAMILY, id, row) === 'created')
      this.cachedDelta = { id, value: this.decode(row) };
    const retained = await this.readPublished(id);
    // Native events carry the frozen intent. A retry at another time can have different event bytes.
    const original = retained.recordSequence === 0 ? retained.intentFingerprint
      : retained.eventSha256 === operation.event?.eventSha256 ? intentFingerprint : await this.eventIntent(retained);
    if (retained.operationId !== operationId || original !== intentFingerprint ||
        retained.previousDeltaId !== head.worldDeltaHeadId || retained.baseRevision !== head.revision ||
        retained.nextRevision !== head.revision + 1)
      return 'changed-plan';
    // The retry time is not part of the intent. Publish the immutable event and
    // repair plan chosen by the first stage, not a newly computed replacement.
    const frozenPlan = JSON.parse(retained.stateChangesJson) as typeof statePlan;

    /** This patch and the exact predecessor are also the first repair observation. */
    const changes = {
      revision: head.revision + 1,
      recordSequence: retained.recordSequence || head.recordSequence,
      worldRoot: '',
      stateRootsJson: JSON.stringify(frozenPlan.roots),
      worldDeltaHeadId: id,
      worldDeltaCount: head.worldDeltaCount + 1,
    };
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
      changes,
    );
    return published ? { delta: retained, changes } : 'contended';
  }
}

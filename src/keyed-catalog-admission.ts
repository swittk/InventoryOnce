import { snapshotInventoryOwnedValue } from "./sparse-record.js";
import {
  InventoryCollectionMemberKind,
  InventoryCompositionOutputAmountKind,
  inventoryCatalogExtensionDigest,
  inventoryCollectionRevisionDigest,
  inventoryCompositionRevisionDigest,
  inventoryFungibilityRevisionDigest,
  inventoryItemRevisionDigest,
  inventoryPackagingRevisionDigest,
  inventoryTransformationRevisionDigest,
  normalizeInventoryCatalogAdmission,
  type InventoryCatalogAdmissionContext,
  type InventoryCollectionDefinitionRevision,
  type InventoryCompositionDefinitionRevision,
  type InventoryFungibilityPoolDefinitionRevision,
  type InventoryItemDefinitionRevision,
  type InventoryPackagingDefinitionRevision,
  type InventoryTransformationDefinitionRevision,
} from "./catalog.js";
import { inventoryIntentFingerprint } from "./canonical.js";
import { inventorySha256 } from "./digest.js";
import { compareInventoryIdentityText } from "./ordering.js";
import {
  InventoryCatalogRecordKind,
  type AdvanceInventoryCatalogRootInput,
  type InventoryCatalogDelta,
  type InventoryCatalogExtension,
  type InventoryCatalogKey,
  type InventoryCatalogPointerRecordContent,
  type InventoryCatalogRecord,
  type InventoryCatalogRecordContent,
  type InventoryCatalogTransformationRecordContent,
  type PrepareInventoryCatalogDeltaInput,
} from "./keyed-catalog-contract.js";

/** A caller transformation declaration precedes its resolved stable item index identities. */
export type InventoryCatalogDeclaredContent =
  | Exclude<InventoryCatalogRecordContent, InventoryCatalogTransformationRecordContent>
  | Omit<InventoryCatalogTransformationRecordContent, "itemIds">;

/** Distinguish incremental publication commitments from complete catalogue snapshot digests. */
const catalogRootFormat = "inventoryonce-catalog-root-v1";

/** Initial commitment for a catalogue containing no published keyed records. */
export const INVENTORY_EMPTY_CATALOG_ROOT = catalogRootFormat + ":" +
  inventorySha256(inventoryIntentFingerprint([catalogRootFormat, "empty"]));

/** Encode a row family and exact identity without conflating equal IDs in different families. */
export function inventoryCatalogKeyIdentity(key: InventoryCatalogKey): string {
  return inventoryIntentFingerprint([key.kind, key.id]);
}

/** Commit normalized content through the existing family-specific meaning digest. */
export function inventoryCatalogRecordDigest(content: InventoryCatalogRecordContent): string {
  /** Immutable definition meaning or exact pointer target selected by the typed row family. */
  let payloadDigest: string;
  switch (content.kind) {
    case InventoryCatalogRecordKind.ItemRevision:
      payloadDigest = inventoryItemRevisionDigest(content.definition);
      break;
    case InventoryCatalogRecordKind.PackagingRevision:
      payloadDigest = inventoryPackagingRevisionDigest(content.definition);
      break;
    case InventoryCatalogRecordKind.CompositionRevision:
      payloadDigest = inventoryCompositionRevisionDigest(content.definition);
      break;
    case InventoryCatalogRecordKind.TransformationRevision:
      payloadDigest = inventoryIntentFingerprint([
        inventoryTransformationRevisionDigest(content.definition), content.itemIds,
      ]);
      break;
    case InventoryCatalogRecordKind.CollectionRevision:
      payloadDigest = inventoryCollectionRevisionDigest(content.definition);
      break;
    case InventoryCatalogRecordKind.FungibilityRevision:
      payloadDigest = inventoryFungibilityRevisionDigest(content.definition);
      break;
    default:
      payloadDigest = content.revisionId;
  }
  return inventorySha256(inventoryIntentFingerprint([
    "inventoryonce-catalog-record-v1", content.kind, content.id, payloadDigest,
  ]));
}

/** Order exact catalogue keys without locale-dependent collation. */
function compareInventoryCatalogKeys(left: InventoryCatalogKey, right: InventoryCatalogKey): number {
  return compareInventoryIdentityText(left.kind, right.kind) ||
    compareInventoryIdentityText(left.id, right.id);
}

/** Advance a catalogue commitment from its predecessor and exact changed record meanings. */
export function advanceInventoryCatalogRoot({
  catalogRoot,
  records,
}: AdvanceInventoryCatalogRootInput): string {
  if (records.length === 0) return catalogRoot;
  /** Canonical write order makes equivalent admitted declarations produce the same next root. */
  const ordered = [...records].sort(compareInventoryCatalogKeys);
  return catalogRootFormat + ":" + inventorySha256(inventoryIntentFingerprint([
    catalogRootFormat,
    catalogRoot,
    ordered.map(
      /** Bind each exact row identity and payload to this publication step. */
      (record) => [record.kind, record.id, record.digest]
    ),
  ]));
}

/** Add explicit active targets or derived source ownership to a typed content list. */
function appendInventoryCatalogPointers(
  records: InventoryCatalogDeclaredContent[],
  kind: InventoryCatalogPointerRecordContent["kind"],
  pointers: Readonly<Record<string, string>> | undefined,
): void {
  for (const [id, revisionId] of Object.entries(pointers ?? {})) {
    records.push({ kind, id, revisionId });
  }
}

/** Describe only the revision declarations and explicit activations in one caller extension. */
function inventoryCatalogExtensionContents(
  extension: InventoryCatalogExtension,
): InventoryCatalogDeclaredContent[] {
  /** Declarations retain their original values until the shared semantic owner normalizes them. */
  const records: InventoryCatalogDeclaredContent[] = [];
  for (const definition of extension.itemRevisions ?? []) {
    records.push({ kind: InventoryCatalogRecordKind.ItemRevision, id: definition.revisionId, definition });
  }
  for (const definition of extension.packagingRevisions ?? []) {
    records.push({ kind: InventoryCatalogRecordKind.PackagingRevision, id: definition.revisionId, definition });
  }
  for (const definition of extension.compositionRevisions ?? []) {
    records.push({ kind: InventoryCatalogRecordKind.CompositionRevision, id: definition.revisionId, definition });
  }
  for (const definition of extension.transformationRevisions ?? []) {
    records.push({ kind: InventoryCatalogRecordKind.TransformationRevision, id: definition.revisionId, definition });
  }
  for (const definition of extension.collectionRevisions ?? []) {
    records.push({ kind: InventoryCatalogRecordKind.CollectionRevision, id: definition.revisionId, definition });
  }
  for (const definition of extension.fungibilityRevisions ?? []) {
    records.push({ kind: InventoryCatalogRecordKind.FungibilityRevision, id: definition.revisionId, definition });
  }
  appendInventoryCatalogPointers(records, InventoryCatalogRecordKind.ActiveItem, extension.activeItemRevisionIds);
  appendInventoryCatalogPointers(records, InventoryCatalogRecordKind.ActiveComposition, extension.activeCompositionRevisionIds);
  appendInventoryCatalogPointers(records, InventoryCatalogRecordKind.ActiveTransformation, extension.activeTransformationRevisionIds);
  appendInventoryCatalogPointers(records, InventoryCatalogRecordKind.ActiveCollection, extension.activeCollectionRevisionIds);
  appendInventoryCatalogPointers(records, InventoryCatalogRecordKind.ActiveFungibility, extension.activeFungibilityRevisionIds);
  return records;
}

/** Read the active identity distinguishing a new stable entity from a historical append. */
function inventoryCatalogActiveKey(content: InventoryCatalogDeclaredContent): InventoryCatalogKey | undefined {
  switch (content.kind) {
    case InventoryCatalogRecordKind.ItemRevision:
      return { kind: InventoryCatalogRecordKind.ActiveItem, id: content.definition.itemId };
    case InventoryCatalogRecordKind.CompositionRevision:
      return { kind: InventoryCatalogRecordKind.ActiveComposition, id: content.definition.compositionId };
    case InventoryCatalogRecordKind.TransformationRevision:
      return { kind: InventoryCatalogRecordKind.ActiveTransformation, id: content.definition.transformationId };
    case InventoryCatalogRecordKind.CollectionRevision:
      return { kind: InventoryCatalogRecordKind.ActiveCollection, id: content.definition.collectionId };
    case InventoryCatalogRecordKind.FungibilityRevision:
      return { kind: InventoryCatalogRecordKind.ActiveFungibility, id: content.definition.poolId };
    default:
      return undefined;
  }
}

/** Enqueue selected definitions, separating admission-only activation presence from dependency and composition graph reads. */
function enqueueInventoryCatalogDependencies(
  content: InventoryCatalogDeclaredContent,
  enqueue: (key: InventoryCatalogKey) => void,
  enqueueCompositionGraph?: (key: InventoryCatalogKey) => void,
  /** An explicit admission activation needs only the accepted target's stable collection identity. */
  enqueueCollectionActivation?: (key: InventoryCatalogKey) => void,
): void {
  switch (content.kind) {
    case InventoryCatalogRecordKind.ItemRevision:
      return;
    case InventoryCatalogRecordKind.PackagingRevision:
      enqueue({ kind: InventoryCatalogRecordKind.ItemRevision, id: content.definition.itemRevisionId });
      if (content.definition.innerPackage !== undefined) {
        enqueue({ kind: InventoryCatalogRecordKind.PackagingRevision, id: content.definition.innerPackage.packagingRevisionId });
      }
      return;
    case InventoryCatalogRecordKind.CompositionRevision:
      enqueue({ kind: InventoryCatalogRecordKind.PackagingRevision, id: content.definition.sourcePackagingRevisionId });
      enqueue({ kind: InventoryCatalogRecordKind.SourceComposition, id: content.definition.sourcePackagingRevisionId });
      for (const output of content.definition.outputs) {
        enqueue({ kind: InventoryCatalogRecordKind.ItemRevision, id: output.itemRevisionId });
        if (output.amount.kind === InventoryCompositionOutputAmountKind.Package) {
          enqueue({ kind: InventoryCatalogRecordKind.PackagingRevision, id: output.amount.packagingRevisionId });
          // Admission must inspect retained output edges for cycles; selected reads need only their package definitions.
          enqueueCompositionGraph?.({ kind: InventoryCatalogRecordKind.SourceComposition, id: output.amount.packagingRevisionId });
        }
      }
      return;
    case InventoryCatalogRecordKind.TransformationRevision:
      for (const line of content.definition.inputs) {
        enqueue({ kind: InventoryCatalogRecordKind.ItemRevision, id: line.itemRevisionId });
      }
      for (const line of content.definition.outputs) {
        enqueue({ kind: InventoryCatalogRecordKind.ItemRevision, id: line.itemRevisionId });
      }
      return;
    case InventoryCatalogRecordKind.CollectionRevision:
      for (const member of content.definition.members) {
        enqueue({
          kind: member.kind === InventoryCollectionMemberKind.ItemRevision
            ? InventoryCatalogRecordKind.ItemRevision
            : InventoryCatalogRecordKind.CollectionRevision,
          id: member.revisionId,
        });
      }
      for (const rollup of content.definition.rollups ?? []) {
        for (const member of rollup.members) {
          enqueue({ kind: InventoryCatalogRecordKind.ItemRevision, id: member.itemRevisionId });
        }
      }
      return;
    case InventoryCatalogRecordKind.FungibilityRevision:
      for (const member of content.definition.members) {
        enqueue({ kind: InventoryCatalogRecordKind.ItemRevision, id: member.itemRevisionId });
      }
      return;
    case InventoryCatalogRecordKind.ActiveItem:
      enqueue({ kind: InventoryCatalogRecordKind.ItemRevision, id: content.revisionId });
      return;
    case InventoryCatalogRecordKind.ActiveComposition:
      enqueue({ kind: InventoryCatalogRecordKind.CompositionRevision, id: content.revisionId });
      return;
    case InventoryCatalogRecordKind.SourceComposition:
      // Only a binding reached from a proposed edge expands its retained output graph.
      (enqueueCompositionGraph ?? enqueue)({ kind: InventoryCatalogRecordKind.CompositionRevision, id: content.revisionId });
      return;
    case InventoryCatalogRecordKind.ActiveTransformation:
      enqueue({ kind: InventoryCatalogRecordKind.TransformationRevision, id: content.revisionId });
      return;
    case InventoryCatalogRecordKind.ActiveCollection:
      (enqueueCollectionActivation ?? enqueue)({ kind: InventoryCatalogRecordKind.CollectionRevision, id: content.revisionId });
      return;
    case InventoryCatalogRecordKind.ActiveFungibility:
      enqueue({ kind: InventoryCatalogRecordKind.FungibilityRevision, id: content.revisionId });
  }
}

/** Separate exact retained rows into the semantic owner's explicit, incomplete dependency context. */
function inventoryCatalogAdmissionContext(
  records: Iterable<InventoryCatalogRecord | undefined>,
): InventoryCatalogAdmissionContext {
  /** Retained item collisions and referenced exact item definitions. */
  const itemRevisions: InventoryItemDefinitionRevision[] = [];
  /** Retained package collisions and inner/source/output package closure. */
  const packagingRevisions: InventoryPackagingDefinitionRevision[] = [];
  /** Retained composition collisions and reachable packaged-output definitions. */
  const compositionRevisions: InventoryCompositionDefinitionRevision[] = [];
  /** Retained transformation definitions actually named by the declaration. */
  const transformationRevisions: InventoryTransformationDefinitionRevision[] = [];
  /** Retained collection collisions and nested collection closure. */
  const collectionRevisions: InventoryCollectionDefinitionRevision[] = [];
  /** Retained fungibility definitions actually named by the declaration. */
  const fungibilityRevisions: InventoryFungibilityPoolDefinitionRevision[] = [];
  /** Current active targets for touched stable item identities. */
  const activeItemRevisionIds = new Map<string, string>();
  /** Current active targets for touched stable composition identities. */
  const activeCompositionRevisionIds = new Map<string, string>();
  /** Current active targets for touched stable transformation identities. */
  const activeTransformationRevisionIds = new Map<string, string>();
  /** Current active targets for touched stable collection identities. */
  const activeCollectionRevisionIds = new Map<string, string>();
  /** Current active targets for touched stable fungibility identities. */
  const activeFungibilityRevisionIds = new Map<string, string>();
  /** Source ownership spans inactive as well as active retained composition revisions. */
  const sourceCompositionRevisionIds = new Map<string, string>();
  for (const record of records) {
    if (record === undefined) continue;
    switch (record.kind) {
      case InventoryCatalogRecordKind.ItemRevision:
        itemRevisions.push(record.definition);
        break;
      case InventoryCatalogRecordKind.PackagingRevision:
        packagingRevisions.push(record.definition);
        break;
      case InventoryCatalogRecordKind.CompositionRevision:
        compositionRevisions.push(record.definition);
        break;
      case InventoryCatalogRecordKind.TransformationRevision:
        transformationRevisions.push(record.definition);
        break;
      case InventoryCatalogRecordKind.CollectionRevision:
        collectionRevisions.push(record.definition);
        break;
      case InventoryCatalogRecordKind.FungibilityRevision:
        fungibilityRevisions.push(record.definition);
        break;
      case InventoryCatalogRecordKind.ActiveItem:
        activeItemRevisionIds.set(record.id, record.revisionId);
        break;
      case InventoryCatalogRecordKind.ActiveComposition:
        activeCompositionRevisionIds.set(record.id, record.revisionId);
        break;
      case InventoryCatalogRecordKind.ActiveTransformation:
        activeTransformationRevisionIds.set(record.id, record.revisionId);
        break;
      case InventoryCatalogRecordKind.ActiveCollection:
        activeCollectionRevisionIds.set(record.id, record.revisionId);
        break;
      case InventoryCatalogRecordKind.ActiveFungibility:
        activeFungibilityRevisionIds.set(record.id, record.revisionId);
        break;
      case InventoryCatalogRecordKind.SourceComposition:
        sourceCompositionRevisionIds.set(record.id, record.revisionId);
    }
  }
  return {
    itemRevisions,
    packagingRevisions,
    compositionRevisions,
    transformationRevisions,
    collectionRevisions,
    fungibilityRevisions,
    activeItemRevisionIds: Object.fromEntries(activeItemRevisionIds),
    activeCompositionRevisionIds: Object.fromEntries(activeCompositionRevisionIds),
    activeTransformationRevisionIds: Object.fromEntries(activeTransformationRevisionIds),
    activeCollectionRevisionIds: Object.fromEntries(activeCollectionRevisionIds),
    activeFungibilityRevisionIds: Object.fromEntries(activeFungibilityRevisionIds),
    sourceCompositionRevisionIds: Object.fromEntries(sourceCompositionRevisionIds),
  };
}

/** Exact dependency acquisition shared by declaration admission and prepared synchronous lookups. */
export interface ReadInventoryCatalogClosureInput {
  /** Coherent ordered exact-row reader at the captured catalogue root. */
  readonly reader: PrepareInventoryCatalogDeltaInput["reader"];
  /** Published catalogue commitment shared by every read. */
  readonly catalogRoot: string;
  /** Exact root identities needed by the operation. */
  readonly keys: readonly InventoryCatalogKey[];
  /** Exact rows whose presence is needed without following their outgoing dependencies. */
  readonly presenceKeys?: readonly InventoryCatalogKey[];
  /** Complete same-root query-page records already read by the caller. */
  readonly records?: readonly InventoryCatalogRecord[];
  /** Proposed declaration values used only to resolve admission forward references. */
  readonly proposed?: readonly InventoryCatalogDeclaredContent[];
}

/** Mutable traversal state owned by one captured catalogue root and planning attempt. */
export interface InventoryCatalogClosureState {
  /** Exact rows and captured absences already read at this root. */
  readonly retained: Map<string, InventoryCatalogRecord | undefined>;
  /** Exact identities whose outgoing dependencies have already been followed. */
  readonly visited: Set<string>;
  /** Completion of the last requested extension, including every dependency read it discovers. */
  pendingExtension: Promise<void>;
}

/** Start an isolated dependency traversal without any process-global catalogue cache. */
export function createInventoryCatalogClosureState(): InventoryCatalogClosureState {
  return { retained: new Map(), visited: new Set(), pendingExtension: Promise.resolve() };
}

/** Read each exact collision or dependency once, retaining absence without materializing a catalogue. */
export async function readInventoryCatalogClosure(input: ReadInventoryCatalogClosureInput): Promise<ReadonlyMap<string, InventoryCatalogRecord | undefined>> {
  const state = createInventoryCatalogClosureState();
  await extendInventoryCatalogClosure(input, state);
  return state.retained;
}

/** Extend one captured-root closure only after the earlier call has completed or rejected. */
export function extendInventoryCatalogClosure(
  input: ReadInventoryCatalogClosureInput,
  state: InventoryCatalogClosureState,
): Promise<void> {
  /** An earlier read failure stays on that caller's promise without blocking this separate request. */
  const loadNext = (): Promise<void> => loadInventoryCatalogClosure(input, state);
  state.pendingExtension = state.pendingExtension.then(loadNext, loadNext);
  return state.pendingExtension;
}

/** Traverse selected dependencies, starting composition graph checks only for changed roots or newly reached edges. */
async function loadInventoryCatalogClosure({
  reader,
  catalogRoot,
  keys,
  presenceKeys = [],
  records = [],
  proposed = [],
}: ReadInventoryCatalogClosureInput, state: InventoryCatalogClosureState): Promise<void> {
  /** Proposed definitions resolve forward references; retained rows still prove immutable identity. */
  const proposedByKey = new Map<string, InventoryCatalogDeclaredContent>();
  /** Page results and exact reads share one cache, including accepted absence. */
  const retained = state.retained;
  /** Publish these newly visited identities only after every dependency in this extension succeeds. */
  const visited = new Set<string>();
  /** The next exact dependency frontier preserves deterministic declaration order. */
  const pending = new Map<string, InventoryCatalogKey>();
  /** Presence-only requests are promoted if an actual dependency needs the same row. */
  const presenceOnly = new Set<string>();
  /** Graph reachability is separate from ordinary active-target and collision reads. */
  const pendingGraph = new Set<string>();
  /** Each proposed-edge path expands a retained composition or source binding once. */
  const visitedGraph = new Set<string>();

  /** Send only the key fields across the reader protocol, never complete declaration payloads. */
  const enqueue = (key: InventoryCatalogKey): void => {
    const identity = inventoryCatalogKeyIdentity(key);
    presenceOnly.delete(identity);
    if (!state.visited.has(identity) && !visited.has(identity)) pending.set(identity, { kind: key.kind, id: key.id });
  };

  /** Promote an already loaded active target when a proposed edge actually reaches it. */
  const enqueueCompositionGraph = (key: InventoryCatalogKey): void => {
    const identity = inventoryCatalogKeyIdentity(key);
    if (visitedGraph.has(identity) || pendingGraph.has(identity)) return;
    pendingGraph.add(identity);
    presenceOnly.delete(identity);
    pending.set(identity, { kind: key.kind, id: key.id });
  };

  /** Read an accepted target without downgrading any proposed or already requested dependency. */
  const enqueuePresence = (key: InventoryCatalogKey): void => {
    const identity = inventoryCatalogKeyIdentity(key);
    if (retained.has(identity) || proposedByKey.has(identity) ||
        (pending.has(identity) && !presenceOnly.has(identity))) return;
    presenceOnly.add(identity);
    pending.set(identity, { kind: key.kind, id: key.id });
  };

  for (const key of presenceKeys) enqueuePresence(key);
  for (const record of records) {
    retained.set(inventoryCatalogKeyIdentity(record), record);
    enqueue(record);
  }
  for (const content of proposed) {
    /** Read the collision before deciding whether this declaration introduces a graph root. */
    const identity = inventoryCatalogKeyIdentity(content);
    proposedByKey.set(identity, content);
    presenceOnly.delete(identity);
    pending.set(identity, { kind: content.kind, id: content.id });
  }
  for (const key of keys) enqueue(key);

  while (pending.size > 0) {
    /** One frontier can combine already captured query rows with newly discovered exact references. */
    const frontier = [...pending.values()];
    pending.clear();
    const unread = frontier.filter(
      /** Known absence also avoids a repeated storage call. */
      (key) => !retained.has(inventoryCatalogKeyIdentity(key))
    );
    if (unread.length > 0) {
      const rows = await reader.readInventoryCatalogRecords({ catalogRoot, keys: unread });
      for (const [index, key] of unread.entries()) {
        retained.set(inventoryCatalogKeyIdentity(key), rows[index]);
      }
    }
    /** Presence-only rows remain unvisited so a later true reference can expand them from the same cache. */
    const dependencies = frontier.filter(
      /** A graph promotion can revisit a row whose ordinary dependencies were already expanded. */
      (key) => {
        const identity = inventoryCatalogKeyIdentity(key);
        return !presenceOnly.has(identity) &&
          (proposedByKey.has(identity) || (!state.visited.has(identity) && !visited.has(identity)) || pendingGraph.has(identity));
      }
    );
    for (const key of dependencies) visited.add(inventoryCatalogKeyIdentity(key));
    for (const key of dependencies) {
      const identity = inventoryCatalogKeyIdentity(key);
      /** Resubmitted content must use the semantic owner's unordered-field comparison. */
      const declaration = proposedByKey.get(identity);
      /** The exact captured collision remains available to the shared immutable-revision validator. */
      const previous = retained.get(identity);
      const effective = declaration ?? previous;
      /** An identical retained definition adds no edge, but a new composition reaching it still needs its graph. */
      const changedComposition = declaration?.kind === InventoryCatalogRecordKind.CompositionRevision &&
        (previous?.kind !== InventoryCatalogRecordKind.CompositionRevision ||
          inventoryCatalogExtensionDigest({ compositionRevisions: [declaration.definition] }) !==
          inventoryCatalogExtensionDigest({ compositionRevisions: [previous.definition] }));
      /** Promote reached edges independently of whether the same definition was resubmitted unchanged. */
      const expandGraph = pendingGraph.delete(identity) || changedComposition;
      if (expandGraph) visitedGraph.add(identity);
      if (effective !== undefined) enqueueInventoryCatalogDependencies(
        effective, enqueue, expandGraph ? enqueueCompositionGraph : undefined,
        // Prepared lookups still expand active trees; only an explicit admission activation can stop at presence.
        declaration?.kind === InventoryCatalogRecordKind.ActiveCollection ? enqueuePresence : undefined,
      );
    }
  }
  for (const identity of visited) state.visited.add(identity);
}

/** Admit an extension through captured-root exact reads and the shared catalogue semantic owners. */
export async function prepareInventoryCatalogDelta({
  reader,
  catalogRoot,
  extension,
}: PrepareInventoryCatalogDeltaInput): Promise<InventoryCatalogDelta> {
  /** Original proposed rows resolve forward references without becoming a complete catalogue. */
  const proposed = inventoryCatalogExtensionContents(extension);
  /** Active presence distinguishes new stable entities from appended historical revisions. */
  const keys: InventoryCatalogKey[] = [];
  for (const content of proposed) {
    const activeKey = inventoryCatalogActiveKey(content);
    if (activeKey !== undefined) keys.push(activeKey);
  }
  for (const composition of extension.compositionRevisions ?? []) {
    proposed.push({
      kind: InventoryCatalogRecordKind.SourceComposition,
      id: composition.sourcePackagingRevisionId,
      revisionId: composition.revisionId,
    });
  }
  const retained = await readInventoryCatalogClosure({ reader, catalogRoot, keys: [], presenceKeys: keys, proposed });

  /** Existing validators decide immutability, references, active targets and completed graphs. */
  const admitted = normalizeInventoryCatalogAdmission({
    extension,
    context: inventoryCatalogAdmissionContext(retained.values()),
  });
  /** Only changed normalized payloads become publication writes. */
  const contents = inventoryCatalogExtensionContents(admitted);
  appendInventoryCatalogPointers(
    contents,
    InventoryCatalogRecordKind.SourceComposition,
    admitted.sourceCompositionRevisionIds,
  );
  /** Accepted exact item definitions resolve the transformation index membership. */
  const itemsByRevisionId = new Map<string, InventoryItemDefinitionRevision>();
  for (const row of retained.values()) {
    if (row?.kind === InventoryCatalogRecordKind.ItemRevision) {
      itemsByRevisionId.set(row.id, row.definition);
    }
  }
  for (const item of admitted.itemRevisions) itemsByRevisionId.set(item.revisionId, item);
  const records: InventoryCatalogRecord[] = contents.map(
    /** Bind normalized meaning and its exact derived index identities in one payload. */
    (content): InventoryCatalogRecord => {
      if (content.kind === InventoryCatalogRecordKind.TransformationRevision) {
        /** Different input/output revisions may refer to the same stable item. */
        const itemIds = new Set<string>();
        for (const line of [...content.definition.inputs, ...content.definition.outputs]) {
          const item = itemsByRevisionId.get(line.itemRevisionId);
          if (item === undefined) {
            throw new Error("Validated transformation item revision is unavailable: " + line.itemRevisionId);
          }
          itemIds.add(item.itemId);
        }
        const resolved: InventoryCatalogTransformationRecordContent = {
          ...content, itemIds: [...itemIds].sort(compareInventoryIdentityText),
        };
        return { ...resolved, digest: inventoryCatalogRecordDigest(resolved) };
      }
      return { ...content, digest: inventoryCatalogRecordDigest(content) };
    }
  );
  records.sort(compareInventoryCatalogKeys);
  return snapshotInventoryOwnedValue<InventoryCatalogDelta>({
    format: "inventoryonce-catalog-delta-v1",
    baseCatalogRoot: catalogRoot,
    catalogRoot: advanceInventoryCatalogRoot({ catalogRoot, records }),
    records,
  });
}

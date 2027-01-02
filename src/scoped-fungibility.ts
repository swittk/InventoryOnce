import type { InventoryCatalog } from "./catalog.js";
import type { InventoryClock } from "./coordinator.js";
import {
  inventoryFungibilityMemberSelector,
  normalizeInventoryFungibilityScope,
  planInventoryFungibilityAllocationInContext,
  type InventoryFungibilityAllocationPlan,
  type InventoryFungibilityContext,
  type PlanInventoryFungibilityAllocationInput,
} from "./fungibility.js";
import { InventoryCatalogRecordKind, InventoryCatalogRevisionConflictError } from "./keyed-catalog-contract.js";
import { inventoryLotIdentity, inventorySerialIdentity, inventoryStockPositionIdentity, type InventoryStockPosition, type InventoryStockPositionKey } from "./model.js";
import { compareInventoryIdentityText } from "./ordering.js";
import type { InventoryDeficitPolicy, InventoryProjectedPlacementNodeDefinition } from "./projection.js";
import { createInventoryReservationStockContext } from "./reservation-stock.js";
import { InventoryReservationQuerySelection, inventoryStorageSupportsSegmentedReservations, type InventoryReservationPositionQuery, type InventorySegmentedReservationStorageCapability } from "./reservation-storage.js";
import type { InventoryReservation, InventoryReservationBook } from "./reservations.js";
import { inventoryPublicationHeadsMatch, prepareInventoryScopedCatalog, type InventoryScopedCatalogContext } from "./scoped-catalog-context.js";
import { readInventoryReservationDependencies, type InventoryReservationPoolScope } from "./scoped-reservations.js";
import { inventoryStorageSupportsSegmentedMetadata, type InventorySegmentedMetadataStorageCapability } from "./segmented-metadata.js";
import { inventoryStockSelectorIdentity, type InventoryStockSelector } from "./selectors.js";
import { createInventorySparseRecord, setInventorySparseRecordValue } from "./sparse-record.js";
import { inventoryScopedStockMatches, type InventoryScopedStockPosition } from "./stock-scope.js";
import type { InventoryDurableStorage, InventoryOperationRead } from "./storage.js";
import { inventoryEffectiveUseByFromAncestry } from "./usability.js";

/** Native readers needed for the complete selected physical and claim dependency component. */
export type InventoryScopedFungibilityStorage = InventoryDurableStorage &
  InventorySegmentedReservationStorageCapability & InventorySegmentedMetadataStorageCapability;

/** Discover native fungibility capture without inspecting any mutable inventory records. */
export function inventoryStorageSupportsScopedFungibility(storage: InventoryDurableStorage): storage is InventoryScopedFungibilityStorage {
  return inventoryStorageSupportsSegmentedReservations(storage) && inventoryStorageSupportsSegmentedMetadata(storage);
}

/** Selected fungibility dependencies captured inside an existing publication fence. */
export interface ReadInventoryScopedFungibilityContextInput extends InventoryOperationRead, Pick<PlanInventoryFungibilityAllocationInput,
  "fungibilityRevisionId" | "scope" | "atEpochMs" | "reservationAtEpochMs" | "reservationEffect"> {
  /** Native indexed adapter whose reads share the caller's captured head. */
  readonly storage: InventoryScopedFungibilityStorage;
  /** The same extensible catalogue lookup used by the surrounding operation. */
  readonly catalogContext: InventoryScopedCatalogContext;
}

/** Capture the complete relevant pools, possible carrier cargo, and before/after claim competition. */
export async function readInventoryScopedFungibilityContext(input: ReadInventoryScopedFungibilityContextInput): Promise<InventoryFungibilityContext> {
  const { storage, catalogContext } = input;
  /** Native metadata, pools and claims share this read cut when available. */
  const capture = input.snapshot ? { snapshot: input.snapshot } : {};
  const catalog = catalogContext.catalog;
  const scope = normalizeInventoryFungibilityScope(input.scope ?? {});
  /** Reservation evidence is evaluated at this recorded-time cut. */
  const recordedAtEpochMs = input.reservationAtEpochMs ?? input.atEpochMs;
  /** A trial transfer destination adds receiving-side claim competition. */
  const destination = input.reservationEffect?.toPlacementNodeId;
  /** The exact retained pool supplies the member revision identities. */
  const definition = catalog.fungibilityRevision(input.fungibilityRevisionId);
  /** Exact declared member selectors, before the signed-pool widening needed for deficits. */
  const memberSelectors = new Map<string, InventoryStockSelector>();
  /** Selected member scopes and potential destinations share the normal signed-stock dependency owner. */
  const initialScopes: InventoryReservationPoolScope[] = [];
  for (const member of definition.members) {
    const item = catalog.itemRevision(member.itemRevisionId);
    const selector = inventoryFungibilityMemberSelector(item, scope);
    memberSelectors.set(member.itemRevisionId, selector);
    initialScopes.push({ itemRevisionId: member.itemRevisionId, selector });
    if (destination !== undefined) initialScopes.push({ itemRevisionId: member.itemRevisionId,
      selector: { itemId: item.itemId, itemRevisionIds: [member.itemRevisionId], placementNodeIds: [destination] } });
  }
  const first = await readInventoryReservationDependencies({ storage, ...capture, context: catalogContext, state: {},
    atEpochMs: input.atEpochMs, recordedAtEpochMs, needsStock: true, additionalScopes: initialScopes });
  /** Additional carrier dependencies must merge authoritative claim views at the same cut. */
  const claimCaptures = [first];
  /** Broad presence is revision-wide diagnostic evidence, separate from quantitative competition. */
  const broadReservationRevisions = new Set<string>();
  for (const revisionId of memberSelectors.keys()) {
    const broad = await storage.querySegmentedReservations({ ...capture, selection: InventoryReservationQuerySelection.BroadRepresentatives,
      itemRevisionId: revisionId, atEpochMs: recordedAtEpochMs });
    if (broad.operations.length > 0) broadReservationRevisions.add(revisionId);
  }
  /** Read selected parent and child relationships without materializing topology. */
  const placement = await (input.snapshot ?? storage).readPlacementSegment();
  /** Read exact cargo positions from the physical segment as carriers are discovered. */
  const positions = await (input.snapshot ?? storage).readPositionSegment();
  /** Read each accepted direct-to-root path once, without loading sibling topology. */
  const paths = new Map<string, readonly string[]>();
  /** Parent facts for every captured path, including detached roots. */
  const parents = new Map<string, string | undefined>();
  /** Exact metadata is shared by every row and prospective path using the same node. */
  const nodes = createInventorySparseRecord<InventoryProjectedPlacementNodeDefinition>();
  /** Missing implicit-place definitions are also cached. */
  const readNodes = new Set<string>();
  /** Complete children only for candidate carriers and physically affected cargo subtrees. */
  const children = new Map<string, readonly string[]>();
  /** Retained bindings are distinct from live embodiment hints on stock rows. */
  const bindings = new Map<string, string | undefined>();
  /** Raw lot expiry never carries an ancestor cutoff into a changed path. */
  const lotExpiry = new Map<string, number | undefined>();
  /** All exact stock that may participate in physical candidate trials. */
  const rows = new Map<string, InventoryScopedStockPosition>();
  for (const row of first.rows) rows.set(inventoryStockPositionIdentity(row.position.key), row);

  /** Capture one current metadata assertion, including its absence for an implicit place. */
  async function captureNode(nodeId: string): Promise<void> {
    if (readNodes.has(nodeId)) return;
    readNodes.add(nodeId);
    const node = await (input.snapshot?.placementNode ? input.snapshot.placementNode(nodeId) : storage.readSegmentedPlacementNode(nodeId));
    if (node !== undefined) setInventorySparseRecordValue(nodes, nodeId, node);
  }
  /** Retain actual paths and their metadata while keeping reads proportional to selected ancestry. */
  async function capturePath(nodeId: string): Promise<readonly string[]> {
    const retained = paths.get(nodeId);
    if (retained !== undefined) return retained;
    const path = await placement.ancestry(nodeId);
    paths.set(nodeId, path);
    /** Retain each accepted node and its next parent through typed path entries. */
    for (const [index, id] of path.entries()) {
      parents.set(id, path[index + 1]);
      await captureNode(id);
    }
    return path;
  }
  /** Resolve raw lot and ancestry metadata for current rows and empty exact claim positions. */
  async function capturePosition(position: InventoryStockPositionKey): Promise<void> {
    if (position.placementNodeId !== undefined) await capturePath(position.placementNodeId);
    if (position.lotId === undefined) return;
    const identity = inventoryLotIdentity(position.itemId, position.lotId);
    if (!lotExpiry.has(identity)) {
      const lot = await (input.snapshot?.lots
        ? input.snapshot.lots(position.itemId, [position.lotId]).then(/** One item-qualified lot. */ rows => rows[0])
        : storage.readSegmentedLotDefinition({ itemId: position.itemId, lotId: position.lotId }));
      lotExpiry.set(identity, lot?.definition.expiresAtEpochMs);
    }
  }
  /** Use only the accepted raw metadata for current or trial ancestry. */
  function effectiveUseBy(position: InventoryStockPositionKey): number | undefined {
    return inventoryEffectiveUseByFromAncestry(
      position.lotId === undefined ? undefined : lotExpiry.get(inventoryLotIdentity(position.itemId, position.lotId)),
      position.placementNodeId === undefined ? [] : paths.get(position.placementNodeId) ?? [],
      /** An implicit place contributes no authored expiry. */
      (nodeId) => nodes[nodeId]?.definition.useByEpochMs,
    );
  }
  /** Trial destination ancestry is shared by every prospective moved position. */
  const destinationPath = destination === undefined ? [] : await capturePath(destination);
  /** Candidate carriers are the only sources whose topology can change during allocation. */
  const carrierIds = new Set<string>();
  /** Empty destination rows and prospective cargo paths discover newly matching claims. */
  const additionalQueries: InventoryReservationPositionQuery[] = [];
  for (const row of first.rows) {
    const key = row.position.key;
    const selector = memberSelectors.get(key.itemRevisionId);
    if (selector === undefined || key.placementNodeId === undefined || key.transferId !== undefined ||
        row.position.measurements.primary.quantity.amountMinor <= 0 || !inventoryScopedStockMatches(key, selector, row.ancestry)) continue;
    if (destination !== undefined) additionalQueries.push({ position: { ...key, placementNodeId: destination }, ancestry: destinationPath });
    if (key.serialId === undefined) continue;
    const identity = inventorySerialIdentity(key.itemId, key.serialId);
    let nodeId = bindings.get(identity);
    if (!bindings.has(identity)) {
      const serial = { itemId: key.itemId, serialId: key.serialId };
      nodeId = row.embodiedPlacementNodeId ?? (input.snapshot?.readSegmentedEmbodimentNodeId
        ? await input.snapshot.readSegmentedEmbodimentNodeId(serial)
        : await storage.readSegmentedEmbodimentNodeId(serial));
      bindings.set(identity, nodeId);
    }
    if (nodeId !== undefined) { carrierIds.add(nodeId); await capturePath(nodeId); }
  }
  /** Capture each physically affected cargo node only once when candidate carrier subtrees overlap. */
  const cargoNodes = new Set<string>();
  /** Raw direct contents are needed for signed emptiness even when they cannot become an allocation. */
  const cargoPositions = new Map<string, InventoryStockPosition>();
  /** Visit the candidate carrier subtrees once to capture affected cargo. */
  const pending = [...carrierIds];
  /** Pop actual nodes while preserving depth-first order for appended descendants. */
  for (let nodeId = pending.pop(); nodeId !== undefined; nodeId = pending.pop()) {
    if (cargoNodes.has(nodeId)) continue;
    cargoNodes.add(nodeId);
    // Empty descendants need metadata and direct edges; only actual stock and claims need full ancestry paths.
    await captureNode(nodeId);
    const childIds = await placement.childNodeIds(nodeId);
    children.set(nodeId, childIds);
    for (const childId of childIds) parents.set(childId, nodeId);
    for (const position of await positions.positionsByPlacement(nodeId)) cargoPositions.set(inventoryStockPositionIdentity(position.key), position);
    // Depletion only tests direct emptiness; a carrier transfer can change every descendant's claim scope and expiry.
    // The placement reader returns a dense child vector; this in-bounds reverse cursor preserves DFS order without copying it.
    if (destination !== undefined) for (let index = childIds.length - 1; index >= 0; index -= 1) pending.push(childIds[index]!);
  }
  for (const position of cargoPositions.values()) {
    await capturePosition(position.key);
    const ancestry = position.key.placementNodeId === undefined ? [] : paths.get(position.key.placementNodeId) ?? [];
    if (destination !== undefined) {
      /** Replace only a selected carrier's ancestry suffix while retaining its cargo path. */
      for (const [index, nodeId] of ancestry.entries()) {
        if (!carrierIds.has(nodeId)) continue;
        additionalQueries.push({ position: position.key, ancestry: [...ancestry.slice(0, index + 1), ...destinationPath] });
      }
    } else if (!rows.has(inventoryStockPositionIdentity(position.key))) {
      // Cargo cannot be selected from outside the member scope; its signed balance still forbids false emptiness.
      const useBy = effectiveUseBy(position.key);
      rows.set(inventoryStockPositionIdentity(position.key), { position, ancestry, ...(useBy === undefined ? {} : { effectiveUseByEpochMs: useBy }) });
    }
  }
  /** Full retained claim history remains distinct from compact stock-pool hold evidence. */
  const book = first.book;
  if (additionalQueries.length > 0) {
    const extra = await readInventoryReservationDependencies({ storage, ...capture, context: catalogContext, state: {},
      atEpochMs: input.atEpochMs, recordedAtEpochMs, needsStock: true, initialQueries: additionalQueries });
    for (const row of extra.rows) rows.set(inventoryStockPositionIdentity(row.position.key), row);
    mergeReservationDependencies(book, extra.book);
    claimCaptures.push(extra);
  }
  for (const row of rows.values()) await capturePosition(row.position.key);
  for (const reservation of Object.values(book.reservations)) {
    for (const nodeId of reservation.selector.placementNodeIds ?? []) await capturePath(nodeId);
    for (const nodeId of reservation.selector.withinPlacementNodeIds ?? []) await capturePath(nodeId);
    for (const allocation of reservation.allocations) await capturePosition(allocation.position);
  }
  // Historical claim rows may have different exact allocations from the current published row.
  for (const operation of Object.values(book.operations)) {
    for (const allocation of operation.reservationAfter.allocations) await capturePosition(allocation.position);
  }
  /** One deterministic revision index avoids rescanning other members or competing revisions per member. */
  const rowsByRevision = new Map<string, InventoryScopedStockPosition[]>();
  for (const row of rows.values()) {
    const revisionId = row.position.key.itemRevisionId;
    let revision = rowsByRevision.get(revisionId);
    if (revision === undefined) { revision = []; rowsByRevision.set(revisionId, revision); }
    revision.push(row);
  }
  for (const revision of rowsByRevision.values()) revision.sort(
    /** Match the canonical exact position order before the common policy chooser applies FIFO/FEFO. */
    (left, right) => compareInventoryIdentityText(inventoryStockPositionIdentity(left.position.key), inventoryStockPositionIdentity(right.position.key)),
  );
  /** Repeated member counterfactuals share their exact captured signed pool. */
  const memberPools = new Map<string, readonly InventoryScopedStockPosition[]>();
  const stock = createInventoryReservationStockContext({ rows: [...rows.values()],
    /** Shared paths include selected claims and empty allocated positions. */
    ancestry: (nodeId) => paths.get(nodeId) ?? [], effectiveUseByEpochMs: effectiveUseBy });
  return {
    stock,
    /** Match only the requested revision's complete signed pool with the shared selector owner. */
    memberRows: (selector) => {
      const identity = inventoryStockSelectorIdentity(selector);
      const retained = memberPools.get(identity);
      if (retained !== undefined) return retained;
      const selected: InventoryScopedStockPosition[] = [];
      for (const revisionId of selector.itemRevisionIds ?? []) {
        for (const row of rowsByRevision.get(revisionId) ?? []) if (inventoryScopedStockMatches(row.position.key, selector, row.ancestry)) selected.push(row);
      }
      memberPools.set(identity, selected);
      return selected;
    },
    /** Merge only same-cut selected claims; current recovery rows cannot fill historical absence. */
    reservationsAt: (atEpochMs) => {
      const selected = new Map<string, InventoryReservation>();
      for (const capture of claimCaptures) {
        for (const reservation of capture.reservationsAt(atEpochMs)) selected.set(reservation.reservationId, reservation);
      }
      return [...selected.values()].sort(/** Keep the shared planner's canonical claim order. */
        (left, right) => compareInventoryIdentityText(left.reservationId, right.reservationId));
    },
    /** Report bounded revision-wide presence without adding unrelated claims to feasibility. */
    hasUnallocatedReservations: (revisionId) => broadReservationRevisions.has(revisionId),
    placementNodes: nodes,
    /** Every selected node and ancestor has an accepted parent fact. */
    parentNodeId: (nodeId) => parents.get(nodeId),
    /** Only selected carrier physics may enumerate children; deficit planning uses complete selected revision rows. */
    childNodeIds: (nodeId) => {
      const retained = children.get(nodeId);
      if (retained === undefined) throw new Error(`Fungibility carrier '${nodeId}' is outside captured contents.`);
      return retained;
    },
    /** Retired bindings remain visible to the shared physical planner. */
    boundNodeId: (identity) => bindings.get(identity),
    /** Return raw lot expiry so trial ancestry can remove or add inherited cutoffs. */
    lotExpiresAtEpochMs: (position) => position.lotId === undefined ? undefined : lotExpiry.get(inventoryLotIdentity(position.itemId, position.lotId)),
  };
}

/** Merge only complete selected claim rows and their immutable lifecycle evidence at the same captured head. */
function mergeReservationDependencies(target: InventoryReservationBook, source: InventoryReservationBook): void {
  for (const row of Object.values(source.reservations)) setInventorySparseRecordValue(target.reservations, row.reservationId, row);
  for (const operation of Object.values(source.operations)) setInventorySparseRecordValue(target.operations, operation.operationId, operation);
}

/** Read-only preview inputs whose native dependency capture stays behind the grouped facade. */
export interface ReadInventoryScopedFungibilityPlanInput extends InventoryOperationRead, Omit<PlanInventoryFungibilityAllocationInput, "catalog" | "world" | "atEpochMs"> {
  /** Resolve omitted current time after this attempt captures its opening publication head. */
  readonly clock: InventoryClock;
  /** Explicit physical eligibility cut; omitted previews sample the clock on each attempt. */
  readonly atEpochMs?: number;
  /** Current durable adapter; explicit canonical adapters return undefined to the facade. */
  readonly storage: InventoryDurableStorage;
  /** Complete definitions only for intentional genesis configuration. */
  readonly configuredCatalog?: InventoryCatalog;
  /** Same publication policy used by the facade's ordinary physical commands. */
  readonly deficitPolicy?: InventoryDeficitPolicy;
}

/** Plan from one accepted native head, retrying contention without materializing a world. */
export async function readInventoryScopedFungibilityPlan(input: ReadInventoryScopedFungibilityPlanInput): Promise<InventoryFungibilityAllocationPlan | undefined> {
  const { storage, configuredCatalog, deficitPolicy, clock, ...request } = input;
  if (!inventoryStorageSupportsScopedFungibility(storage)) return undefined;
  if (!input.snapshot && storage.withInventoryReadSnapshot) return storage.withInventoryReadSnapshot(
    /** Let the enclosing report verify or retry all member selectors together. */
    snapshot => readInventoryScopedFungibilityPlan({ ...input, snapshot }));
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const catalogContext = await prepareInventoryScopedCatalog({ storage, ...(input.snapshot && { snapshot: input.snapshot }),
      ...(configuredCatalog === undefined ? {} : { configuredCatalog }),
      keys: [{ kind: InventoryCatalogRecordKind.FungibilityRevision, id: request.fungibilityRevisionId }] });
    try {
      /** Each accepted head gets its own current cut; explicit physical and claim times remain unchanged. */
      const attemptRequest = { ...request, atEpochMs: request.atEpochMs ?? clock.nowEpochMs() };
      const context = await readInventoryScopedFungibilityContext({ ...attemptRequest, storage, catalogContext });
      const result = planInventoryFungibilityAllocationInContext({ ...attemptRequest, context, catalog: catalogContext.catalog }, deficitPolicy);
      if (!input.snapshot && !inventoryPublicationHeadsMatch(catalogContext.head, await storage.readSegmentedStockHead())) continue;
      return result;
    } catch (error) {
      if (error instanceof InventoryCatalogRevisionConflictError) continue;
      try {
        if (!input.snapshot && !inventoryPublicationHeadsMatch(catalogContext.head, await storage.readSegmentedStockHead())) continue;
      } catch {
        // A failed diagnostic read cannot establish a conflict or replace the planning failure.
        throw error;
      }
      throw error;
    }
  }
  throw new Error("Inventory fungibility preview could not capture one published revision after 8 attempts.");
}

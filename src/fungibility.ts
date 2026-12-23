import type { InventoryCatalogLookup } from "./catalog-lookup.js";
import {
  inventoryTransferCreditIsAdmissible,
  positionHasUnfixedIndependentMeasuredContents as hasUnfixedIndependentMeasuredContents,
} from "./stock-amount-rules.js";
import {
  allocateWorkingInventory,
  compareWorkingAllocationCandidates,
  inventoryAllocationCandidateCapacity,
  InventoryAllocationMethod,
  InventoryExactAllocationLimitError,
  type InventoryAllocation,
  type InventoryWorkingAllocationCandidate,
} from "./allocation.js";
import {
  resolveInventoryAmount,
  type InventoryAmount,
} from "./amounts.js";
import {
  type InventoryFungibilityMemberDefinition,
  type InventoryFungibilityPoolDefinitionRevision,
  type InventoryFungibilityRevisionId,
  type InventoryItemDefinitionRevision,
} from "./catalog.js";
import { assertInventoryEpochMilliseconds, InventoryEventKind } from "./events.js";
import { compareInventoryIdentityText } from "./ordering.js";
import {
  addInventoryMeasurements,
  inventoryMeasurementAt,
  inventoryMeasurementsAreZero,
  scalarInventoryMeasurements,
  subtractInventoryMeasurements,
  zeroInventoryMeasurements,
  type InventoryMeasurementVector,
} from "./measurements.js";
import {
  inventoryLotIdentity,
  inventorySerialIdentity,
  inventoryStockPositionIdentity,
  normalizeInventoryStockPositionKey,
  type InventoryStockPosition,
  type InventoryStockPositionKey,
  type ItemRevisionId,
} from "./model.js";
import {
  createInventorySparseRecord,
  inventorySparseRecordHas,
  inventorySparseRecordValue,
  setInventorySparseRecordValue,
} from "./sparse-record.js";
import {
  assertInventoryPolicyCanPickAroundIndependentHold,
  inventoryAllocationPoolSelector,
  inventoryAmountForPrimaryAllocation,
  inventoryStockPoolRowsFromProjection,
  prepareInventoryPolicyAllocationPool,
} from "./picking.js";
import {
  inventoryPlacementAncestry,
  inventoryPlacementNodesChildrenFirstFromParents,
  planInventoryPlacementChanges,
  type InventoryPlacementChange,
} from "./placement.js";
import { assertInventoryStockPlacementAcceptsStock } from "./placement-contents.js";
import { inventoryMeasurementChangeFitsStorage } from "./measurement-totals.js";
import {
  findInventoryPositions,
  InventoryDeficitPolicy,
  type InventoryProjectionState,
  type InventoryProjectedPlacementNodeDefinition,
} from "./projection.js";
import { InventoryReservationFeasibilityLimitError } from "./reservation-feasibility-limit.js";
import {
  createIndexedInventoryReservationStockContext,
  inventoryReservationStockContext,
  type InventoryReservationStockContext,
} from "./reservation-stock.js";
import {
  InventoryReservationFeasibilityStatus,
  inspectWorkingInventoryReservationFeasibility,
  inventoryReservationIsActiveAt,
  inventoryReservationsAt,
  type InventoryReservation,
  type InventoryReservationBook,
} from "./reservations.js";
import {
  compareQuantity,
  convertQuantityByReferenceExact,
  integerAtDecimals,
  MAXIMUM_QUANTITY_DECIMALS,
  negateQuantity,
  positiveQuantity,
  quantity,
  quantityIsWholeMultipleOf,
  type Quantity,
} from "./quantity.js";
import {
  addExactQuantityDigits,
  compareWorkingQuantities,
  inventoryQuantityChangeFitsStorage,
  InventoryQuantityRepresentationError,
  leastCommonWorkingQuantityMultiple,
  materializeInventoryWorkingQuantity,
  quantityGreatestCommonDivisor,
  storableQuantityDigits,
  workingQuantityAtDecimals,
  type ExactQuantityDigits,
  type InventoryWorkingQuantity,
} from "./quantity-storage.js";
import {
  inventoryStockPositionMatchesNormalizedSelector,
  normalizeInventoryStockSelector,
  type InventoryStockSelector,
  type InventoryPlacementScope,
} from "./selectors.js";
import type { InventoryScopedStockPosition, InventorySubtreeStockPostings } from "./stock-scope.js";
import { inventoryEffectiveUseByFromAncestry } from "./usability.js";
import type { InventoryWorldState } from "./world.js";
import { inventoryConservedArrivalCanSettleDeficit } from "./stock-age.js";

/** Common position dimensions applied independently to every exact pool member item. */
export type InventoryFungibilityScope = Omit<
  InventoryStockSelector,
  "itemId" | "itemRevisionIds"
>;

/** How a candidate allocation changes claim capacity during reservation-safe planning. */
export enum InventoryFungibilityReservationEffectKind {
  /** Selected stock leaves the eligible physical world, as with issue or scrap. */
  Deplete = "deplete",
  /** Selected stock moves to another direct placement while retaining every other dimension. */
  Transfer = "transfer",
}

/** Claim-feasibility effect used by one pure fungibility allocation preview. */
export interface InventoryFungibilityReservationEffect {
  /** Deplete or direct-placement-transfer semantics. */
  readonly kind: InventoryFungibilityReservationEffectKind;
  /** Required destination for Transfer and forbidden for Deplete. */
  readonly toPlacementNodeId?: string;
}

/** Normalize one common pool scope through the same selector rules used by ordinary stock. */
export function normalizeInventoryFungibilityScope(
  scope: InventoryFungibilityScope
): InventoryFungibilityScope {
  const normalized = normalizeInventoryStockSelector({
    ...scope,
    itemId: "inventoryonce-fungibility-scope",
  });
  const { itemId, itemRevisionIds, ...result } = normalized;
  void itemId;
  void itemRevisionIds;
  return result;
}

/** Stable common-scope identity used by idempotent fungibility operations. */
export function inventoryFungibilityScopeIdentity(
  scope: InventoryFungibilityScope
): string {
  return JSON.stringify(normalizeInventoryFungibilityScope(scope));
}

/** Exact contribution of one retained member revision to one pool summary. */
export interface InventoryFungibilityMemberSummary {
  /** Exact member definition used for conversion. */
  readonly member: InventoryFungibilityMemberDefinition;
  /** Stable physical item identity behind this exact revision. */
  readonly itemId: string;
  /** Signed net member-axis quantity: physical stock minus recorded deficit. */
  readonly memberQuantity: Quantity;
  /** Positive physical member-axis quantity across selected positions. */
  readonly physicalMemberQuantity: Quantity;
  /** Positive recorded-deficit magnitude on the member axis. */
  readonly deficitMemberQuantity: Quantity;
  /** Signed net common-basis contribution. */
  readonly poolQuantity: Quantity;
  /** Positive physical common-basis contribution. */
  readonly physicalPoolQuantity: Quantity;
  /** Positive deficit common-basis contribution. */
  readonly deficitPoolQuantity: Quantity;
  /** Exact underlying positions; member identity is never replaced by pool identity. */
  readonly positions: readonly InventoryStockPosition[];
}

/** Derived revision-frozen common-basis view over exact member stock. */
export interface InventoryFungibilitySummary {
  /** Exact immutable pool revision used for every conversion. */
  readonly definition: InventoryFungibilityPoolDefinitionRevision;
  /** Common dimensions applied to each exact member selector. */
  readonly scope: InventoryFungibilityScope;
  /** Signed net common-basis quantity across all member positions. */
  readonly total: Quantity;
  /** Positive physical common-basis quantity. */
  readonly physicalTotal: Quantity;
  /** Positive recorded-deficit magnitude in the common basis. */
  readonly deficitTotal: Quantity;
  /** Member breakdown sorted by exact item revision identity. */
  readonly members: readonly InventoryFungibilityMemberSummary[];
}

/** Inputs for deriving one exact pool summary from current physical truth. */
export interface SummarizeInventoryFungibilityInput {
  /** Frozen retained catalogue containing the exact pool/member revisions. */
  readonly catalog: InventoryCatalogLookup;
  /** Current rebuildable physical stock projection. */
  readonly projection: InventoryProjectionState;
  /** Exact pool revision; active pointers are resolved before durable operations. */
  readonly fungibilityRevisionId: InventoryFungibilityRevisionId;
  /** Optional common stock dimensions such as placement/status/owner. */
  readonly scope?: InventoryFungibilityScope;
}

/** Pool summary inputs with exact physical rows captured outside the aggregation owner. */
export interface SummarizeInventoryFungibilityFromPositionsInput
  extends Omit<SummarizeInventoryFungibilityInput, "projection"> {
  /** Read all signed rows matching the normalized selector, including hierarchy, in
   * position-identity order from the same captured publication as the catalogue. */
  readonly positionsForSelector:
    (selector: InventoryStockSelector) => readonly InventoryStockPosition[];
}

/** Summarize a real physical projection through the shared member-axis pool aggregation. */
export function summarizeInventoryFungibility({
  catalog,
  projection,
  fungibilityRevisionId,
  scope = {},
}: SummarizeInventoryFungibilityInput): InventoryFungibilitySummary {
  return summarizeInventoryFungibilityFromPositions({
    /** Retain the catalogue published with the physical projection. */
    catalog,
    /** Resolve the same exact pool revision in the shared owner. */
    fungibilityRevisionId,
    /** Normalize the caller's common scope inside the shared owner. */
    scope,
    /** Read exact matching rows from the real projection in identity order. */
    positionsForSelector: (selector) => findInventoryPositions(projection, selector),
  });
}

/** Aggregate selected member-axis quantities without merging or rewriting item identities. */
export function summarizeInventoryFungibilityFromPositions({
  catalog,
  positionsForSelector,
  fungibilityRevisionId,
  scope = {},
}: SummarizeInventoryFungibilityFromPositionsInput): InventoryFungibilitySummary {
  const definition = catalog.fungibilityRevision(fungibilityRevisionId);
  const normalizedScope = normalizeInventoryFungibilityScope(scope);
  /** Pool totals stay wide until every member contributes. */
  const total: ExactQuantityDigits = { minor: 0n, decimals: 0 };
  const physicalTotal: ExactQuantityDigits = { minor: 0n, decimals: 0 };
  const deficitTotal: ExactQuantityDigits = { minor: 0n, decimals: 0 };
  const members: InventoryFungibilityMemberSummary[] = [];
  for (const member of definition.members) {
    const item = catalog.itemRevision(member.itemRevisionId);
    const selector = inventoryFungibilityMemberSelector(item, normalizedScope);
    const positions = positionsForSelector(selector);
    /** Separate signed, physical, and deficit measures for this exact member. */
    const memberTotal: ExactQuantityDigits = { minor: 0n, decimals: 0 };
    const physicalMember: ExactQuantityDigits = { minor: 0n, decimals: 0 };
    const deficitMember: ExactQuantityDigits = { minor: 0n, decimals: 0 };
    for (const position of positions) {
      const measured = inventoryMeasurementAt(
        position.measurements,
        member.measurementAxisId,
        member.memberQuantity.unit
      );
      const minor = BigInt(measured.amountMinor);
      addExactQuantityDigits(memberTotal, minor, measured.decimals);
      if (minor < 0n) addExactQuantityDigits(deficitMember, -minor, measured.decimals);
      else addExactQuantityDigits(physicalMember, minor, measured.decimals);
    }
    const memberQuantity = storeFungibilityTotal(memberTotal, member.memberQuantity.unit);
    const physicalMemberQuantity = storeFungibilityTotal(physicalMember, member.memberQuantity.unit);
    const deficitMemberQuantity = storeFungibilityTotal(deficitMember, member.memberQuantity.unit);
    const poolQuantity = convertQuantityByReferenceExact(
      memberQuantity,
      member.memberQuantity,
      member.poolQuantity
    );
    const physicalPoolQuantity = convertQuantityByReferenceExact(
      physicalMemberQuantity,
      member.memberQuantity,
      member.poolQuantity
    );
    const deficitPoolQuantity = convertQuantityByReferenceExact(
      deficitMemberQuantity,
      member.memberQuantity,
      member.poolQuantity
    );
    addExactQuantityDigits(total, BigInt(poolQuantity.amountMinor), poolQuantity.decimals);
    addExactQuantityDigits(physicalTotal, BigInt(physicalPoolQuantity.amountMinor), physicalPoolQuantity.decimals);
    addExactQuantityDigits(deficitTotal, BigInt(deficitPoolQuantity.amountMinor), deficitPoolQuantity.decimals);
    members.push({
      member,
      itemId: item.itemId,
      memberQuantity,
      physicalMemberQuantity,
      deficitMemberQuantity,
      poolQuantity,
      physicalPoolQuantity,
      deficitPoolQuantity,
      positions,
    });
  }
  members.sort(
    /** Keep the public member breakdown in exact item-revision identity order. */
    (left, right) =>
      compareInventoryIdentityText(
        left.member.itemRevisionId,
        right.member.itemRevisionId
      )
  );
  return {
    definition,
    scope: normalizedScope,
    total: storeFungibilityTotal(total, definition.basisUnit),
    physicalTotal: storeFungibilityTotal(physicalTotal, definition.basisUnit),
    deficitTotal: storeFungibilityTotal(deficitTotal, definition.basisUnit),
    members,
  };
}

/** Store a completed pool or member total at its exact representable scale. */
function storeFungibilityTotal({ minor, decimals }: ExactQuantityDigits, unit: Quantity["unit"]): Quantity {
  const stored = storableQuantityDigits(minor, decimals);
  if (stored === undefined) throw new Error("Fungibility total exceeds the safe integer storage range.");
  return quantity({ ...stored, unit });
}

/** Exact selected member line produced by common-basis allocation. */
export interface InventoryFungibilityAllocationLine {
  /** Exact member item revision whose physical stock was selected. */
  readonly itemRevisionId: ItemRevisionId;
  /** Exact physical source position retained in the eventual stock event. */
  readonly position: InventoryStockPositionKey;
  /** Normal public member amount accepted by issue/transfer/scrap commands. */
  readonly amount: InventoryAmount;
  /** Exact selected amount on the member measurement axis. */
  readonly memberQuantity: Quantity;
  /** Exact common-basis contribution of this selected line. */
  readonly poolQuantity: Quantity;
  /** Time this exact position entered its current uninterrupted positive layer. */
  readonly layerStartedAtEpochMs: number;
  /** Effective lot/placement-ancestry use-by used by FEFO when known. */
  readonly expiresAtEpochMs?: number;
}

/** Exact deterministic allocation of one common-basis pool request. */
export interface InventoryFungibilityAllocationPlan {
  /** Exact immutable pool revision used for all conversions. */
  readonly definition: InventoryFungibilityPoolDefinitionRevision;
  /** Common position dimensions applied independently to every member. */
  readonly scope: InventoryFungibilityScope;
  /** Exact requested common-basis quantity. */
  readonly requested: Quantity;
  /** Exact selected member lines in FIFO/FEFO order. */
  readonly lines: readonly InventoryFungibilityAllocationLine[];
  /** Exact common-basis quantity not fulfilled. */
  readonly shortfall: Quantity;
  /** True when otherwise-positive expired member stock was excluded. */
  readonly expiredStockWasExcluded: boolean;
  /** True when exact pool reference or physical stock increments limited the allocation. */
  readonly incrementBlockedStock: boolean;
  /** True when an exact member assignment existed but current claims rejected it. */
  readonly allocationConstraintBlockedStock: boolean;
  /** True when broad member-item claims remain protected only by final feasibility checking. */
  readonly unallocatedReservationsPresent: boolean;
}

/** Inputs for previewing or durably planning one cross-item pool allocation. */
export interface PlanInventoryFungibilityAllocationInput {
  /** Frozen catalogue containing exact pool/member/package definitions. */
  readonly catalog: InventoryCatalogLookup;
  /** Fully published world used for physical stock and active claims. */
  readonly world: InventoryWorldState;
  /** Exact pool revision; an active pointer must be resolved before the operation starts. */
  readonly fungibilityRevisionId: InventoryFungibilityRevisionId;
  /** Exact requested quantity in the pool basis unit. */
  readonly requested: Quantity;
  /** FIFO or FEFO ordering applied globally across member positions. */
  readonly method: InventoryAllocationMethod;
  /** Physical authority time for lot/placement-ancestry use-by checks. */
  readonly atEpochMs: number;
  /** Claim-book authority time; defaults to `at` for pure previews. */
  readonly reservationAtEpochMs?: number;
  /** How selected stock should affect claim feasibility; defaults to depletion. */
  readonly reservationEffect?: InventoryFungibilityReservationEffect;
  /** Optional common stock dimensions such as one source direct placement. */
  readonly scope?: InventoryFungibilityScope;
  /** Explicit override permitting expired member stock. */
  readonly allowExpiredLots?: boolean;
  /** Physical-truth override allowing exact allocated rows to remain candidates. */
  readonly allowAllocatedStock?: boolean;
}

/** Captured physical, claim, and placement dependencies for the shared fungibility planner. */
export interface InventoryFungibilityContext {
  /** Complete signed member pools selected before lot, package, or owner filtering. */
  readonly memberRows:
    (selector: InventoryStockSelector) => readonly InventoryScopedStockPosition[];
  /** Signed candidate, destination, competing-claim, and carrier-content rows with complete selected indexes. */
  readonly stock: InventoryReservationStockContext;
  /** Resolve full captured claims only when a member needs them, at the supplied lifecycle authority time. */
  readonly reservationsAt: (atEpochMs: number) => readonly InventoryReservation[];
  /** Revision-wide broad presence at the captured claim cut when quantitative evidence is scoped. */
  readonly hasUnallocatedReservations?: (itemRevisionId: string) => boolean;
  /** Captured retirement, destination-policy, and use-by metadata for every selected before/after path. */
  readonly placementNodes: Readonly<Record<string, InventoryProjectedPlacementNodeDefinition>>;
  /** Exact captured direct parent for each selected carrier and ancestor; undefined means unplaced. */
  readonly parentNodeId: (nodeId: string) => string | undefined;
  /** Complete immediate children for selected carrier contents, pre-event cargo, and claim-scope traversal. */
  readonly childNodeIds: (nodeId: string) => readonly string[];
  /** Optional complete topology postings; selected contexts use their complete revision rows. */
  readonly deficitChildren?: (nodeId: string) => InventorySubtreeStockPostings;
  /** Retained serial binding, including bindings reserved by retired placement nodes. */
  readonly boundNodeId: (serialIdentity: string) => string | undefined;
  /** Lot-only expiry for existing and empty exact positions; trial ancestry supplies placement cutoffs. */
  readonly lotExpiresAtEpochMs: (position: InventoryStockPositionKey) => number | undefined;
}

/** Fungibility planning inputs whose physical dependencies were captured before synchronous allocation. */
export interface PlanInventoryFungibilityInContextInput
  extends Omit<PlanInventoryFungibilityAllocationInput, "world"> {
  /** Complete selected facts at one accepted publication, including pre-event claim competition. */
  readonly context: InventoryFungibilityContext;
}

/** Private evidence tying one pool candidate back to its member and exact stock line. */
interface InventoryFungibilityCandidateEvidence {
  /** Exact pool member conversion. */
  readonly member: InventoryFungibilityMemberDefinition;
  /** Exact item revision behind this member. */
  readonly item: InventoryItemDefinitionRevision;
  /** Current exact physical position. */
  readonly position: InventoryStockPosition;
  /** Single-item policy evidence used for ordering and use-by. */
  readonly source: InventoryWorkingAllocationCandidate;
}

/** Plan cross-item FIFO/FEFO allocation while every selected line retains real item identity. */
export function planInventoryFungibilityAllocation(
  input: PlanInventoryFungibilityAllocationInput
): InventoryFungibilityAllocationPlan {
  return planInventoryFungibilityAllocationInContext(fungibilityPlanningInputFromWorld(input));
}

/** Preview against the facade's configured publication rule without widening the pure planning API. */
export function planInventoryFungibilityPreview(
  input: PlanInventoryFungibilityAllocationInput,
  deficitPolicy: InventoryDeficitPolicy,
): InventoryFungibilityAllocationPlan {
  return planInventoryFungibilityAllocationInContext(fungibilityPlanningInputFromWorld(input), deficitPolicy);
}

/** Prefer a pick that preserves claim capacity before falling back to physical stock. */
export function planInventoryFungibilityRecordingAllocation(
  input: PlanInventoryFungibilityAllocationInput,
  deficitPolicy: InventoryDeficitPolicy,
): InventoryFungibilityAllocationPlan {
  return planInventoryFungibilityRecordingAllocationInContext(fungibilityPlanningInputFromWorld(input), deficitPolicy);
}

/** Plan exact member lines from captured facts, with an optional configured publication policy. */
export function planInventoryFungibilityAllocationInContext(
  input: PlanInventoryFungibilityInContextInput,
  deficitPolicy?: InventoryDeficitPolicy,
): InventoryFungibilityAllocationPlan {
  return planInventoryFungibilityAllocationWithHolds(input, false, deficitPolicy);
}

/** Apply the same claim-preserving recording preference and physical fallback to captured facts. */
export function planInventoryFungibilityRecordingAllocationInContext(
  input: PlanInventoryFungibilityInContextInput,
  deficitPolicy: InventoryDeficitPolicy,
): InventoryFungibilityAllocationPlan {
  if (input.allowAllocatedStock) return planInventoryFungibilityAllocationWithHolds(input, true, deficitPolicy);
  try {
    const preferred = planInventoryFungibilityAllocationWithHolds(input, true, deficitPolicy);
    if (preferred.shortfall.amountMinor === 0) return preferred;
  } catch (error) {
    // Either advisory search can run out of budget before it finds a claim-preserving pick.
    if (!(error instanceof InventoryReservationFeasibilityLimitError) &&
        !(error instanceof InventoryExactAllocationLimitError)) throw error;
  }
  return planInventoryFungibilityAllocationWithHolds({ ...input, allowAllocatedStock: true }, true, deficitPolicy);
}

/** Adapt a real published world without reconstructing claims or copying unrelated physical records. */
function fungibilityPlanningInputFromWorld({
  world,
  ...input
}: PlanInventoryFungibilityAllocationInput): PlanInventoryFungibilityInContextInput {
  const projection = world.projection;
  return {
    ...input,
    /** Every reader closes over this same real published projection and claim book. */
    context: {
      /** Read the complete signed pool and its captured ordering/use-by evidence. */
      memberRows: (selector) => inventoryStockPoolRowsFromProjection(projection, selector),
      /** Reuse canonical physical indexes and expiry ownership directly. */
      stock: inventoryReservationStockContext(projection),
      /** Preserve deferred lifecycle reconstruction until member preparation needs claims. */
      reservationsAt: (atEpochMs) => inventoryReservationsAt(world.reservations, atEpochMs),
      /** Retain the exact published policy and use-by metadata. */
      placementNodes: projection.placementNodes,
      /** Read only the selected direct edge. */
      parentNodeId: (nodeId) => inventorySparseRecordValue(projection.placement.relationByNodeId, nodeId)?.parentNodeId,
      /** Read only the selected node's immediate children. */
      childNodeIds: (nodeId) => inventorySparseRecordValue(projection.placement.childNodeIdsByParentNodeId, nodeId) ?? [],
      /** Canonical state has complete postings for the bounded hierarchy chooser. */
      deficitChildren: (nodeId) => {
        const ids = inventorySparseRecordValue(projection.placement.childNodeIdsByParentNodeId, nodeId) ?? [];
        return { size: ids.length, ids };
      },
      /** Preserve retired serial reservations as well as live bindings. */
      boundNodeId: (identity) => inventorySparseRecordValue(projection.placementNodeIdByEmbodiedSerialIdentity, identity),
      /** Keep raw lot expiry separate from ancestry that a trial may change. */
      lotExpiresAtEpochMs: (position) => position.lotId === undefined ? undefined : inventorySparseRecordValue(
        projection.lots, inventoryLotIdentity(position.itemId, position.lotId),
      )?.definition.expiresAtEpochMs,
    },
  };
}

/** Plan against the same exact members while applying the recording-specific hold preference. */
function planInventoryFungibilityAllocationWithHolds({
  catalog,
  context,
  fungibilityRevisionId,
  requested,
  method,
  atEpochMs,
  reservationAtEpochMs = atEpochMs,
  reservationEffect = {
    kind: InventoryFungibilityReservationEffectKind.Deplete,
  },
  scope = {},
  allowExpiredLots = false,
  allowAllocatedStock = false,
}: PlanInventoryFungibilityInContextInput, recording: boolean, deficitPolicy?: InventoryDeficitPolicy): InventoryFungibilityAllocationPlan {
  assertInventoryEpochMilliseconds(atEpochMs, "fungibility allocation authority time");
  assertInventoryEpochMilliseconds(
    reservationAtEpochMs,
    "fungibility allocation reservation authority time"
  );
  validateFungibilityReservationEffect(reservationEffect);
  const definition = catalog.fungibilityRevision(fungibilityRevisionId);
  const normalizedScope = normalizeInventoryFungibilityScope(scope);
  positiveQuantity(requested, "Fungibility allocation request");
  if (requested.unit !== definition.basisUnit) {
    throw new Error(
      `Fungibility allocation request must use basis unit '${definition.basisUnit}'.`
    );
  }
  const toPlacementNodeId = reservationEffect.toPlacementNodeId;
  // Every pick for this transfer would post direct stock to the same destination.
  if (toPlacementNodeId !== undefined) {
    assertInventoryStockPlacementAcceptsStock(context.placementNodes, toPlacementNodeId);
  }
  // Common-basis candidates retained across all member planning passes.
  const candidates: InventoryWorkingAllocationCandidate[] = [];
  // Per-position member evidence retained to map allocator output back to source identity.
  const evidenceByPosition = new Map<
    string,
    InventoryFungibilityCandidateEvidence
  >();
  // Remember whether any member excluded otherwise-positive expired stock.
  let expiredStockWasExcluded = false;
  // Remember whether any member was blocked by intact package or serial increments.
  let incrementBlockedStock = false;
  /** Earliest row whose physical increment could displace a later completed pick. */
  let firstIndivisibleSource: InventoryWorkingAllocationCandidate | undefined;
  /** Member stock left over after enforcing the combined pool and physical increments. */
  let discardedIncrementCapacity = false;
  /** Reuse the scoped member capacity only if a shortfall needs an increment diagnosis. */
  const memberStock: FungibilityMemberStock[] = [];
  // Remember whether any active member reservation remained broad rather than position-bound.
  let unallocatedReservationsPresent = false;
  /** A selected member may require explicit lines if unheld stock cannot fill the request. */
  let selectedIndependentHold = false;
  /** A transfer also needs to materialize its destination balance. */
  const simulatesDestination = reservationEffect.kind === InventoryFungibilityReservationEffectKind.Transfer;
  /** Resolve the destination's ancestors once if the pool can move an embodied node. */
  let transferDestinationAncestors: ReadonlySet<string> | undefined;
  /** Claim revisions affected when cargo gains or loses usable stock. */
  const expirySensitiveClaimRevisions = new Set<string>();
  /** Whether a transfer trial needs to account for claims affected by placement ancestry. */
  let protectsPlacementClaims = false;
  /** Only pools containing embodied depletion candidates need to inspect selected carriers. */
  let hasDepletionCarrierCandidates = false;
  /** Transfer exclusions are local; carrier depletion depends on the complete selected debit. */
  const canSelectPosition = (position: InventoryStockPositionKey): boolean => {
    if (simulatesDestination && position.placementNodeId === toPlacementNodeId) return false;
    if (position.serialId === undefined) return true;
    const carrierNodeId = context.boundNodeId(inventorySerialIdentity(position.itemId, position.serialId));
    if (carrierNodeId === undefined) return true;
    if (toPlacementNodeId === undefined) {
      hasDepletionCarrierCandidates = true;
      return true;
    }
    transferDestinationAncestors ??= new Set(fungibilityPlacementAncestry(context.stock.placement, toPlacementNodeId));
    if (transferDestinationAncestors.has(carrierNodeId)) return false;
    protectsPlacementClaims ||= expirySensitiveClaimRevisions.size > 0;
    return true;
  };
  /** One timed snapshot indexed by member revision for preparation and feasibility. */
  const claimsByRevision = new Map<string, InventoryReservation[]>();
  /** Defer claim reconstruction until a member actually needs preparation. */
  let timedClaims: readonly InventoryReservation[] | undefined;

  for (const member of definition.members) {
    const item = catalog.itemRevision(member.itemRevisionId);
    if (member.measurementAxisId !== item.primaryAxis.axisId) {
      throw new Error(
        `Automatic fungibility allocation requires member '${member.itemRevisionId}' to use its primary axis; select exact measured lines for independent-axis fungibility.`
      );
    }
    const selector = inventoryFungibilityMemberSelector(item, normalizedScope);
    const selection = { item, selector };
    const positions = context.memberRows(inventoryAllocationPoolSelector(selection));
    if (!recording) {
      // The signed pool already applies subtree selection. Check the remaining scope before reading member holds.
      const { withinPlacementNodeIds: _withinPlacementNodeIds, ...directSelector } = selector;
      if (!positions.some(
        /** Only matching positive physical stock can contribute preview picks. */
        ({ position }) => position.key.transferId === undefined && position.key.placementNodeId !== undefined &&
          position.measurements.primary.quantity.amountMinor > 0 &&
          inventoryStockPositionMatchesNormalizedSelector(position.key, directSelector)
      )) continue;
    }
    if (timedClaims === undefined) {
      timedClaims = context.reservationsAt(reservationAtEpochMs);
      const memberRevisionIds = new Set<string>();
      for (const poolMember of definition.members) memberRevisionIds.add(poolMember.itemRevisionId);
      for (const reservation of timedClaims) {
        if (!inventoryReservationIsActiveAt(reservation, reservationAtEpochMs)) continue;
        if (memberRevisionIds.has(reservation.itemRevisionId)) {
          const claims = claimsByRevision.get(reservation.itemRevisionId);
          if (claims === undefined) claimsByRevision.set(reservation.itemRevisionId, [reservation]);
          else claims.push(reservation);
        }
        if (toPlacementNodeId === undefined || allowAllocatedStock) continue;
        protectsPlacementClaims ||= reservation.selector.withinPlacementNodeIds !== undefined;
        if (reservation.allowExpiredStock !== true) expirySensitiveClaimRevisions.add(reservation.itemRevisionId);
      }
    }
    const { candidateResult, deficitAdjusted } = prepareInventoryPolicyAllocationPool({
      catalog,
      selection,
      pool: { positions, reservations: claimsByRevision.get(member.itemRevisionId) ?? [] },
      method,
      atEpochMs,
      reservationAtEpochMs,
      allowExpiredLots,
      allowAllocatedStock,
      canSelectPosition,
    });
    expiredStockWasExcluded =
      expiredStockWasExcluded || deficitAdjusted.expiredStockWasExcluded;
    unallocatedReservationsPresent =
      unallocatedReservationsPresent ||
      candidateResult.unallocatedReservationsPresent ||
      context.hasUnallocatedReservations?.(member.itemRevisionId) === true;
    selectedIndependentHold ||= candidateResult.selectedIndependentHold;
    memberStock.push({ member, candidates: deficitAdjusted.candidates });
    // Convert each eligible row separately. The sum is needed only by the common-basis allocator.
    for (const source of deficitAdjusted.candidates) {
      const identity = inventoryStockPositionIdentity(source.position);
      const position = context.stock.positions[identity];
      if (position === undefined) {
        throw new Error(
          "Fungibility member candidate disappeared from the reviewed world."
        );
      }
      // Record evidence even when capacity rounds down to zero so increment diagnostics can check claim feasibility.
      evidenceByPosition.set(identity, { member, item, position, source });
      const capacity = inventoryAllocationCandidateCapacity(source);
      incrementBlockedStock ||= capacity.incrementBlockedStock;
      if (capacity.quantity.amountMinor === 0) continue;
      const previousCandidateCount = candidates.length;
      const discardedCapacity = addFungibilityCandidate({
        catalog,
        position,
        member,
        item,
        source,
        memberAvailable: capacity.quantity,
        candidates,
      });
      if (source.allocationIncrement !== undefined && candidates.length > previousCandidateCount &&
          (firstIndivisibleSource === undefined || compareWorkingAllocationCandidates(source, firstIndivisibleSource, method) < 0)) {
        firstIndivisibleSource = source;
      }
      discardedIncrementCapacity ||= discardedCapacity;
    }
  }

  /** Cache claim shortage baselines by the revision sets tried during allocation. */
  const earlierShortagesByRevisionSet = new Map<string, ReadonlyMap<string, InventoryWorkingQuantity>>();
  /** Find shortages in the same revision scope, claim book, and authority time as the trial. */
  const readEarlierShortages = (
    itemRevisionIds: ReadonlySet<string>,
    book: InventoryReservationBook
  ): ReadonlyMap<string, InventoryWorkingQuantity> => {
    const revisionSetKey = JSON.stringify([...itemRevisionIds].sort());
    const cached = earlierShortagesByRevisionSet.get(revisionSetKey);
    if (cached !== undefined) return cached;
    const earlierShortages = new Map<string, InventoryWorkingQuantity>();
    const before = inspectWorkingInventoryReservationFeasibility({
      catalog, projection: context.stock, book, atEpochMs: reservationAtEpochMs,
    });
    for (const group of before.groups) {
      const first = group.reservationIds[0];
      if (first !== undefined) earlierShortages.set(first, group.shortage);
    }
    earlierShortagesByRevisionSet.set(revisionSetKey, earlierShortages);
    return earlierShortages;
  };
  /** Track claims only when this plan needs to preserve their current capacity. */
  const preservesClaims = !allowAllocatedStock && (claimsByRevision.size > 0 || protectsPlacementClaims);
  /** Only a physically valid exact pick can establish that claims prevented allocation. */
  let exactPickRejectedByClaims = false;
  /** Test a trial before publication, rejecting only expected exact storage-range failures. */
  const createAcceptAllocations = (allowMeasuredSplitForAdvisory: boolean) =>
    /** Keep legal source and destination balances and, when requested, existing claim capacity. */
    (allocations: readonly InventoryAllocation[]): boolean => {
      try {
        /** Carrier-free depletion keeps the balance-only trial even when an unselected carrier is in the pool. */
        const checksCarrierDepletion = hasDepletionCarrierCandidates && allocations.some(
          /** Resolve embodiment only for selected serialized stock. */
          ({ position }) => position.serialId !== undefined &&
            context.boundNodeId(inventorySerialIdentity(position.itemId, position.serialId)) !== undefined);
        if (!allowMeasuredSplitForAdvisory && !preservesClaims && !simulatesDestination && !checksCarrierDepletion) {
          return fungibilityIssueBalancesAreStorable({ catalog, allocations, evidenceByPosition });
        }
        const fit = fungibilityAllocationFitsStock({
          catalog, context, reservationAtEpochMs, reservationEffect, deficitPolicy, allocations,
          evidenceByPosition, claimsByRevision, timedClaims: timedClaims ?? [], readEarlierShortages, preservesClaims,
          protectsPlacementClaims, expirySensitiveClaimRevisions, allowMeasuredSplitForAdvisory,
        });
        if (!allowMeasuredSplitForAdvisory && fit === "claims-blocked") exactPickRejectedByClaims = true;
        return fit === "fits";
      } catch (error) {
        if (error instanceof InventoryQuantityRepresentationError) return false;
        throw error;
      }
    };
  /** Retain only the physical capacity that can participate in this advisory split. */
  const relaxedPhysicalCapacity = (source: InventoryWorkingAllocationCandidate): InventoryWorkingQuantity | undefined => {
    const { position } = source;
    const destinationKey = transferDestinationPositionKey(position, reservationEffect);
    let capacity = source.available;
    if (position.serialId !== undefined && destinationKey !== undefined) {
      // The only legal positive serial balance is one full resource. A partial
      // credit can fit only if it settles an unembodied destination's debt.
      const destination = context.stock.positions[inventoryStockPositionIdentity(destinationKey)];
      const balance = destination?.measurements.primary.quantity;
      const embodied = context.boundNodeId(inventorySerialIdentity(position.itemId, position.serialId)) !== undefined;
      if (balance === undefined || balance.amountMinor >= 0 || !inventoryConservedArrivalCanSettleDeficit(
        { kind: InventoryEventKind.Transfer }, position.serialId, embodied
      )) return undefined;
      const debt = negateQuantity(balance);
      if (compareWorkingQuantities(debt, capacity) < 0) capacity = debt;
    }
    if (preservesClaims && position.packagingRevisionId !== undefined) {
      const claims = claimsByRevision.get(position.itemRevisionId);
      if (claims !== undefined && fungibilityClaimsTouchPosition(
        claims, position, inventoryStockPositionIdentity(position), destinationKey, context.stock.placement,
      )) return undefined;
    }
    return capacity;
  };
  const acceptAllocations = createAcceptAllocations(false);
  const allocated = allocateWorkingInventory({
    requested,
    candidates,
    method,
    nowEpochMs: atEpochMs,
    allowExpired: true,
    diagnosePhysicalShortfall: true,
    // Recording uses a complete accepted movement directly; previews still explain displaced picks.
    assessCompletedIncrementBlockage: !recording,
    acceptAllocations,
  });
  if (!recording) assertInventoryPolicyCanPickAroundIndependentHold(selectedIndependentHold, allocated.shortfall);
  const lines: InventoryFungibilityAllocationLine[] = [];
  for (const allocation of allocated.allocations) {
    const identity = inventoryStockPositionIdentity(allocation.position);
    const evidence = evidenceByPosition.get(identity);
    if (evidence === undefined) {
      throw new Error(
        "Fungibility allocation result references a missing member candidate."
      );
    }
    const memberQuantity = convertQuantityByReferenceExact(
      allocation.quantity,
      evidence.member.poolQuantity,
      evidence.member.memberQuantity
    );
    lines.push({
      itemRevisionId: evidence.item.revisionId,
      position: allocation.position,
      amount: inventoryAmountForPrimaryAllocation({
        catalog,
        itemRevisionId: evidence.item.revisionId,
        position: evidence.position,
        allocatedPrimary: memberQuantity,
      }),
      memberQuantity,
      poolQuantity: allocation.quantity,
      layerStartedAtEpochMs: evidence.source.receivedAtEpochMs,
      ...(evidence.source.expiresAtEpochMs === undefined
        ? {}
        : { expiresAtEpochMs: evidence.source.expiresAtEpochMs }),
    });
  }
  /** A recorded complete movement uses its accepted lines without a displacement diagnosis. */
  let incrementBlockage = false;
  if (allocated.shortfall.amountMinor !== 0) {
    incrementBlockage = (incrementBlockedStock || allocated.incrementBlockedStock || discardedIncrementCapacity) &&
      !allocated.allocationConstraintBlockedStock &&
      fungibilityRawCapacityCoversRequest(requested, memberStock);
  } else if (!recording) {
    const completedDiagnostic = {
      requested, method, atEpochMs, memberStock, candidates,
      allocations: allocated.allocations, acceptAllocations,
    };
    /** A full-capacity indivisible row can still force the legal pick to a later row. */
    const lastAllocation = allocated.allocations.at(-1);
    const lastSource = firstIndivisibleSource === undefined || lastAllocation === undefined
      ? undefined
      : evidenceByPosition.get(inventoryStockPositionIdentity(lastAllocation.position))?.source;
    const anIndivisibleSourceCouldDisplace =
      firstIndivisibleSource !== undefined && lastSource !== undefined &&
      compareWorkingAllocationCandidates(firstIndivisibleSource, lastSource, method) < 0;
    incrementBlockage = allocated.incrementBlockedStock ||
      (discardedIncrementCapacity && relaxedCapacityImprovesFungibilityPlan(completedDiagnostic)) ||
      ((incrementBlockedStock || anIndivisibleSourceCouldDisplace) && relaxedCapacityImprovesFungibilityPlan({
        ...completedDiagnostic,
        acceptAllocations: createAcceptAllocations(true),
        relaxedPhysicalCapacity,
        requireUnusedWholeCapacity: !incrementBlockedStock,
      }));
  }
  return {
    definition,
    scope: normalizedScope,
    requested,
    lines,
    shortfall: allocated.shortfall,
    expiredStockWasExcluded,
    incrementBlockedStock: incrementBlockage,
    allocationConstraintBlockedStock: allocated.allocationConstraintBlockedStock && exactPickRejectedByClaims,
    unallocatedReservationsPresent,
  };
}

/** One member and its eligible physical capacity before applying indivisible increments. */
interface FungibilityMemberStock {
  /** Frozen reference quantities for converting this member to the pool basis. */
  readonly member: InventoryFungibilityMemberDefinition;
  /** Scoped capacities after applying holds, expiry and signed deficits. */
  readonly candidates: readonly InventoryWorkingAllocationCandidate[];
}

/** Inputs for testing relaxed increments without changing the physical plan. */
interface FungibilityIncrementDiagnosticInput {
  /** Exact pool quantity requested by the plan. */
  readonly requested: Quantity;
  /** Original stock selection policy. */
  readonly method: InventoryAllocationMethod;
  /** Original lot eligibility time. */
  readonly atEpochMs: number;
  /** Eligible native quantities before dropping below-reference capacity. */
  readonly memberStock: readonly FungibilityMemberStock[];
  /** The original legal pool candidates. */
  readonly candidates: readonly InventoryWorkingAllocationCandidate[];
  /** The actual complete legal allocation. */
  readonly allocations: readonly InventoryAllocation[];
  /** Trial predicate preserving every constraint except the one this counterfactual relaxes. */
  readonly acceptAllocations: (allocations: readonly InventoryAllocation[]) => boolean;
  /** Exact upper bound when relaxing physical increments without changing the other constraints. */
  readonly relaxedPhysicalCapacity?: (source: InventoryWorkingAllocationCandidate) => InventoryWorkingQuantity | undefined;
  /** Require unused legal capacity before testing whole-row displacement. */
  readonly requireUnusedWholeCapacity?: boolean;
}

/** Check whether relaxing increments improves an already complete policy pick. */
function relaxedCapacityImprovesFungibilityPlan({
  requested, method, atEpochMs, memberStock, candidates, allocations, acceptAllocations,
  relaxedPhysicalCapacity, requireUnusedWholeCapacity = false,
}: FungibilityIncrementDiagnosticInput): boolean {
  const last = allocations.at(-1);
  if (last === undefined) return false;
  /** Candidate capacity after relaxing the selected increment, keyed by exact position reference. */
  const rawByPosition = new Map<InventoryStockPositionKey, InventoryWorkingAllocationCandidate>();
  for (const candidate of candidates) rawByPosition.set(candidate.position, candidate);
  const lastCandidate = rawByPosition.get(last.position);
  if (lastCandidate === undefined) return false;
  /** Unused whole-row capacity may grow; a fully used later row may still shrink. */
  const pickedQuantities = requireUnusedWholeCapacity
    ? new Map<InventoryStockPositionKey, Quantity>(allocations.map(
        /** Preserve each original chosen amount while evaluating remaining whole-row capacity. */
        (allocation) => [allocation.position, allocation.quantity]
      ))
    : undefined;
  /** Whether an eligible row can add capacity needed by the diagnostic. */
  let capacityRelaxed = false;
  for (const { member, candidates: sources } of memberStock) {
    for (const source of sources) {
      const legal = rawByPosition.get(source.position);
      const picked = pickedQuantities?.get(source.position);
      if (pickedQuantities !== undefined &&
          (legal === undefined || source.allocationIncrement === undefined)) continue;
      // Keep the legal choice without enumerating fractions no accepted trial can use.
      const available = relaxedPhysicalCapacity?.(source);
      if (relaxedPhysicalCapacity !== undefined && available === undefined) continue;
      const raw = representableFungibilityDiagnosticCandidate(source, member, available);
      if (raw === undefined) continue;
      rawByPosition.set(source.position, raw);
      // Fully used rows can supply a smaller complement, but cannot justify a displacement trial alone.
      if ((picked === undefined || (legal !== undefined && compareWorkingQuantities(picked, legal.available) < 0)) &&
          compareWorkingAllocationCandidates(raw, lastCandidate, method) <= 0 &&
          (legal === undefined || compareWorkingQuantities(raw.available, legal.available) > 0 ||
           (available !== undefined && source.allocationIncrement !== undefined))) capacityRelaxed = true;
    }
  }
  if (!capacityRelaxed) return false;
  const diagnostic: Parameters<typeof allocateWorkingInventory>[0] = {
    requested, candidates: [...rawByPosition.values()], method, nowEpochMs: atEpochMs, allowExpired: true, assessIncrementBlockage: false,
    acceptAllocations,
  };
  try {
    const alternate = allocateWorkingInventory(diagnostic);
    if (alternate.shortfall.amountMinor !== 0) return false;
    // Both complete plans are in policy order. The first differing pick determines their order.
    for (let index = 0; index < allocations.length; index += 1) {
      const actual = allocations[index];
      const proposed = alternate.allocations[index];
      if (actual === undefined || proposed === undefined) return false;
      if (actual.position !== proposed.position) {
        const actualCandidate = rawByPosition.get(actual.position);
        const proposedCandidate = rawByPosition.get(proposed.position);
        return actualCandidate !== undefined && proposedCandidate !== undefined &&
          compareWorkingAllocationCandidates(proposedCandidate, actualCandidate, method) < 0;
      }
      const comparison = compareQuantity(proposed.quantity, actual.quantity);
      if (comparison !== 0) return comparison > 0;
    }
    return false;
  } catch (error) {
    // An unproven advisory flag cannot invalidate the accepted physical plan.
    if (error instanceof InventoryExactAllocationLimitError || error instanceof InventoryReservationFeasibilityLimitError) return false;
    throw error;
  }
}

/** Enumerate exactly convertible picks with or without enforcing physical indivisible row increments. */
function representableFungibilityDiagnosticCandidate(
  source: InventoryWorkingAllocationCandidate,
  { memberQuantity, poolQuantity }: InventoryFungibilityMemberDefinition,
  relaxedCapacity: InventoryWorkingQuantity | undefined
): InventoryWorkingAllocationCandidate | undefined {
  const decimals = Math.max(MAXIMUM_QUANTITY_DECIMALS, source.allocationIncrement?.decimals ?? 0);
  const memberReference = integerAtDecimals(memberQuantity, decimals);
  const poolReference = integerAtDecimals(poolQuantity, decimals);
  const divisor = quantityGreatestCommonDivisor(memberReference, poolReference);
  const memberStep = memberReference / divisor;
  const physicalStep = relaxedCapacity !== undefined || source.allocationIncrement === undefined
    ? 1n : workingQuantityAtDecimals(source.allocationIncrement, decimals);
  // A native pick must be a multiple of the conversion grid (and its physical increment unless testing increment blockage).
  const nativeStep = (memberStep / quantityGreatestCommonDivisor(memberStep, physicalStep)) * physicalStep;
  const capacity = relaxedCapacity ?? inventoryAllocationCandidateCapacity(source).quantity;
  const availableSteps = workingQuantityAtDecimals(capacity, decimals) / nativeStep;
  if (availableSteps === 0n) return undefined;
  const poolStep = (nativeStep / memberStep) * (poolReference / divisor);
  return {
    position: source.position,
    receivedAtEpochMs: source.receivedAtEpochMs,
    ...(source.expiresAtEpochMs === undefined ? {} : { expiresAtEpochMs: source.expiresAtEpochMs }),
    // The maximum is a whole number of exact steps no greater than actual available stock.
    available: { unit: poolQuantity.unit, decimals, amountMinor: poolStep * availableSteps },
    allocationIncrement: { unit: poolQuantity.unit, decimals, amountMinor: poolStep },
  };
}

/** Check whether actual eligible capacity would cover the request if every row were divisible. */
function fungibilityRawCapacityCoversRequest(requested: Quantity, memberStock: readonly FungibilityMemberStock[]): boolean {
  /** Exact pool remainder. Member reference ratios need not terminate in decimal. */
  let remainingNumerator = BigInt(requested.amountMinor);
  let remainingDenominator = 10n ** BigInt(requested.decimals);
  for (const { member: { memberQuantity, poolQuantity }, candidates } of memberStock) {
    /** All eligible digits on this member's native measurement axis. */
    const available: ExactQuantityDigits = { minor: 0n, decimals: 0 };
    for (const { available: capacity } of candidates) {
      addExactQuantityDigits(available, BigInt(capacity.amountMinor), capacity.decimals);
    }
    if (available.minor === 0n) continue;
    const poolNumerator = available.minor * BigInt(poolQuantity.amountMinor) * 10n ** BigInt(memberQuantity.decimals);
    const poolDenominator = BigInt(memberQuantity.amountMinor) * 10n ** BigInt(available.decimals + poolQuantity.decimals);
    remainingNumerator = remainingNumerator * poolDenominator - poolNumerator * remainingDenominator;
    if (remainingNumerator <= 0n) return true;
    remainingDenominator *= poolDenominator;
    const divisor = quantityGreatestCommonDivisor(remainingNumerator, remainingDenominator);
    remainingNumerator /= divisor;
    remainingDenominator /= divisor;
  }
  return false;
}

/** Validate deplete/transfer claim effects before any exact search begins. */
function validateFungibilityReservationEffect(
  effect: InventoryFungibilityReservationEffect
): void {
  if (effect.kind === InventoryFungibilityReservationEffectKind.Deplete) {
    if (effect.toPlacementNodeId !== undefined) {
      throw new Error(
        "Depleting fungibility allocation cannot name a destination."
      );
    }
    return;
  }
  if (
    effect.toPlacementNodeId === undefined ||
    effect.toPlacementNodeId.trim().length === 0
  ) {
    throw new Error(
      "Transfer fungibility allocation needs a destination placement node."
    );
  }
}

/** Inputs for simulating one exact pool allocation against stock and active claims. */
interface FungibilityStockTrialInput {
  /** Frozen retained catalogue used by amount resolution and feasibility checks. */
  readonly catalog: InventoryCatalogLookup;
  /** Complete captured physical and claim dependencies before the hypothetical issue or transfer. */
  readonly context: InventoryFungibilityContext;
  /** Claim-book authority time used for reservation lifecycle rules. */
  readonly reservationAtEpochMs: number;
  /** How selected stock changes physical claim capacity. */
  readonly reservationEffect: InventoryFungibilityReservationEffect;
  /** Configured publication rule when planning on behalf of a facade. */
  readonly deficitPolicy: InventoryDeficitPolicy | undefined;
  /** Complete candidate allocation being considered by the exact allocator. */
  readonly allocations: readonly InventoryAllocation[];
  /** Evidence tying each common-basis candidate to its real member position. */
  readonly evidenceByPosition: ReadonlyMap<
    string,
    InventoryFungibilityCandidateEvidence
  >;
  /** Claim rows indexed by exact member revision at the trial's reservation authority time. */
  readonly claimsByRevision: ReadonlyMap<string, readonly InventoryReservation[]>;
  /** Same timed claim rows before filtering by member or affected ancestor. */
  readonly timedClaims: readonly InventoryReservation[];
  /** Baseline at the same authority time and within the same changed revisions. */
  readonly readEarlierShortages: (
    itemRevisionIds: ReadonlySet<string>,
    book: InventoryReservationBook
  ) => ReadonlyMap<string, InventoryWorkingQuantity>;
  /** Whether to check claim capacity after the physical movement is found to be storable. */
  readonly preservesClaims: boolean;
  /** Whether a carrier move can cross an active subtree claim's roots. */
  readonly protectsPlacementClaims: boolean;
  /** Claim revisions whose capacity depends on cargo usability. */
  readonly expirySensitiveClaimRevisions: ReadonlySet<string>;
  /** Whether advisory increment counterfactuals may deduct primary quantity on unfixed measured splits when claims remain unaffected. */
  readonly allowMeasuredSplitForAdvisory?: boolean;
}

/** Distinguish an illegal physical movement from a legal movement that worsens claim capacity. */
type FungibilityTrialFit = "physical-rejection" | "claims-blocked" | "fits";

/** Check exact source and destination balances before comparing any existing claim shortage. */
function fungibilityAllocationFitsStock({
  catalog,
  context,
  reservationAtEpochMs,
  reservationEffect,
  deficitPolicy,
  allocations,
  evidenceByPosition,
  claimsByRevision,
  timedClaims,
  readEarlierShortages,
  preservesClaims,
  protectsPlacementClaims,
  expirySensitiveClaimRevisions,
  allowMeasuredSplitForAdvisory = false,
}: FungibilityStockTrialInput): FungibilityTrialFit {
  /** Exact changed balances fall through to the captured signed physical component. */
  const positions = createFungibilitySparseRecordOverlay(context.stock.positions);
  /** Claim feasibility needs only the selected revision postings, not an item-wide index. */
  const positionIdsByItemRevisionId = createFungibilitySparseRecordOverlay(context.stock.positionIdsByItemRevisionId);
  /** Carrier contents and deficit backing share final direct signed-stock postings. */
  const positionIdsByPlacementNodeId = createFungibilitySparseRecordOverlay(context.stock.positionIdsByPlacementNodeId);
  /** Only these revisions can gain or lose capacity in this allocation trial. */
  const changedItemRevisionIds = new Set<string>();
  /** Direct edges derived from selected embodied carriers, without changing their contents' stock rows. */
  const carrierChanges: InventoryPlacementChange[] = [];
  /** Fully depleted carriers are checked after every selected stock row has its final balance. */
  const depletedCarrierNodeIds: string[] = [];
  for (const allocation of allocations) {
    const identity = inventoryStockPositionIdentity(allocation.position);
    const evidence = evidenceByPosition.get(identity);
    if (evidence === undefined) {
      throw new Error(
        "Fungibility reservation check references a missing candidate evidence row."
      );
    }
    const current = positions[identity];
    if (current === undefined) return "physical-rejection";
    changedItemRevisionIds.add(current.key.itemRevisionId);
    const memberQuantity = convertQuantityByReferenceExact(
      allocation.quantity,
      evidence.member.poolQuantity,
      evidence.member.memberQuantity
    );
    const destinationKey = transferDestinationPositionKey(
      current.key,
      reservationEffect
    );
    const movedMeasurements = resolveFungibilityReservationTrialMeasurements({
      catalog,
      item: evidence.item,
      position: evidence.position,
      positionKey: current.key,
      positionIdentity: identity,
      currentMeasurements: current.measurements,
      destinationKey,
      memberQuantity,
      claimsForRevision: preservesClaims ? (claimsByRevision.get(current.key.itemRevisionId) ?? []) : [],
      placement: context.stock.placement,
      allowMeasuredSplitForAdvisory,
    });
    if (movedMeasurements === undefined) return "physical-rejection";
    const nextMeasurements = subtractInventoryMeasurements(
      current.measurements,
      movedMeasurements
    );
    if (inventoryMeasurementsAreZero(nextMeasurements)) {
      delete positions[identity];
      if (preservesClaims) {
        removeFungibilitySimulationIndex(
          positionIdsByItemRevisionId,
          current.key.itemRevisionId,
          identity
        );
      }
      if (preservesClaims && current.key.placementNodeId !== undefined) {
        removeFungibilitySimulationIndex(positionIdsByPlacementNodeId, current.key.placementNodeId, identity);
      }
      if (destinationKey === undefined && current.key.serialId !== undefined) {
        const nodeId = context.boundNodeId(inventorySerialIdentity(current.key.itemId, current.key.serialId));
        if (nodeId !== undefined) depletedCarrierNodeIds.push(nodeId);
      }
    } else {
      positions[identity] = {
        key: current.key,
        measurements: nextMeasurements,
      };
    }
    if (destinationKey !== undefined) {
      const serialId = current.key.serialId;
      const nodeId = serialId === undefined ? undefined :
        context.boundNodeId(inventorySerialIdentity(current.key.itemId, serialId));
      if (protectsPlacementClaims) {
        const toParentNodeId = destinationKey.placementNodeId;
        if (nodeId !== undefined && toParentNodeId !== undefined) {
          const fromParentNodeId = context.parentNodeId(nodeId);
          if (fromParentNodeId !== toParentNodeId) {
            carrierChanges.push({
              nodeId,
              ...(fromParentNodeId === undefined ? {} : { fromParentNodeId }),
              toParentNodeId,
            });
          }
        }
      }
      const destinationIdentity =
        inventoryStockPositionIdentity(destinationKey);
      const destination = positions[destinationIdentity];
      const destinationMeasurements =
        destination?.measurements ??
        zeroInventoryMeasurements(movedMeasurements);
      const nextDestination = addInventoryMeasurements(destinationMeasurements, movedMeasurements);
      if (!inventoryTransferCreditIsAdmissible({
        balance: destinationMeasurements, credit: movedMeasurements, allowDeficit: deficitPolicy !== InventoryDeficitPolicy.Reject,
        serialId, embodied: nodeId !== undefined, nextBalance: nextDestination,
      })) {
        return "physical-rejection";
      }
      positions[destinationIdentity] = {
        key: destinationKey,
        measurements: nextDestination,
      };
      if (preservesClaims && destination === undefined) {
        const toPlacementNodeId = destinationKey.placementNodeId;
        addFungibilitySimulationIndex(
          positionIdsByItemRevisionId,
          destinationKey.itemRevisionId,
          destinationIdentity
        );
        if (toPlacementNodeId !== undefined) {
          addFungibilitySimulationIndex(
            positionIdsByPlacementNodeId,
            toPlacementNodeId,
            destinationIdentity
          );
        }
      }
    }
  }
  /** Retain one selected edge overlay for the complete move batch and later retirement detachments. */
  const placement = createFungibilityPlacementTrial(context);
  if (carrierChanges.length > 0) placement.applyChanges(carrierChanges);
  // Match the reducer's selected child-before-parent order after all stock debits.
  for (const nodeId of inventoryPlacementNodesChildrenFirstFromParents({
    /** Order against the complete accepted carrier move batch. */
    parentNodeId: placement.parentNodeId,
    /** Only fully depleted selected carriers can retire. */
    nodeIds: depletedCarrierNodeIds,
  })) {
    if (!preservesClaims) {
      // Only a selected carrier's direct contents matter to this claim-free trial.
      const directPositions = inventorySparseRecordValue(positionIdsByPlacementNodeId, nodeId);
      if (directPositions !== undefined) {
        const remainingPositions = directPositions.filter(
          /** Retain every final nonzero balance, including deficits, inside this carrier. */
          (identity) => inventorySparseRecordValue(positions, identity) !== undefined,
        );
        if (remainingPositions.length === 0) delete positionIdsByPlacementNodeId[nodeId];
        else setInventorySparseRecordValue(positionIdsByPlacementNodeId, nodeId, remainingPositions);
      }
    }
    if ((inventorySparseRecordValue(positionIdsByPlacementNodeId, nodeId)?.length ?? 0) > 0 ||
        placement.childNodeIds(nodeId).size > 0) return "physical-rejection";
    const fromParentNodeId = placement.parentNodeId(nodeId);
    if (fromParentNodeId !== undefined) {
      placement.applyChanges([{
        /** Detach this depleted carrier only after its final contents are empty. */
        nodeId,
        /** Preserve the expected parent after earlier accepted trial batches. */
        fromParentNodeId,
      }]);
    }
  }
  if (!preservesClaims) return "fits";
  if (carrierChanges.length > 0) {
    addFungibilityPlacementClaimRevisions({
      context, after: placement.ancestry, carrierChanges,
      timedClaims, expirySensitiveClaimRevisions, reservationAtEpochMs, changedItemRevisionIds,
    });
  }
  /** Rebuild expiry and deficit callbacks over the final trial rows and accepted parent paths. */
  const stock = createIndexedInventoryReservationStockContext({
    /** Exact final signed balances, including all unchanged captured dependencies. */
    positions,
    /** Final selected revision postings after source removals and destination credits. */
    positionIdsByItemRevisionId,
    /** Final direct signed-stock postings for claim backing and carrier contents. */
    positionIdsByPlacementNodeId,
    /** Every claim selector sees the complete final trial topology. */
    ancestry: placement.ancestry,
    // Canonical topology keeps the bounded chooser; selected contexts use their complete revision component.
    ...(placement.deficitChildNodeIds === undefined ? {} : { childNodeIds: placement.deficitChildNodeIds }),
    /** Recompute the cutoff because a moved carrier may lose an earlier ancestor's expiry. */
    effectiveUseByEpochMs: (position) => inventoryEffectiveUseByFromAncestry(
      context.lotExpiresAtEpochMs(position),
      position.placementNodeId === undefined ? [] : placement.ancestry(position.placementNodeId),
      /** Read the same captured node metadata against the new physical path. */
      (nodeId) => inventorySparseRecordValue(context.placementNodes, nodeId)?.definition.useByEpochMs,
    ),
  });
  /** Use the same resolved claim rows before and after, limited to stock or ancestry affected by the move. */
  const reservations = createInventorySparseRecord<InventoryReservation>();
  if (carrierChanges.length === 0) {
    for (const revisionId of changedItemRevisionIds) {
      for (const reservation of claimsByRevision.get(revisionId) ?? []) {
        setInventorySparseRecordValue(reservations, reservation.reservationId, reservation);
      }
    }
  } else {
    for (const reservation of timedClaims) {
      if (changedItemRevisionIds.has(reservation.itemRevisionId)) {
        setInventorySparseRecordValue(reservations, reservation.reservationId, reservation);
      }
    }
  }
  const book: InventoryReservationBook = {
    reservations,
    /** The rows already reflect their lifecycle history at the comparison time. */
    operations: createInventorySparseRecord(),
  };
  const after = inspectWorkingInventoryReservationFeasibility({
    catalog, projection: stock, book, atEpochMs: reservationAtEpochMs,
  });
  if (after.status === InventoryReservationFeasibilityStatus.Feasible) return "fits";
  const before = readEarlierShortages(changedItemRevisionIds, book);
  // Group membership is unchanged because the claim book and time stay fixed.
  for (const group of after.groups) {
    if (group.shortage.amountMinor === 0n) continue;
    const first = group.reservationIds[0];
    const earlier = first === undefined ? undefined : before.get(first);
    if (earlier === undefined || compareWorkingQuantities(group.shortage, earlier) > 0) return "claims-blocked";
  }
  return "fits";
}

/** Private selected edge overlay used by one physical allocation trial. */
interface FungibilityPlacementTrial {
  /** Current accepted parent after every complete trial batch so far. */
  readonly parentNodeId: (nodeId: string) => string | undefined;
  /** Current direct-to-root path after accepted trial edges. */
  readonly ancestry: (nodeId: string) => readonly string[];
  /** Complete final child postings and their count, without materializing changed sets. */
  readonly childNodeIds: (nodeId: string) => InventorySubtreeStockPostings;
  /** Complete topology postings when supplied by the captured context. */
  readonly deficitChildNodeIds?: (nodeId: string) => InventorySubtreeStockPostings;
  /** Validate one complete final batch through the shared placement owner, then retain its edge deltas. */
  readonly applyChanges: (changes: readonly InventoryPlacementChange[]) => void;
}

/** Read a captured canonical path or selected ancestry callback through the same scope contract. */
function fungibilityPlacementAncestry(
  placement: InventoryPlacementScope,
  nodeId: string,
): readonly string[] {
  return typeof placement === "function" ? placement(nodeId) : inventoryPlacementAncestry(placement, nodeId);
}

/** Retain selected parents and membership deltas without reading unrelated siblings. */
function createFungibilityPlacementTrial(context: InventoryFungibilityContext): FungibilityPlacementTrial {
  /** Explicit undefined values detach nodes instead of using their captured parent. */
  const parentByNodeId = new Map<string, string | undefined>();
  /** Added child memberships relative to the accepted original topology. */
  const addedByParent = new Map<string, Set<string>>();
  /** Removed memberships known from validated original parent edges. */
  const removedByParent = new Map<string, Set<string>>();
  /** Optional complete postings used only by canonical deficit candidate selection. */
  const deficitChildren = context.deficitChildren;
  /** Read the accepted trial parent or original captured edge. */
  const parentNodeId = (nodeId: string): string | undefined =>
    parentByNodeId.has(nodeId) ? parentByNodeId.get(nodeId) : context.parentNodeId(nodeId);
  /** Record membership relative to its original parent without copying a sibling list. */
  function setChildMembership(parent: string, nodeId: string, present: boolean): void {
    const original = context.parentNodeId(nodeId) === parent;
    const index = original ? removedByParent : addedByParent;
    if (original === present) { index.get(parent)?.delete(nodeId); return; }
    let changes = index.get(parent);
    if (changes === undefined) { changes = new Set(); index.set(parent, changes); }
    changes.add(nodeId);
  }
  /** Apply selected membership deltas to one complete posting when it is actually requested. */
  function changedChildren(nodeId: string, base: InventorySubtreeStockPostings): InventorySubtreeStockPostings {
    const added = addedByParent.get(nodeId);
    const removed = removedByParent.get(nodeId);
    if ((added?.size ?? 0) === 0 && (removed?.size ?? 0) === 0) return base;
    /** Yield final children only when the caller traverses this node. */
    function* identities(): IterableIterator<string> {
      for (const child of base.ids) if (!removed?.has(child)) yield child;
      if (added !== undefined) yield* added;
    }
    return { size: base.size + (added?.size ?? 0) - (removed?.size ?? 0), ids: identities() };
  }
  return {
    /** Share the same parent authority for ordering, paths and later batches. */
    parentNodeId,
    /** Walk only accepted edges after the shared batch owner establishes acyclicity. */
    ancestry: (nodeId) => {
      if (parentByNodeId.size === 0) return fungibilityPlacementAncestry(context.stock.placement, nodeId);
      const ancestry: string[] = [];
      let current: string | undefined = nodeId;
      while (current !== undefined) { ancestry.push(current); current = parentNodeId(current); }
      return ancestry;
    },
    /** Carrier contents require complete children only at the selected node. */
    childNodeIds: (nodeId) => {
      const ids = context.childNodeIds(nodeId);
      return changedChildren(nodeId, { size: ids.length, ids });
    },
    ...(deficitChildren === undefined ? {} : {
      /** Canonical deficit selection retains complete final topology postings. */
      deficitChildNodeIds: (nodeId: string) => changedChildren(nodeId, deficitChildren(nodeId)),
    }),
    /** Validate the complete final forest before retaining private edge changes. */
    applyChanges: (changes) => {
      const planned = planInventoryPlacementChanges({
        eventId: "fungibility-placement-trial", changes, parentNodeId,
        /** Preserve the committed reducer's live placement policy. */
        acceptsPlacement: (nodeId) => {
          const parent = inventorySparseRecordValue(context.placementNodes, nodeId);
          return parent?.retiredByEventId === undefined && parent?.definition.acceptsPlacement !== false;
        },
      });
      for (const change of planned) {
        parentByNodeId.set(change.nodeId, change.toParentNodeId);
        if (change.fromParentNodeId !== undefined) setChildMembership(change.fromParentNodeId, change.nodeId, false);
        if (change.toParentNodeId !== undefined) setChildMembership(change.toParentNodeId, change.nodeId, true);
      }
    },
  };
}

/** Exact placements and claims needed to identify which revision groups changed scope. */
interface FungibilityPlacementClaimRevisionInput {
  /** Captured pre-event topology, use-by metadata, and direct signed-stock postings. */
  readonly context: InventoryFungibilityContext;
  /** Accepted ancestry after the complete carrier trial batch and retirements. */
  readonly after: InventoryPlacementScope;
  /** Carrier edges changed by the trial. */
  readonly carrierChanges: readonly InventoryPlacementChange[];
  /** Timed claim rows for both member and cargo item revisions. */
  readonly timedClaims: readonly InventoryReservation[];
  /** Claim revisions whose capacity depends on cargo usability. */
  readonly expirySensitiveClaimRevisions: ReadonlySet<string>;
  /** Authority time for deciding which claims are still active. */
  readonly reservationAtEpochMs: number;
  /** Groups already affected by edited stock rows, extended by ancestry effects. */
  readonly changedItemRevisionIds: Set<string>;
}

/** Find claim groups whose scope or inherited use-by can change with a carrier move. */
function addFungibilityPlacementClaimRevisions({
  context,
  after,
  carrierChanges,
  timedClaims,
  expirySensitiveClaimRevisions,
  reservationAtEpochMs,
  changedItemRevisionIds,
}: FungibilityPlacementClaimRevisionInput): void {
  const changedAncestors = new Set<string>();
  /** Determine whether the carrier subtree inherits an expired cutoff at claim time. */
  function inheritsExpiredCutoff(ancestry: readonly string[]): boolean {
    const useBy = inventoryEffectiveUseByFromAncestry(undefined, ancestry,
      /** Read the cutoff from the same published metadata for both paths. */
      (nodeId) => inventorySparseRecordValue(context.placementNodes, nodeId)?.definition.useByEpochMs);
    return useBy !== undefined && useBy <= reservationAtEpochMs;
  }
  for (const { nodeId } of carrierChanges) {
    const ancestry = fungibilityPlacementAncestry(context.stock.placement, nodeId);
    const nextAncestry = fungibilityPlacementAncestry(after, nodeId);
    if (expirySensitiveClaimRevisions.size > 0 && inheritsExpiredCutoff(ancestry) !== inheritsExpiredCutoff(nextAncestry)) {
      /** Follow only this carrier's captured pre-event subtree in the existing traversal order. */
      const pending = [nodeId];
      while (pending.length > 0) {
        const cargoNode = pending.pop();
        if (cargoNode === undefined) break;
        for (const positionId of inventorySparseRecordValue(context.stock.positionIdsByPlacementNodeId, cargoNode) ?? []) {
          const position = inventorySparseRecordValue(context.stock.positions, positionId);
          if (position !== undefined && expirySensitiveClaimRevisions.has(position.key.itemRevisionId)) {
            changedItemRevisionIds.add(position.key.itemRevisionId);
          }
        }
        const children = context.childNodeIds(cargoNode);
        for (let index = children.length - 1; index >= 0; index -= 1) {
          const child = children[index];
          if (child !== undefined) pending.push(child);
        }
      }
    }
    const earlier = new Set(ancestry);
    for (const ancestor of nextAncestry) {
      if (!earlier.delete(ancestor)) changedAncestors.add(ancestor);
    }
    for (const ancestor of earlier) changedAncestors.add(ancestor);
  }
  if (changedAncestors.size === 0) return;
  for (const reservation of timedClaims) {
    if (!inventoryReservationIsActiveAt(reservation, reservationAtEpochMs)) continue;
    for (const root of reservation.selector.withinPlacementNodeIds ?? []) {
      if (!changedAncestors.has(root)) continue;
      changedItemRevisionIds.add(reservation.itemRevisionId);
      break;
    }
  }
}

/** Inputs for resolving exact or advisory-split measurements moved in a trial pick. */
interface FungibilityReservationTrialMeasurementInput {
  /** Catalogue used to validate legal partial allocations. */
  readonly catalog: InventoryCatalogLookup;
  /** Exact item revision definition for the moved row. */
  readonly item: InventoryItemDefinitionRevision;
  /** Physical source row from the initial planning snapshot. */
  readonly position: InventoryStockPosition;
  /** Normalized key of the source row being updated. */
  readonly positionKey: InventoryStockPositionKey;
  /** Normalized identity string of the source row being updated. */
  readonly positionIdentity: string;
  /** Current simulated measurements remaining on the source row. */
  readonly currentMeasurements: InventoryMeasurementVector;
  /** Optional normalized destination key for Transfer simulations. */
  readonly destinationKey: InventoryStockPositionKey | undefined;
  /** Member primary quantity being moved in this trial allocation line. */
  readonly memberQuantity: Quantity;
  /** Claims protected by this trial at the moved position's exact item revision. */
  readonly claimsForRevision: readonly InventoryReservation[];
  /** Placement graph used when matching subtree-scoped claim selectors. */
  readonly placement: InventoryPlacementScope;
  /** Whether advisory increment counterfactuals may deduct primary quantity on unfixed measured splits when safe. */
  readonly allowMeasuredSplitForAdvisory: boolean;
}

/** Inputs for checking the physical balance of a claim-free issue. */
interface FungibilityIssueBalanceInput {
  /** Catalogue that resolves the selected item and package measurements. */
  readonly catalog: InventoryCatalogLookup;
  /** Candidate pool allocations returned by working-stock picking. */
  readonly allocations: readonly InventoryAllocation[];
  /** Exact member and position evidence for each candidate. */
  readonly evidenceByPosition: ReadonlyMap<string, InventoryFungibilityCandidateEvidence>;
}

/** Check exact movement and remaining source balances without simulating a claim book. */
function fungibilityIssueBalancesAreStorable({
  catalog,
  allocations,
  evidenceByPosition,
}: FungibilityIssueBalanceInput): boolean {
  for (const allocation of allocations) {
    const evidence = evidenceByPosition.get(inventoryStockPositionIdentity(allocation.position));
    if (evidence === undefined) {
      throw new Error("Fungibility issue trial references a missing candidate evidence row.");
    }
    const memberQuantity = convertQuantityByReferenceExact(
      allocation.quantity,
      evidence.member.poolQuantity,
      evidence.member.memberQuantity
    );
    if (evidence.position.key.packagingRevisionId === undefined && evidence.item.independentAxes.length === 0) {
      const onHand = evidence.position.measurements.primary.quantity;
      if (!inventoryQuantityChangeFitsStorage(onHand, memberQuantity, -1)) return false;
      continue;
    }
    const moved = resolveFungibilityMovementMeasurements(catalog, evidence.item, evidence.position, memberQuantity);
    if (!inventoryMeasurementChangeFitsStorage(evidence.position.measurements, moved, -1)) return false;
  }
  return true;
}

/** Resolve the same exact stock amount that the completed fungibility plan will record. */
function resolveFungibilityMovementMeasurements(
  catalog: InventoryCatalogLookup,
  item: InventoryItemDefinitionRevision,
  position: InventoryStockPosition,
  memberQuantity: Quantity
): InventoryMeasurementVector {
  const amount = inventoryAmountForPrimaryAllocation({
    catalog,
    itemRevisionId: item.revisionId,
    position,
    allocatedPrimary: memberQuantity,
  });
  return resolveInventoryAmount(catalog, item, amount).measurements;
}

/** Relax only the identified physical increment when testing an advisory counterfactual. */
function resolveFungibilityReservationTrialMeasurements({
  catalog,
  item,
  position,
  positionKey,
  positionIdentity,
  currentMeasurements,
  destinationKey,
  memberQuantity,
  claimsForRevision,
  placement,
  allowMeasuredSplitForAdvisory,
}: FungibilityReservationTrialMeasurementInput): InventoryMeasurementVector | undefined {
  if (allowMeasuredSplitForAdvisory &&
      compareWorkingQuantities(memberQuantity, currentMeasurements.primary.quantity) < 0) {
    const packaging = position.key.packagingRevisionId === undefined
      ? undefined
      : catalog.packagingRevision(position.key.packagingRevisionId);
    const splitsPackage = packaging !== undefined && !quantityIsWholeMultipleOf(
      memberQuantity, packaging.fixedContents.primary.quantity
    );
    if (splitsPackage || hasUnfixedIndependentMeasuredContents(position, item, packaging)) {
      // A claim that can use this package must still see intact rows in the capacity trial.
      // A loose unfixed-axis claim needs exact split measurements, even for advice.
      if (
        (splitsPackage || item.reservationAxisId !== item.primaryAxis.axisId) &&
        fungibilityClaimsTouchPosition(
          claimsForRevision, positionKey, positionIdentity, destinationKey, placement
        )
      ) {
        return undefined;
      }
      return scalarInventoryMeasurements(item.primaryAxis.axisId, memberQuantity);
    }
  }
  return resolveFungibilityMovementMeasurements(catalog, item, position, memberQuantity);
}

/** Return whether any active claim matches the moved position or destination directly or by selector. */
function fungibilityClaimsTouchPosition(
  claims: readonly InventoryReservation[],
  positionKey: InventoryStockPositionKey,
  positionIdentity: string,
  destinationKey: InventoryStockPositionKey | undefined,
  placement: InventoryPlacementScope
): boolean {
  const destinationIdentity = destinationKey === undefined
    ? undefined
    : inventoryStockPositionIdentity(destinationKey);
  for (const reservation of claims) {
    if (
      inventoryStockPositionMatchesNormalizedSelector(
        positionKey,
        reservation.selector,
        placement
      ) ||
      (destinationKey !== undefined &&
        inventoryStockPositionMatchesNormalizedSelector(
          destinationKey,
          reservation.selector,
          placement
        ))
    ) {
      return true;
    }
    for (const allocation of reservation.allocations) {
      const allocatedIdentity = inventoryStockPositionIdentity(
        allocation.position
      );
      if (
        allocatedIdentity === positionIdentity ||
        allocatedIdentity === destinationIdentity
      ) {
        return true;
      }
    }
  }
  return false;
}

/** Return the placed destination key for a Transfer claim effect, or undefined for depletion effects. */
function transferDestinationPositionKey(
  sourceKey: InventoryStockPositionKey,
  reservationEffect: InventoryFungibilityReservationEffect
): InventoryStockPositionKey | undefined {
  if (
    reservationEffect.kind !==
    InventoryFungibilityReservationEffectKind.Transfer
  ) {
    return undefined;
  }
  const toPlacementNodeId = reservationEffect.toPlacementNodeId;
  if (toPlacementNodeId === undefined) {
    throw new Error(
      "Fungibility transfer reservation effect lost destination."
    );
  }
  const {
    whereaboutsId: _whereaboutsId,
    whereaboutsState: _whereaboutsState,
    lastPlacementNodeId: _lastPlacementNodeId,
    detachedAtEpochMs: _detachedAtEpochMs,
    missingAtEpochMs: _missingAtEpochMs,
    ...placedSource
  } = sourceKey;
  return normalizeInventoryStockPositionKey({
    ...placedSource,
    placementNodeId: toPlacementNodeId,
  });
}

/**
 * Create one tombstone-aware sparse what-if overlay. Reservation feasibility reads exact rows
 * through projection indexes, so hypothetical search choices need not clone unrelated records.
 */
function createFungibilitySparseRecordOverlay<T>(
  base: Readonly<Record<string, T>>
): Record<string, T> {
  const overrides = new Map<string, T | undefined>();
  return new Proxy(createInventorySparseRecord<T>(), {
    /** Read an overridden/tombstoned value or fall through to the immutable base record. */
    get(_target, property): T | undefined {
      if (typeof property !== "string") return undefined;
      return overrides.has(property)
        ? overrides.get(property)
        : inventorySparseRecordValue(base, property);
    },
    /** Expose virtual base/override rows as own properties to sparse-record helpers. */
    getOwnPropertyDescriptor(_target, property): PropertyDescriptor | undefined {
      if (typeof property !== "string") return undefined;
      const value = overrides.has(property)
        ? overrides.get(property)
        : inventorySparseRecordValue(base, property);
      return value === undefined
        ? undefined
        : {
            value,
            enumerable: true,
            configurable: true,
            writable: true,
          };
    },
    /** Retain one safe data-property write made through the sparse-record setter. */
    defineProperty(_target, property, descriptor): boolean {
      if (typeof property !== "string" || !("value" in descriptor)) return false;
      overrides.set(property, descriptor.value as T);
      return true;
    },
    /** Retain only the changed what-if row. */
    set(_target, property, value): boolean {
      if (typeof property !== "string") return false;
      overrides.set(property, value as T);
      return true;
    },
    /** Tombstone one inherited row so direct indexed reads see it as absent. */
    deleteProperty(_target, property): boolean {
      if (typeof property !== "string") return false;
      overrides.set(property, undefined);
      return true;
    },
    /** Preserve exact indexed membership checks across base and overrides. */
    has(_target, property): boolean {
      if (typeof property !== "string") return false;
      return overrides.has(property)
        ? overrides.get(property) !== undefined
        : inventorySparseRecordHas(base, property);
    },
  });
}

/** Add one exact what-if position identity to a sorted sparse index overlay. */
function addFungibilitySimulationIndex(
  index: Record<string, readonly string[]>,
  groupId: string,
  positionId: string
): void {
  const current = inventorySparseRecordValue(index, groupId) ?? [];
  if (current.includes(positionId)) return;
  const next = [...current, positionId];
  next.sort();
  setInventorySparseRecordValue(index, groupId, next);
}

/** Remove one exact what-if position identity from a sparse index overlay. */
function removeFungibilitySimulationIndex(
  index: Record<string, readonly string[]>,
  groupId: string,
  positionId: string
): void {
  const current = inventorySparseRecordValue(index, groupId);
  if (current === undefined) return;
  const next = current.filter(
    /** Keep every other exact what-if position in the group. */
    (candidate) => candidate !== positionId
  );
  if (next.length === 0) delete index[groupId];
  else setInventorySparseRecordValue(index, groupId, next);
}

/** Inputs for registering one exact member candidate in common-basis units. */
interface AddFungibilityCandidateInput {
  /** Frozen catalogue containing package definitions. */
  readonly catalog: InventoryCatalogLookup;
  /** Current published source position for package-increment inspection. */
  readonly position: InventoryStockPosition;
  /** Exact member conversion. */
  readonly member: InventoryFungibilityMemberDefinition;
  /** Exact member item revision. */
  readonly item: InventoryItemDefinitionRevision;
  /** Signed-pool candidate carrying ordering and use-by evidence. */
  readonly source: InventoryWorkingAllocationCandidate;
  /** Largest storable legal pick from this one member position. */
  readonly memberAvailable: Quantity;
  /** Mutable candidate array owned by the current planning call. */
  readonly candidates: InventoryWorkingAllocationCandidate[];
}

/** Register exact common-basis picks and report any capacity discarded by their increment. */
function addFungibilityCandidate({
  catalog,
  position,
  member,
  item,
  source,
  memberAvailable,
  candidates,
}: AddFungibilityCandidateInput): boolean {
  const memberIncrement = fungibilityMemberAllocationIncrement({
    catalog,
    position,
    member,
    item,
    memberAvailable,
  });
  // Compare wide digits first. An increment larger than the row never needs to be stored.
  const decimals = Math.max(memberAvailable.decimals, memberIncrement.decimals);
  const availableDigits = integerAtDecimals(memberAvailable, decimals);
  const incrementDigits = workingQuantityAtDecimals(memberIncrement, decimals);
  const increments = availableDigits / incrementDigits;
  // Even loose stock can leave a remainder below one pool reference.
  const discardedCapacity = availableDigits % incrementDigits !== 0n;
  if (increments === 0n) return discardedCapacity;
  const allocationIncrement = convertQuantityByReferenceExact(
    materializeInventoryWorkingQuantity(memberIncrement, "Fungibility member increment"), member.memberQuantity, member.poolQuantity,
  );
  // The reservation trial needs a real physical pick. Preserve this bound when it equals the member increment.
  const keepIncrementForAcceptance = source.allocationIncrement !== undefined &&
    compareWorkingQuantities(source.allocationIncrement, memberIncrement) === 0;
  const candidate: InventoryWorkingAllocationCandidate = {
    position: source.position,
    available: {
      ...allocationIncrement,
      amountMinor: BigInt(allocationIncrement.amountMinor) * increments,
    },
    receivedAtEpochMs: source.receivedAtEpochMs,
    ...(source.expiresAtEpochMs === undefined
      ? {}
      : { expiresAtEpochMs: source.expiresAtEpochMs }),
    allocationIncrement,
    ...(keepIncrementForAcceptance ? { keepIncrementForAcceptance: true } : {}),
  };
  candidates.push(candidate);
  return discardedCapacity;
}

/** Find the smallest member pick that preserves physical increments and converts to whole pool references. */
function fungibilityMemberAllocationIncrement(input: {
  /** Frozen catalogue containing the exact package revision. */
  readonly catalog: InventoryCatalogLookup;
  /** Current exact physical position. */
  readonly position: InventoryStockPosition;
  /** Exact pool member conversion/reference quantum. */
  readonly member: InventoryFungibilityMemberDefinition;
  /** Exact member item revision. */
  readonly item: InventoryItemDefinitionRevision;
  /** Member-side capacity of this source position. */
  readonly memberAvailable: Quantity;
}): InventoryWorkingQuantity {
  if (
    input.position.key.serialId !== undefined ||
    positionHasUnfixedIndependentMeasuredContents(
      input.catalog,
      input.position,
      input.item
    )
  ) {
    return leastCommonWorkingQuantityMultiple(
      input.member.memberQuantity,
      input.memberAvailable
    );
  }
  const packagingRevisionId = input.position.key.packagingRevisionId;
  if (packagingRevisionId === undefined) {
    return input.member.memberQuantity;
  }
  const packaging = input.catalog.packagingRevision(packagingRevisionId);
  const onePackageMemberQuantity = inventoryMeasurementAt(
    packaging.fixedContents,
    input.member.measurementAxisId,
    input.member.memberQuantity.unit
  );
  return leastCommonWorkingQuantityMultiple(
    input.member.memberQuantity,
    onePackageMemberQuantity
  );
}

/** Return whether safe automatic allocation must preserve a measured axis not fixed by packaging. */
function positionHasUnfixedIndependentMeasuredContents(
  catalog: InventoryCatalogLookup,
  position: InventoryStockPosition,
  item: InventoryItemDefinitionRevision
): boolean {
  const packagingRevisionId = position.key.packagingRevisionId;
  const packaging = packagingRevisionId === undefined
    ? undefined
    : catalog.packagingRevision(packagingRevisionId);
  return hasUnfixedIndependentMeasuredContents(position, item, packaging);
}

/** Apply the common scope to one immutable member revision, rather than every revision of its stable item. */
export function inventoryFungibilityMemberSelector(
  item: InventoryItemDefinitionRevision,
  scope: InventoryFungibilityScope
): InventoryStockSelector {
  return normalizeInventoryStockSelector({
    ...scope,
    itemId: item.itemId,
    itemRevisionIds: [item.revisionId],
  });
}

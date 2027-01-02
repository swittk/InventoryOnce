# InventoryOnce

`@inventoryonce/core` is a framework-free inventory truth package with zero runtime dependencies. It records what physically happened, keeps current stock rebuildable from committed events, and gives normal application code small verb-grouped APIs instead of journal legs, graph deltas, or balance edits.

## Implemented truth

- Every stock position names an immutable item revision. Package-shaped stock also names the exact immutable package revision. Heterogeneous package compositions, read-only collections, and mutual-fungibility pools are separate immutable catalogue revisions. Catalogue construction deep-copies and freezes caller-owned revision values so later alias mutation cannot change replay.
- Item definitions remain immutable, but item configurations can be revised by publishing a newer active definition and explicitly transitioning current stock with the exact `stock.planRevisionTransition` / `stock.transitionRevision` workflow; historical receipts are not rewritten. See [prospective item-revision transitions](docs/item-revision-transitions.md).
- Quantity is an exact vector: one primary stock axis plus independently measured axes such as actual weight. No epsilon math or guessed unit conversion is used.
- Event `occurredAtEpochMs` is the real-world time as safe-integer epoch milliseconds. Durable `recordedAtEpochMs` and `recordSequence` say when and where the fact was stored.
- A stock position has one optional **direct placement node**. Placement nodes are generic application identities: the kernel does not know or special-case rooms, shelves, boxes, trolleys, vehicles, people, or any other domain noun.
- A node may accept direct placement and may itself be placed beneath another accepting node. A standalone room/shelf/bay needs no inventory stock. A node representing a cabinet/trolley/tote may instead be **embodied by one live serialized inventory resource**; its parent and lifetime are then derived from that resource, while descendants retain their direct anchors.
- Fungible quantity cannot own placement children. `stock.individualize(...)` splits exactly one physical unit into a new serial and can atomically make that instance a placement-capable node. Once empty, `stock.deindividualize(...)` merges it back into fungible stock and permanently retires the old current serial/node identity; a later unit receives a fresh identity. Exact correction of the mistaken retirement event is the only normal way to revive that identity.
- Intentionally detached or genuinely missing stock remains conserved/accounted inventory with a kernel-owned whereabouts lifecycle, last-known placement, times, actor/source provenance, and append-only outcome history. It is not ordinary usable/reservable/automatically allocatable stock until placed again. `issue` means it left the inventory world; `scrap` means it was destroyed.
- Placement, association, and transformation genealogy are different structures with different invariants. Placement has one parent and no cycles; association is reversible relationship truth; genealogy is append-only production lineage.
- Corrections append a delta and point to the retained root event. They never edit or delete earlier events. `stock.planCorrection(...)` runs the same replay without writing; new corrections retain their replacement assertion so later historical repair can recompute current truth rather than stack a stale delta.
- Late-discovered historical facts are opt-in. `stock.planHistorical(...)` / `stock.recordHistorical(...)` atomically replay existing physical verbs at their occurrence time while retaining one append-only repair envelope at the durable record time. Applications that never call these methods keep the same normal API and hot path.
- `read.events(...)` provides indexed, paginated retained-event history. Embedded historical assertions participate in resource/kind/time matching without becoming independent durable records.
- Broad reservations are checked together. Divisible rows use exact max-flow; a merged row containing many equal intact packages/serial pieces stays one integer-capacity group instead of one search node per piece. Allocation may bind a claim to exact positions later, but it cannot bind part of one intact package or serial row.
- Count work is snapshot → observation → reconcile. One count is frozen to one item revision and record sequence. Reconciliation applies only the discrepancy that existed at observation time, so later legitimate movement stays intact. `counts.replaceAbsolute(...)` publishes the completed count and any adjustment in one revision under the supplied operation ID. No open count is visible between selection and completion. A transfer-bound position accepts an unchanged observation but rejects a nonzero discrepancy, since only the structured transfer lifecycle can change transfer-bound stock.

There is no `Substock` type and no second container/location authority. A place is a standalone placement node; an inventoried physical holder is one placement node explicitly embodied by one live serial resource. Stock, package, lot, status, owner, custodian, disposition authority, and configured extra dimensions remain independent facts, while embodiment is the enforced bridge between unique stock identity and topology.

## Normal API

Provide a durable storage adapter, declare the selected definitions, then use physical verbs:

```ts
const itemV1 = defineScalarInventoryItem({
  itemId: "item-a",
  revisionId: "item-a-v1",
  axisId: "pieces",
  unit: "piece",
});

const box20 = defineScalarInventoryPackaging({
  revisionId: "item-a-box-20-v1",
  item: itemV1,
  packageUnit: "box",
  contains: "20",
});

const inventory = createInventoryOnce({ storage });

await inventory.catalog.extend({
  operationId: "publish-item-a-v1",
  occurredAtEpochMs: catalogueApprovedAtEpochMs,
  extension: {
    itemRevisions: [itemV1],
    activeItemRevisionIds: { "item-a": itemV1.revisionId },
    packagingRevisions: [box20],
  },
});

await inventory.placement.define({
  operationId: "define-carrier-a",
  occurredAtEpochMs: setupAtEpochMs,
  nodeId: "carrier-a",
  placementNode: {
    category: "application-defined-storage-unit",
    acceptsPlacement: true,
  },
});

await inventory.stock.receive({
  operationId: delivery.id,
  occurredAtEpochMs: delivery.receivedAtEpochMs,
  to: {
    itemId: "item-a",
    placementNodeId: "carrier-a",
    lotId: delivery.lotId,
  },
  amount: packageAmount(3, "item-a-box-20-v1"),
});

// One topology event moves the carrier and everything already beneath it.
await inventory.placement.move({
  operationId: "move-carrier-a",
  occurredAtEpochMs: movedAtEpochMs,
  nodeId: "carrier-a",
  into: "room-2",
  destination: { acceptsPlacement: true },
});

// Partial stock can be taken out without pretending it left inventory.
const detached = await inventory.stock.detach({
  operationId: "take-one-package-out",
  occurredAtEpochMs: takenAtEpochMs,
  from: {
    itemId: "item-a",
    placementNodeId: "carrier-a",
    lotId: delivery.lotId,
  },
  amount: packageAmount(1, "item-a-box-20-v1"),
});

// Use this detach's kernel-owned cohort identity, not the first unresolved stock
// elsewhere in the warehouse.
const detachedWhereaboutsId = detached.event.stockEffects.find(
  (effect) => effect.position.whereaboutsId !== undefined
)?.position.whereaboutsId;
if (detachedWhereaboutsId === undefined) {
  throw new Error("Detach did not create a whereabouts cohort.");
}
const [unresolved] = (await inventory.read.whereabouts({
  whereaboutsIds: [detachedWhereaboutsId],
})).flatMap((lifecycle) => lifecycle.currentPositions);
if (unresolved !== undefined) {
  await inventory.stock.place({
    operationId: "put-package-on-shelf",
    occurredAtEpochMs: placedAtEpochMs,
    from: unresolved.key,
    into: "shelf-c13",
    amount: packageAmount(1, "item-a-box-20-v1"),
  });
}
```

A fungible physical holder can become unique and placement-capable without application-side graph bookkeeping:

```ts
await inventory.stock.receive({
  operationId: "receive-cabinets",
  occurredAtEpochMs,
  to: { itemId: "cabinet", placementNodeId: "store" },
  amount: stockAmount("20", "piece"),
});

await inventory.stock.receive({
  operationId: "receive-kit",
  occurredAtEpochMs,
  to: { itemId: "kit", placementNodeId: "store" },
  amount: stockAmount("1", "piece"),
});

await inventory.stock.individualize({
  operationId: "individualize-cabinet-17",
  occurredAtEpochMs,
  from: { itemId: "cabinet", placementNodeId: "store" },
  amount: stockAmount("1", "piece"),
  serialId: "CAB-17",
  asPlacementNode: {
    category: "cabinet",
    acceptsPlacement: true,
  },
});

await inventory.stock.transfer({
  operationId: "put-kit-in-cabinet-17",
  occurredAtEpochMs,
  from: { itemId: "kit", placementNodeId: "store" },
  toPlacementNodeId: "CAB-17",
  amount: stockAmount("1", "piece"),
});

// This moves cabinet stock to room-2; topology follows the resource automatically.
await inventory.placement.move({
  operationId: "move-cabinet-17",
  occurredAtEpochMs,
  nodeId: "CAB-17",
  into: "room-2",
});

// Empty all direct stock and child nodes before retirement or de-individualization.
await inventory.placement.moveContents({
  operationId: "empty-cabinet-17",
  occurredAtEpochMs,
  nodeId: "CAB-17",
  into: "room-2",
});

await inventory.stock.deindividualize({
  operationId: "return-cabinet-17-to-generic-pool",
  occurredAtEpochMs,
  from: {
    itemId: "cabinet",
    serialId: "CAB-17",
    placementNodeId: "room-2",
  },
  amount: stockAmount("1", "piece"),
});
```

The old `CAB-17` serial/node remains in retained history but cannot receive stock or be silently reused. Another cabinet may later be individualized under a fresh identity such as `CAB-42`.

The façade groups are:

- `catalog`: extend selected retained definitions and active pointers, inspect exact revisions, or explicitly publish a complete catalogue.
- `compositions`: read exact/active heterogeneous package definitions and atomically open whole exact source packages into their frozen output vectors.
- `transformations`: define, preview, and run reusable revision-frozen physical transformations.
- `collections`: read exact/active “same brand”, “All OCPs”, or other taxonomy revisions; summarize exact members and only explicitly declared scalar roll-ups.
- `fungibility`: summarize explicit mutual-substitution pools and issue/transfer/scrap exact member rows through one frozen pool revision.
- `stock`: receive, issue, transfer, detach, place, mark missing, individualize/de-individualize physical units, change independent dimensions, pack, unpack, transform, scrap, and correct.
- `placement`: define/correct standalone or embodied nodes, move/unplace one node, evacuate direct contents, and explicitly issue/scrap/re-status all current subtree contents when that is the physical action.
- `lots`: define and append-only correct item-scoped lot metadata.
- `transfers`: prepare, dispatch, partially/fully receive, or release one time-separated physical transfer.
- `reservations`: reserve, refine, allocate, release, expire, and consume.
- `counts` supports both single-position replacement and count sessions. After observing a sheet, call `counts.planReconciliation(input)` with a fresh reconciliation command. It returns the observed `count`, the `basedOnWorldRevision` and an optional adjustment `event`. A matching sheet has no adjustment. Preview uses the same indexed history selection and physical observation time as `counts.reconcile(input)`. It leaves the operation ID available. Reconciliation plans again against current stock. Callers requiring approval of an exact revision must compare the returned revision at publication.
- `traceability`: associate and disassociate; transformation genealogy comes from `stock.transform`.
- `read`: scoped physical availability, summaries, allocation previews, positions, whereabouts/history, placement topology, catalogue revisions, events, reservations, counts, global availability/feasibility, and coherent whole-world snapshots.

Treat journal events and stock positions as read-only. Readers may share immutable records across pages and snapshots. Make a copy only if your application needs to edit a result.

The same `operationId` always freezes the same complete intent. An exact retry returns the earlier result. A changed retry fails before planning or writing.

### Placement and whereabouts semantics

For a standalone place, `placement.move({ nodeId, into })` changes only the node's direct parent. For an embodied node, the same call moves its unique stock instance and derives the node parent from that stock placement atomically. InventoryOnce discovers the current parent inside the durable planning fence, checks optional `expectedParent`, target capability, embodiment ownership, one-parent ownership, and cycles. Descendant stock retains the same exact position identities and direct anchors.

An embodied resource cannot be issued, scrapped, transformed away, or de-individualized while its node has direct stock or child nodes. `placement.moveContents({ nodeId, into })` evacuates every direct stock row and direct child node as one event; nested descendants remain under their immediate child. Once empty, destruction retires the node with the resource, while de-individualization returns one unit to fungible stock and retires the old serial/node identity. Rebuildable parent/child, direct-stock, serial, and embodiment indexes accelerate these checks without becoming another source of physical truth.

On indexed storage, moving direct contents reads the source's exact rows and immediate child bindings plus the destination's ancestry. Stock, independently moved child edges, and edges driven by embodied serials publish together in the same event and revision.

`stock.detach(...)` removes an exact quantity from its known direct placement while keeping it in current inventory. `stock.markMissing(...)` records that the unresolved cohort is genuinely missing. `stock.place(...)` gives detached/missing stock a new known direct placement. InventoryOnce derives and preserves the lifecycle identity; callers do not invent graph edges or cohort IDs.

`read.whereabouts()` returns current unresolved lifecycles with origin provenance. `read.whereaboutsHistory()` also returns resolved lifecycles, including later placement, issue, scrap, count adjustment, correction, or historical-repair events. The current view can use live unresolved positions by item or last placement. The history view uses retained cohort postings, including resolved and invalidated lifecycles. An unfiltered report reads the corresponding whereabouts index. Broad on-hand reporting includes unresolved stock as accounted truth, while ordinary usable availability, reservations, and FIFO/FEFO picking exclude it until placement is known again.

### Corrections and late historical evidence

Normal applications keep using the existing verbs. Historical capabilities are additive and do not run on ordinary current reads/writes.

On an indexed adapter, previews and eligible native writes read the events connected to the proposed changes, including earlier corrections, dependent assertions and graph evidence. A typed authoring callback selects a declaration. The library reads its exact definitions before constructing the event. Each assertion in a bundle can still reference earlier inputs and outputs. Replay extends the captured lookup with the definitions from the connected events. A heavily connected history can still require substantial replay.

Indexed readers retry a racing publication at a fresh head. They recheck selected revisions before publication. Explicit catalogue exports and adapters without the required capabilities can still use complete snapshots.

For a report of effective physical activity, use `inventory.read.effectiveStockMovements(from, through)` with inclusive UTC epoch milliseconds. This resolves corrections and omitted assertions by authored occurrence time. Use `read.events` for the retained audit trail. Use `read.eventsById(ids)` and `read.lots(itemId, lotIds)` to resolve a batch of source facts or lot masters. `read.summaryAndAvailability(selector, atEpochMs)` gives both views at the same publication.

```ts
const correction = await inventory.stock.planCorrection({
  operationId: "correct-receipt",
  occurredAtEpochMs: learnedAt,
  correctsEventId: receipt.event.eventId,
  reason: "The receipt contained five pieces.",
  replaceWith: plans => plans.receive({
    occurredAtEpochMs: originalReceiptAt,
    to: originalPosition,
    amount: stockAmount("5", "piece"),
  }),
});
```

For evidence learned late, one repair may assert several existing physical verbs atomically. `outputOf(...)` safely carries kernel-owned cohort identity from an earlier assertion:

```ts
await inventory.stock.recordHistorical({
  operationId: "cart-loss-audit",
  occurredAtEpochMs: learnedAt,
  reason: "Two pieces were missing and later recovered.",
  assertions: [
    {
      assertionId: "missing-two",
      assert: plans => plans.markMissing({
        occurredAtEpochMs: missingAt,
        from: sourcePosition,
        amount: stockAmount("2", "piece"),
      }),
    },
    {
      assertionId: "found-two",
      assert: plans => plans.place({
        occurredAtEpochMs: foundAt,
        from: plans.outputOf("missing-two"),
        into: "store",
        amount: stockAmount("2", "piece"),
      }),
    },
  ],
});
```

Fungible under-accounting may become a typed recorded-deficit interval only under `InventoryDeficitPolicy.Record`; serialized negative identity is always rejected. Present-time physical truth remains the existing count lifecycle. See [`docs/historical-repair.md`](docs/historical-repair.md) and [`docs/performance-and-indexing.md`](docs/performance-and-indexing.md).

Retained history is paged with `read.events(...)`. Use its opaque `nextCursor` for a stable traversal that excludes concurrent appends; set `direction: InventoryEventQueryDirection.Descending` for newest-first investigation. Use `movedPlacementNodeIds` to page direct parent changes of specific nodes without reading all receipts at those nodes. It selects top-level placement changes in the retained journal. Equal-time assertions inside one repair retain caller priority subject to explicit `afterEventId` prerequisites.

## Package and measurement truth

Human package text is not identity. These two rows must never merge:

```text
(item-a-v1, store, package=item-a-box-20-v1) -> 40 piece
(item-a-v2, store, package=item-a-box-24-v1) -> 48 piece
```

Moving intact package stock requires `packageAmount` for that exact revision and a whole package count. An application that already normalized its human unit vocabulary may use `inventoryAmountFromUnit(...)` to resolve that unit against one exact item revision; ambiguous package labels fail closed. `assertInventoryAmountSum(...)` proves a declared child/lot split exactly equals its parent after package resolution instead of rebuilding measurement arithmetic in the adapter. Homogeneous opening uses `stock.unpack`; creating intact packages uses `stock.pack`. A package containing several unlike resources uses an immutable heterogeneous composition and `inventory.compositions.open(...)` instead.

For catch-weight or similar stock, define a primary axis plus independent axes and use `measuredStockAmount`. Primary count controls position existence and normal reservations. Independent values move/adjust only when explicitly measured.

## Revision-frozen heterogeneous compositions

A calendar pack, kit, tray, or assortment containing unlike resources is not a scalar unit conversion.
It has one exact immutable composition revision attached to one exact source packaging revision:

```text
brand-x-calendar-pack-v1
  -> 21 active-A tablet
  ->  7 placebo-A tablet

brand-x-calendar-pack-v2
  -> 20 active-A tablet
  ->  5 active-B tablet
  ->  3 placebo-B tablet
```

The newer active pointer does not reinterpret old unopened stock. Transfer preserves the exact source
package revision, and opening asks the catalogue for the composition attached to that revision:

```ts
await inventory.compositions.open({
  operationId: opening.id,
  occurredAtEpochMs: opening.occurredAtEpochMs,
  from: {
    itemId: "brand-x-pack",
    placementNodeId: "store",
    lotId: "LOT-OLD",
    packagingRevisionId: "brand-x-calendar-pack-v1",
  },
  packageCount: 1,
});
```

That one event consumes one intact v1 pack and produces exactly 21 active-A plus 7 placebo-A tablets,
even when v2 is currently active. Several packs scale the full vector exactly. Opening always preserves
the source package direct placement, status, owner, custodian, and disposition authority; moving or changing
those facts is a separate explicit operation. Each frozen output definition also declares one lot policy:
`none`, strict source-lot inheritance, source-lot inheritance when present, or an explicit output lot.
The opening call may supply only the identities required by that frozen policy plus output serial,
direct placement, qualified dimensions, metadata, and genealogy. Unknown placement fields are rejected even for
plain JavaScript callers, so opening cannot hide a transfer or reclassification. Composition output
definitions may themselves produce exact packaged items, but package-to-package composition cycles are
rejected.

Composition opening is an ordinary atomic transformation underneath the façade. The event retains exact
source/output item and package revisions plus the frozen composition revision as audit evidence. The
same operation ID cannot reopen the pack with another count, placement, or composition intent.

## Revision-frozen read-only collections

Collections answer UI/reporting questions such as “same brand” or “All OCPs”. They retain exact member
item revisions and may nest exact retained collection revisions. Membership does **not** mean that one
member may fulfill another member's demand.

```text
Brand X view v1
  - Brand X old formulation
  - Brand X new formulation

All OCPs view v2
  - Brand X view v1
  - Brand Y
  - Generic Z
```

`inventory.collections.summary(...)` returns every exact member row, including zero rows under a
placement/status/owner scope. A single total is returned only when the collection revision explicitly
defines compatible reference conversions, for example one `pack` from each member contributing one
`pack-count`. Member contributions remain visible beside the total. Changing the active collection
revision never changes retained v1 membership or its historical/read semantics.

Use a collection to _show/count together_. Use a fungibility pool only when members may actually
substitute for one another according to an exact common-basis conversion.

## Revision-frozen mutual fungibility

Different item identities are never merged merely because a clinic wants to count or fulfill them
together. Define an immutable pool revision with exact member item revisions and one exact reference
equivalence into a common basis:

```ts
const brandPoolV1 = defineScalarInventoryFungibilityPool({
  poolId: "medication-a-brand-pool",
  revisionId: "medication-a-brand-pool-v1",
  basisAxisId: "dose-equivalent",
  basisUnit: "dose-equivalent",
  members: [
    { item: oldBrand },
    { item: newBrand },
    { item: doubleStrength, poolQuantity: "2" },
  ],
});
```

`inventory.fungibility.summary(...)` derives a common-basis view while retaining the exact member
positions. `plan`, `issue`, `transfer`, and `scrap` require the exact `fungibilityRevisionId`; they never
resolve an active pointer during retry. A later publication may make v2 active without changing v1 or an
operation already pinned to v1.

Automatic pool allocation currently requires each member mapping to use that member revision's primary
axis. Each member reference is also an allocation quantum: one double-strength piece mapped to two
equivalents cannot be silently split to satisfy one equivalent. Intact package, serial, and independently
measured rows may impose another quantum; InventoryOnce uses their exact least-common quantity multiple,
so incompatible package/reference ratios cannot produce fractional packages. Independent-axis
or otherwise unusual mappings remain valid for exact summaries, but callers must supply explicit
measured movement lines instead of asking the allocator to guess a split.

Pool allocation searches FIFO/FEFO candidates across members. The reservation-aware preview simulates
source removal and transfer arrivals against claims active at the selected reservation time. Ordinary
physical commands prefer a complete assignment that preserves those claims at durable record time and
use the physical assignment when no claim-preserving assignment can fill the report. Physical use-by
is evaluated at event occurrence time.
The emitted event still names the actual selected item revision, package, lot, serial, and direct placement; the
pool revision/common-basis quantities are retained as audit evidence, not as synthetic pooled stock.

Exact allocation search has a deterministic 100,000-state safety ceiling. Adversarial or unusually large
constraint combinations fail closed instead of consuming unbounded CPU; applications can use explicit
measured lines or a domain-specific indexed planner for those cases.

A pool means explicit **mutual interchangeability** only. Rebrand history of one physical resource should
normally remain one stable item with immutable item/package revisions. One-way supersession, preferred
substitute ordering, formula/BOM alternatives, and clinical therapeutic equivalence are contextual
application policies and are not silently converted into InventoryOnce fungibility.

## Recorded deficits for late or missing receipts

`InventoryDeficitPolicy.Reject` remains the fail-closed default: a policy issue with insufficient allocatable stock rejects atomically and publishes no event.

A clinic may explicitly configure `InventoryDeficitPolicy.Record`. In that mode, an ordinary FIFO/FEFO issue allocates only real positive stock, then records any genuine shortfall as one signed Issue effect at an explicit deficit position. The deficit:

- is durable physical truth and contributes to signed on-hand/net reporting;
- is returned as exact `InventoryOnceEventResult.deficit` evidence on first execution and exact replay;
- never appears as an allocation candidate or usable physical stock;
- remains visible after later receipts until an explicit correction/count/business action resolves the liability;
- retains the same operation identity, changed-intent rejection, publication, repair, and audit semantics as every other InventoryOnce operation.

In Record mode, a reported transfer may contain both a witnessed part and an unwitnessed shortage. The witnessed part retains its real position identity, source FIFO age, and line evidence. `event.unwitnessedStockMovements` identifies the exact signed source and unlabelled arrival for the remainder. It carries no lot, serial, source-age or cost evidence. Policy scrap keeps the reported reason and records its unwitnessed quantity at an unlabelled signed source. When witnessed and unwitnessed quantities share an exact row, the stock effect is their total and any line evidence applies to the witnessed remainder after subtracting the typed unwitnessed portion. The existing tracking and intact-package requirements still apply.

An unlabelled debit settles against the balance at the same exact position. If five unlabelled pieces are on hand and the report has two unwitnessed pieces, three remain at the source and the event still records both unwitnessed pieces. A witnessed arrival can also pay down a negative destination balance. Its FIFO age applies to any positive stock that remains at the destination.

Structured transfer lifecycle stages require physical source stock during historical replay. A proposed correction that removes that backing stock returns an `invalid-history` conflict that identifies the lifecycle failure.

Migration may therefore preserve coherent clinic truth such as positive tracked lots plus a negative `__untracked__` row when their signed sum equals the parent balance. A negative opening is not synthesized as a receipt: it compiles to an explicit Issue deficit event. Unit identity, algebra, and unresolved workflow rows still fail closed.

## Reservations after physical loss

Ordinary issues, transfers, transformations, reclassifications, cart moves, counts, corrections, and scrap record what happened even when claims become or remain short. `stock.transform` records the supplied physical inputs, outputs, and optional lineage; it does not reserve those inputs or require claims to remain feasible. Policy recording prefers unallocated stock when it can fill the request. Claims and exact allocation evidence stay in place. Explicit reserve, refine, and allocate still require feasible claims, and consumption still requires the exact recorded fulfillment.

Call `inventory.read.reservationFeasibility()` after those operations. It checks current published stock against claims active at the authority clock time. Pass an exact time as `inventory.read.reservationFeasibility(at)` to use reservation creation, expiry, and terminal-status intervals at that time; this does not rewind the stock projection. It returns each competing item/axis group with exact `requested`, maximum `fulfillable`, and `shortage` quantities plus the affected reservation IDs. Lifecycle commands cannot be dated before creation/an earlier lifecycle change or after their durable record time. Late physical truth must come through scrap, count reconciliation, or correction instead of backdating the current claim book.

## Rebuildable performance indexes

Indexed adapters can serve ordinary FIFO/FEFO planning and stock summaries from the selected physical
pools at one published revision. A batch plans its requests in order and commits one event and one
receipt. Current exact holds, lot expiry, ancestor use-by and FIFO origins stay with the affected
positions. Repeating an operation returns its frozen allocation evidence, even after the chosen stock
has moved. For ordinary item screens, use `inventory.read.summary(selector)` for physical breakdowns,
`inventory.read.planAllocation(input)` for FIFO/FEFO previews, and `inventory.read.scoped(input)`
for physical availability and exact holds. Indexed adapters serve these reads through their existing
position and pool indexes; adapters without that capability use the canonical published world.

Collection and fungibility summaries capture their exact member rows and definitions at the same
published revision. Transformation and fungibility previews use selected inputs; revision-transition
previews also read the source revision's current reservation, count and transfer blockers. These paths
reuse the same semantic owners as canonical planning. See [the performance and indexing contract](docs/performance-and-indexing.md)
for their dependency bounds, metadata and embodied-stock publication, and historical exceptions.

```ts
const scoped = await inventory.read.scoped({ selector, atEpochMs: at });
const { worldRevision, revisions, itemRevisions, packagingRevisions } = scoped;
```

The scoped result binds every quantity, retained definition and position ancestry to one `worldRevision`
and one `atEpochMs`. It reports physical, expired, deficit and exactly held stock through the existing
physical reducer. Explicit revision filters retain requested empty revisions; an unrestricted item read
includes revisions with selected signed positions and the published active revision even when empty.
All retained item and package definitions for that item are included, so unit/package selection can use
the returned context. Each position includes its direct-to-root `ancestry`. Omit `atEpochMs` to sample
the authority clock after the opening publication read. This time evaluates expiry and claim activity;
it does not rewind physical stock.

The `/storage` helper `readInventoryScopedStockAvailability` remains the one-revision adapter-facing
reader over the same pool and reducer. Existing scoped scale measurements cover that helper.
`inventory.read.availability(selector, at)` and `read.summaryAndAvailability(selector, at)` report
the selected physical positions and feasibility for all reservations on that item. The item index
includes claims on retired revisions that have run out of stock. A location filter narrows the
positions while preserving shortages elsewhere on the same item.
Use `read.reservationFeasibility(at)` to check every item in the warehouse. Use `read.scoped`
for physical stock and exact holds without solving broad reservations.


Correctness does not require hot reads to replay or scan the complete journal. The projection rebuilds
and durably publishes several derived indexes with the same world revision:

- exact position identities by stable item and immutable item revision; exact-revision selectors use the narrower revision index directly;
- current uninterrupted positive-layer start time by exact position for FIFO;
- current positive position by item-scoped serial identity.

Normal item and collection reads therefore inspect the selected item or exact member positions. Reservation feasibility uses
revision-local positions. FIFO/FEFO planning reads the projected layer timestamp and current lot/placement-ancestry
use-by instead of replaying all events once per candidate. Serial uniqueness is refreshed only for serials
touched by the atomic event. The indexes are included in content-root/conformance checks and are rebuilt
from the immutable event stream in replay tests, so they remain cache/projection truth rather than a
second mutable authority.

Use `inventory.read.stockOverview(itemIds, atEpochMs)` for signed `revisionTotals` and
positions with expiry by item, including items with no balance. For physical and
deficit totals and groupings by location, lot, owner and other dimensions, use
`inventory.read.summary(selector)`. Use `inventory.read.itemWork(itemId)` for retained counts and
reservations, including closed work. Pass a second argument such as
`inventory.read.itemWork(itemId, "cycle")` to select counts by exact source reference
while keeping the item's reservations. Document ports index `countSourceKey` with the
namespace, record kind, presence and record key. For expiry alone, `inventory.read.datedPositions(itemIds, atEpochMs)`
returns keys with their effective use-by and expired flag, without calculating totals.
All three are available on a frozen snapshot. The document
adapter reads current rows and keyed definitions. Storage without those indexes uses the published world.

For a report and related reads at the same revision, await all reads in a read-only callback.
InventoryOnce retries the callback if another writer publishes before it finishes.

```ts
const result = await inventory.read.withRevision(async reports => ({
  revision: reports.worldRevision,
  overview: await reports.stockOverview(itemIds, atEpochMs),
  latest: await inventory.read.events({ limit: 8, direction: InventoryEventQueryDirection.Descending }),
}));
```

To refresh a previously accepted report, call `reports.stockChangesSince(previousRevision)`
inside the callback. For the same inventory and selection, refresh the returned item IDs.
An empty set means no stock changed. An `undefined` result requires a full refresh, for
example after a missed peer publication or placement change. Time moves independently of
writes. Refresh expired flags when crossing a use-by instant in either direction. Retain
the new report only after `withRevision` resolves. The change history is bounded and local
to the document adapter. It adds no durable records.

Sorting and flow/search work still scales with the selected candidate/claim set. Exact reservation and
fungibility search retain deterministic safety ceilings and fail closed on adversarially large constrained
assignments rather than hiding an unbounded operation behind a convenient API. For deliberate full-world
audits, exports, or several whole-world views at one revision, use `inventory.read.snapshot()`. It
materializes one complete published world and exposes coherent synchronous reads:

```ts
const snapshot = await inventory.read.snapshot();
const summary = snapshot.summary(selector);
const availability = snapshot.availability(selector, at);
const packages = snapshot.packagingRevisions({ itemId });
const lots = snapshot.lots(itemId);
const placementNodes = snapshot.placementNodes();
const ancestry = snapshot.placementAncestry("carrier-a");
```

The snapshot also exposes collection/fungibility summaries, composition revisions, allocation previews,
events, reservations, counts, and reservation feasibility. Every method is synchronous after the one
published-world read and reports the same `worldRevision`. Use `inventory.read.world()` when the complete
world value itself is required. Application code can decorate scoped or snapshot facts with names,
pricing policy, organization scope, permissions, or transport DTOs without repeating inventory arithmetic.

The deterministic projection-index tests exercise a fixed 32-candidate run through positive-layer reset,
direct-placement transfer, a same-quantity backdated correction, full event rebuild, and FIFO planning with the
retained event records made unreadable. This is a guard against history replay in the candidate loop, not
a flaky wall-clock benchmark.

## Durable storage protocol

`@inventoryonce/core/storage` contains the adapter contract, coordinator, generic repair functions, failpoint vocabulary, and reference in-memory adapter.

Before `begin`, the pure planner computes and validates the complete next world: optional committed event, projection, reservation book, count book, and receipt. `begin` atomically says whether this caller created the row or found an exact retry, and freezes that full plan under one operation ID and base world revision. Event/projection/reservation/count/receipt writes may happen separately, but staged values stay invisible. `complete` publishes the full world revision at once.

Because the complete plan is durable while an operation is applying, `repairInventoryDurableOperations` can finish it without the original command planner. Completion first publishes the world head, then retains the small receipt and optional event needed for exact retry while dropping the full repair plan. A crash between those writes leaves a visible world plus an applying plan that repair only needs to compact. Abort first atomically claims the same publication fence; only the abort claimant may write terminal abort history, while a publication compare-and-set requires that no abort claim exists. Abort is terminal and drops the same heavy values while publishing none of them. The reusable conformance suite injects failures immediately before and after Begin/Event/Projection/Reservations/Counts/Receipt/PublishWorld/CompactOperation/Complete/ClaimAbort/Abort and the corresponding migration boundaries over stock, catalogue-only, lot-master-only, placement-node-master-only, placement-only, traceability-only, reservation, count, reservation-consume, and count-reconcile plans. It compares the repaired world to the plan's exact content roots, checks normal public reads and terminal compaction, and proves broken adapters that drop catalogue/projection/book rows or required projection indexes are caught.

On newly published events, the canonical coordinator and native publishers retain the original command intent and receipt revision. The reference adapter can therefore recover that original receipt from a published-world snapshot, including its reservation or count identity when present, without applying the event again. Operation records remain the receipt authority for changes that publish no new event, including reservation or count changes and a facade operation that binds an existing kernel event. Reopening durable storage must retain those operation records; a world-only snapshot does not contain their receipts. An exact kernel retry compares the physical event facts and returns the retained published event with its original receipt evidence. When a facade first binds an existing kernel event, the new operation receipt keeps that fact's original record time even when the binding occurs later.

The included memory adapter is the executable reference, not a production database adapter. A real adapter must pass the same conformance/failpoint suite and provide its advertised atomic or repairable publication guarantee. Configuring the reference adapter's deterministic failpoint mode routes nonstaged events through canonical repair coordination. These instrumented runs exercise recovery and do not establish ordinary native-path coverage; supported noninstrumented operations retain their indexed publication requirement.

Low-level `/storage` delta appliers consume planner-produced or adapter-conformant protocol records. They are deliberately not a second application-input validation layer: adapter conformance establishes those cross-field semantics once, and the appliers enforce only the structural/base-book invariants needed for durable publication. Hand-building a semantically invalid delta is implementer misuse, not a supported kernel input that the reducer must revalidate.

## Migrations

`@inventoryonce/core/migrations` lets application code declare typed bounded legacy queries. A declaration plugin may receive a catalogue owned elsewhere and return side-effect-free opening/traceability facts. A complete source plugin may instead reconstruct both the frozen native catalogue and the declaration from those same typed reads; this is the appropriate boundary when legacy item/package definitions are themselves part of the migration.

`createInventoryMigrationPlanFromSourcePlugin(...)` returns `{ catalog, plan }`. It still performs no writes: plugin code owns application-specific queries and translation, while InventoryOnce compiles the returned native bundle through ordinary catalogue, event, projection, graph, and diagnostic invariants. The same named query declarations remain reusable for compatibility reads.

Compilation replays the full ordered event set through the real projection/graph rules; a cross-row conflict blocks the whole plan before apply. Dry-run does not write target storage. Durable apply freezes one manifest containing the full plan digest, ordered operation IDs, exact reviewed target root, and complete next-world batch. It stages that whole batch invisibly, publishes it in one world revision, then drops the heavy repair plan. The adapter suite crashes before and after MigrationBegin/MigrationWorld/MigrationPublishWorld/MigrationCompactManifest/MigrationComplete/MigrationAbort and requires planner-free repair or safe terminal abort at every cut. An exact retry resumes the frozen batch; adding, removing, or changing rows under the same migration ID fails closed. The same typed query reader can be reused for temporary legacy/native compatibility reads so the legacy query is not rewritten in two places.

## Export boundaries

- Package root: grouped façade, catalogue/amount/measurement/selector values, and read-result types.
- `/kernel`: event builders, reducers, exact placement/allocation/feasibility/count/correction/traceability machinery.
- `/storage`: durable plan/storage/coordinator/repair contract.
- `/migrations`: typed legacy query/plugin, dry-run, comparison, and durable apply contract.

The root deliberately does not export event constructors, projection reducers, durable writes, or migration application machinery.

## Code-to-model implementation conformance

The formal models are connected to the real public TypeScript surface by a generated coverage ledger and executable refinement traces. Run:

```sh
pnpm conformance:generate
pnpm assurance
pnpm conformance:check
```

The audit enumerates every public API and semantic field, validates every referenced TLA symbol, requires executable witnesses for state/result refinements or emits an explicit gap, and includes the migration/storage machinery. Bounded traces in this standalone repository execute the real facade against the memory reference adapter. Downstream integrations must verify their Mongo/SQLite adapters and the application calls for receipt, issue, transfer, and absolute count. See `formal/IMPLEMENTATION_CONFORMANCE.md`.

## Formal boundary and future work

`pnpm formal` checks bounded TLA+ models for generic placement topology, ancestor-move stability, detached/missing resource dimensions, heterogeneous composition revisions, read-only collection views, explicit revision-frozen fungibility, broad reservations (including unavailable unplaced stock and shortage after ordinary physical recording), association/genealogy meanings, movement-safe counts, dual measurements, distributed rights, correction history, complete-plan durable publication, refinement, repair liveness, and package identity.

The composition and collection models were committed before their TypeScript surfaces. `CompositionRevision`
uses the exact 21+7 and 20+5+3 generations and proves revision-pinned opening, transfer preservation,
idempotent intent, exact reports, and component-potential conservation. `CollectionView` proves retained
member views preserve item identity and grant no substitution authority. Executable companions cover
catalogue publication/retention, opening, exact member/roll-up summaries, cycles, alias mutation, retry,
and index-local reads.

The fungibility model was likewise committed before the TypeScript surface. The current implementation has
executable companions for revisioned definitions, exact common-basis summaries, reservation-aware
FIFO/FEFO selection, and issue/transfer/scrap events that retain member identity. Broad reservations
whose own claim is directly denominated in a fungibility-pool basis remain a modeled future extension;
current pool movements retain the existing item-reservation book and its exact item claims. One-way/priority/clinical substitution remains outside mutual fungibility.

Most single-authority semantics above now have TypeScript companions. `DistributedRights` remains a future design constraint for offline/multi-writer stock. The TLA+ models are bounded state machines, not a proof of arbitrary TypeScript or arbitrary database code. See `formal/README.md`, `formal/FOUNDATIONS.md`, and `formal/TOOLING.md` for the exact claims.

Required local gates are `pnpm check`, `pnpm test`, `pnpm build`, and `pnpm formal`. When `.nvmrc` exists, run every listed `pnpm` command with that Node version; only when `.nvmrc` is absent use a Node version permitted by `package.json#engines`.

## Authority cutover admission

InventoryOnce does not treat `mode === "authoritative"` as a sufficient write
fence. A host application must use atomic writer admission around every legacy
physical workflow and claim the cutover fence only after the active writer set
is empty. A host adapter must apply equivalent writer admission at every legacy
write boundary, such as whole workflows, line-level mutation ledgers, and direct
source triggers. Once the fence is claimed, further legacy source writes must fail closed.
Before changing the writer for existing external data, stop accepting work on
the old writer **and drain its in-flight writes**. Finish or translate staged
operations and normalize indexed columns before opening them under the new
writer. Merely transferring read access or recognizing old receipts is not a fence.

Crashed admissions remain explicit repair work. The generic core deliberately
does not prescribe a timeout that could erase a writer whose database outcome
is unknown.

## Formal implementation assurance gate

The package ships a mechanical code-to-model correspondence gate in addition to TLC:

```sh
pnpm assurance:generate  # regenerate exact API, field, trace, and gap manifests
pnpm assurance           # audit the current source against those manifests
pnpm formal              # run every registered bounded TLA+ model
```

The assurance audit includes the `/migrations` surface and every public input/output field. It requires executable state/result abstraction, bounded real-facade traces, retry/rejection semantics, and the memory reference-adapter/failpoint evidence owned by this repository. Downstream integrations must verify Mongo/SQLite adapter conformance and their calls to `receiveMany`, `issueManyByPolicy`, `transferManyByPolicy`, and `counts.replaceAbsolute`. See `formal/IMPLEMENTATION_CONFORMANCE.md` and `formal/implementation-conformance/FORMAL_COVERAGE_GAPS.json` for the exact claims and remaining bounds.

## Opening-snapshot workflow disposition

Opening-snapshot migration treats the current `InventoryStock` and lot state as physical authority at the frozen snapshot time. Legacy pending or started workflow rows whose historical outcome is unknown are retained as typed `snapshot-superseded-do-not-replay` audit evidence rather than guessed as completed or aborted. A disposition contributes no physical event, is part of the reviewed plan digest, survives durable applying and terminal manifest compaction, rejects changed-disposition retry, and cannot later resume after the legacy writer fence. Algebraic disagreement or unresolved unit identity still blocks migration.

### Document-backed durable storage

Concurrent full-world reads on one adapter share a reconstruction only when they capture the same publication. A later read can extend its last verified checkpoint with the new immutable journal suffix. A cold open still reads the checkpoint and its entire suffix. Verification of indexed state roots also depends on the size of the published state.


This is one optional adapter, not a prerequisite for using InventoryOnce.
Keep an existing `InventoryDurableStorage` implementation, or use the in-memory
adapter for a local session. Import document-specific helpers only at the
composition boundary:

```ts
import { createInventoryOnce } from "@inventoryonce/core";
import {
  createAtomicDocumentInventoryOnceDurableStorage,
  type InventoryOnceAtomicDocumentPort,
} from "@inventoryonce/core/document-storage";

export function openWarehouse(documents: InventoryOnceAtomicDocumentPort, namespaceId: string) {
  const storage = createAtomicDocumentInventoryOnceDurableStorage({ documents, namespaceId });
  return createInventoryOnce({ storage });
}
```

Use `createAtomicDocumentInventoryOnceDurableStorage` from
`@inventoryonce/core/document-storage` with a shared `InventoryOnceAtomicDocumentPort`
and a stable namespace. InventoryOnce owns the publication fence, retained
journal and indexed state, reservations, snapshots, and retry/repair order. The
host binds document schemas and atomic database operations, and keeps access
control and external migration policy outside this adapter.

An optional `InventoryOnceDocumentExtension` declares any host-owned record kinds
and defines their facts in `projectWorld` so that corrections, migration and full-world
repair rebuild the same rows. Hooks that own no facts need no projector.
An extension that supplies only `projectWorld` uses full-world publication so
its facts cannot lag behind native changes. Supply `projectEvent` to maintain
them on native event publication as well. Return one final fact or tombstone per
`(recordKind, recordKey)` in a projection, not an ordered list of edits to a key.
A native projector can return `undefined` to request full-world publication when
`projectWorld` is configured. Use an empty list when an event changes no host facts.
Count and reservation changes without stock effects, and unchanged catalogue
declarations, publish no journal event. A projector may derive facts from that
state, so by default an extension with `projectWorld` uses full-world publication
for them. Set `factsChangeOnlyWithEvents: true` when every fact comes from journal
events, or from state that only changes together with one. Those operations then
publish from indexed rows, at a cost that does not grow with the journal, and
leave the host facts as they are. The adapter does not verify the promise, and a
false one leaves facts stale. Unsetting the option later does not repair them:
full-world publication writes only the facts whose projected value the publication
itself changes. Internal segmented catalogue adapters return
`{ requiresWorldPublication: true }` when a full world is needed; `undefined` still
means the captured head changed.

The application can validate count inputs and capture idempotent projection
evidence through `beforeStatePage`. Its predecessor reader serves only the
affected facts frozen with that repair page, even on retry. Set
`beforeStatePageKinds` to the kinds the hook reads to avoid capturing unrelated
before-images. Use the same extension for every writer to a namespace;
different policies need a separate namespace or explicit migration of those facts.

A port must make conditional head updates atomic across processes and preserve
the visibility of immutable writes before head publication. Repair finishes the
contiguous journal first and then the corresponding current-state pages; a stale
or interrupted process must never advance a cursor past incomplete writes.

For stock reports, index live facts by namespace, kind, item ID and record key.
The document writer also derives two searchable columns from the current payload.
Index `hasUseBy` on lot and placement definitions and `lotIdentity` on balances.
A dated placement selects descendants through current parent links. A move never
requires copying the inherited use-by to each balance. These columns stay outside
journal entries, repair plans and stock roots. Empty identity lists match
nothing. Apply all filters before limiting the page.

For an adapter driver, pin point, batch, and indexed reads to the primary (or
equivalent consistency with the repaired head). Indexed pages are ordered by
record key; a short but nonempty page is not the end. Await all reads inside
`withInventoryReadSnapshot` and return materialized values, not a snapshot or
its segment readers. Keep permission checks and application-owned extensions
at the caller boundary. If multiple reads must agree on one revision, require
the storage’s native `withInventoryReadSnapshot` method; the optional wrapper
cannot provide that guarantee on hosts with only individually fenced reads.

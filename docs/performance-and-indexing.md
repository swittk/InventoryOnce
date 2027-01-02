# Performance and indexing contract

The [storage cost checklist](storage-costs.md) maps the public operations to the document reads, conditional writes and retained fields that support them.

InventoryOnce is intended for very large retained ledgers and warehouses. Historical repair is opt-in; applications that never use it must not pay history-replay cost on ordinary current reads or writes.

## Hard contracts

1. Current `positions`, `summary`, `availability`, placement, reservation, and ordinary movement paths never replay historical repair.
2. Normal operation cost must not grow with the number of unrelated historical repairs or unrelated retained events.
3. Current whereabouts queries discover unresolved positions by item, cohort or last placement. History queries use retained lifecycle postings.
4. Indexed event queries scale with matching index rows plus page size. A deliberately broad unfiltered history query may scan its requested durable sequence range.
5. Correction/historical-repair planning compares the edited balances when that is sufficient, and otherwise loads a transitive **resource dependency component**, not the complete ledger, when the adapter exposes the optional read capabilities.
6. A state-dependent plan is fenced by exact published world revision and event-journal head before adapter-native publication.
7. Unsupported indexed shapes retain the canonical coordinator. Stale indexed plans retry against the current head; neither route weakens validation.

## Rebuildable indexes

Indexes are projections, never independent physical truth. The reference implementation maintains:

- current position IDs by item, item revision, direct placement, and whereabouts cohort;
- positive serialized position and FIFO-layer provenance;
- placement parent/children and embodiment bindings;
- event sequence by whereabouts cohort, item-to-cohort and last-placement-to-cohort membership;
- current reservation, open-count and unfinished-transfer membership by exact item revision;
- event sequence by public query resource, embedded assertion kind, and correction root; and
- narrow dependency keys for serials, fungible item-revision/location pools, lots, transfers, topology, traceability, assertion IDs, and root events.

All indexes are rebuildable from retained events/current projection and are covered by corruption/differential tests.

## Optional adapter capabilities

The base `InventoryDurableStorage` protocol supports canonical complete-world coordination. Native adapters additionally implement the selected read and publication capabilities they claim.

An adapter may additionally expose:

- keyed catalogue records, active pointers and relationship buckets;
- segmented current-position, stock-pool and placement reads with stock/topology publication;
- exact lot, placement-node, serial, relation and transfer metadata reads;
- reservation and count lifecycle reads/publication, plus exact current revision-dependency reads; and
- `InventoryEventQueryStorageCapability` for indexed public event pages and internal resource-key pages.

Correction and repair callbacks return typed declarations. Resolve the selected plan against the keyed catalogue before the next assertion can refer to it. Capture the dependency component at that head, extend the same lookup with exact retained definitions and retry on a publication race. Recheck active choices before accepting a new root. A callback can select an item absent from the original movement. An explicit catalogue export remains a separate operation.

A dependency walk keeps the sequences already decoded at this cut. When further postings overlap, only unseen payloads are loaded. A resource page uses the next scalar posting as its continuation witness. An ordinary root and its corrections share dependency memberships, so expanding an already selected event does not need a second lookup for its own identity. Explicit anchors and correction targets still follow their dependency edges.

Without the event-query capability, pure/kernel planning uses the complete retained-history fallback. A production adapter claiming giant-scale historical planning should implement the optional capability and pass the same conformance and scale tests.

## Plain quantity edits

Most corrections and late entries only change fungible quantities. Another balance can depend on such an edit only through conserved stock age, placement admission or an explicit anchor. The planner therefore compares the old and new history of the edited balances first.

An exact position posting carries its event's signed change, time and age routes. The planner starts from the published balance and reads only movements after the longest journal prefix that occurred before the edit. Correcting the newest receipt reads no other receipts. An older edit reads one compact row for each later movement of the same balance, because any of them could have become short. Only the edited event and later corrections or repairs of that balance load their complete bodies.

For a native journal, write the posting with `inventoryPositionHistoryKey(positionId, movement.measurementsDelta, movement.kind)`, and query the union returned by `inventoryPositionHistoryKeys(positionId)`. Merge original and replacement keys with `combinePositionHistoryKeys` before writing a correction or repair. Rebuild the position postings if upgrading a pre-release journal that used a different position key layout. The document and reference adapters implement these rules directly.

Ordinary movements already recorded at the same time as the edit can stay in the opening balance. If there is a shortage at that time, the earlier peak can matter. A movement keeps one position posting. Its key distinguishes ordinary whole receipts, quantities with extra digits or axes, and all other movements. When only whole receipts precede the edit, the first one gives the stock age. Rewinding the later movements gives the opening quantity. A single indexed probe can rule out earlier precision changes without walking every receipt. When the opening cannot settle scale, age or shortage evidence, the planner searches earlier movements in growing, non-overlapping ranges. For a single position, an empty balance before a strictly later sequence of ordinary movements clears all three. Transfers between selected balances can carry stock age across a local empty point. A correction crossing the boundary can require the position's earlier history. It uses the dependency closure below when an edit has serials, transfers, topology, traceability or anchors, changes a lot master, uses a closed or embodied placement, or changes an age that moved elsewhere. Late entries also use it when the balance has out-of-order movements, including late entries about other balances.

A late entry puts connected facts in physical order, which can also change another lot, another item in the same placement, or the placement itself. Only a fact recorded after a physically later one can change place. The journal posts those facts under their own resource keys, so planning a late entry, or correcting a fact recorded before a later repair, reads only the out-of-order facts sharing its stock, lot or placement. It uses the closure when it finds one within the affected time. The number of other receipts on the shelf does not matter.

The closure also loads every fact using a reached placement or lot when an ordinary fact there was recorded out of order, because any later fact can decide how far a late entry moves it. A correction that changes its time, placement or lot counts as such a fact once the journal contains a late entry. Each closure step makes one posting lookup to check all the placements and lots it reached.

`affectedEventIds` names the edited facts and movements whose stock coverage changed. A receipt which merely shares a shelf is not affected.

## Dependency closure

For every other edit the planner starts from the corrected root/replacement or new/omitted historical assertions. It asks the adapter for events sharing narrow dependency keys, then expands until no newly loaded event contributes a new key.

The key design deliberately avoids item-wide coupling for serialized stock. Fungible stock is coupled at the item-revision/direct-placement/whereabouts pool because those events can affect deficit and quantity feasibility. Metadata/topology providers are joined separately so a serial at a busy location does not pull every co-located stock event.

The event-journal head returned by every indexed page must equal the projection head used by the planner. An indexed planner that loses this fence retries at the new head.

## Segmented publication

The reference and atomic document adapters publish corrections and repairs under the same world revision and journal sequence fences. The planner checks history under the configured deficit policy. Publication applies the resulting changes to the selected balances, FIFO starts, metadata, placement edges, serial bindings and traceability relations. An open count retains its observation. Reconciliation uses the corrected history at the observation time.

For `lots.correct` and `placement.correct`, `readSegmentedMetadataRoot` finds the original owner even after omission. The newest correction under that owner supplies the current assertion. An expiry or label edit preserves earlier quantity and sibling edits. Changes to placement admission or embodiment require the connected history. A removed physical receipt must be restored explicitly before editing its dates.

A historical assertion can move related predecessors that were already recorded when the repair was made. It cannot pull a subsequent ordinary command back across that repair. This keeps live placement and FIFO order reproducible during a rebuild.

An application that supplies `projectWorld` can opt into `projectsMetadataCorrections` when its `projectEvent` maintains the same host facts for a definition edit. For stock edits, set `projectsHistory: true` only when `projectEvent` can maintain the same results as `projectWorld`. Its fifth argument contains borrowed events under the same revision and sequence fences. When `afterRecordSequence` is present, these are the edited envelopes only. Read additional affected movements after that exclusive boundary. Otherwise the events cover the connected history used for stock validation. The evidence is never stored. Return `undefined` when the complete projector is needed.

Both routes retain the accepted event and receipt for exact retries. A lost publication fence requires a new plan at the winning head.

For an explicit world read the document adapter shares work across readers of the same published content. It retains one frozen, verified world. Later native appends can reuse that world only when the checkpoint, revision distance and predecessor delta identity agree. A cold read reconstructs the entire suffix. Rebuilding the indexed state roots still depends on the size of the published state.

## Enforced benchmarks

`test/historical-repair-scale.test.ts` constructs 1,000- and 10,000-event warehouses before timing runtime operations. It verifies:

- exact indexed event reads remain effectively independent of 10x unrelated history;
- correction planning loads a constant-size dependency component;
- first stock-only correction publication bypasses canonical `storage.begin`; and
- elapsed ratios stay within conservative CI-safe bounds.

The current reference run at implementation time observed approximately:

- exact retained-event read: ~0.03 ms at both 1,000 and 10,000 events;
- correction planning: ~0.5 ms with a one-event dependency component at both scales; and
- 10,000-event first correction publication: ~1.4 ms through segmented publication.

`test/historical-balance.test.ts` compares selected-balance results with complete replay across mixed histories. It also bounds the bodies and postings read when the newest or oldest of many shared receipts is corrected.

These numbers are diagnostic, not universal production promises. Structural no-scan/no-coordinator assertions are the primary regression guards; wall-clock ratios catch accidental algorithmic regressions.

## Broad work remains explicit

A full unfiltered warehouse audit, export, or canonical rebuild is allowed to be proportional to requested history. `read.world()` and `read.snapshot()` deliberately materialize a complete published world; complete catalogue publication and unfiltered master/history reports likewise retain their requested global scope. `read.reservationFeasibility()` checks every active claim and its dependencies. For an item, `read.availability()` and `read.summaryAndAvailability()` use the item posting on the reservation interval index. A physical filter limits the displayed stock. Feasibility still includes all active claims on that item, including unbacked ones on older revisions. Use `read.scoped()` for physical positions and exact holds alone.

## Stable retained-event pagination

`read.events` continuations are opaque stable-snapshot cursors. The first page freezes the visible journal head; later appends do not enter that traversal. A cursor is bound to the normalized filters and ascending/descending direction, while page size may change. Indexed adapters should stream broad pages in the requested direction and intersect the smallest indexed candidate sets for scoped pages rather than materializing every durable sequence.

### Indexed movement windows and selected identities

The document journal stores the minimum occurrence, maximum occurrence, minimum recording time and maximum recording time through each immutable sequence. The fields are `occurrenceStart`, `occurrenceBound`, `recordedStart` and `recordedEnd`. Register those numeric fields together. Both journals index UTC days and complete 1,024-day blocks for each clock. The document reader intersects posting sequences for independent filters before fetching payloads. The exact predicate resolves partial boundary days. A wide window can still include all events. Keep the posting index ordered by namespace, key and durable sequence. Direct reads and dependency replay share one posting when they need the same events. An exact position, event, serial, transfer, assertion, relation or trace node is therefore posted once. The remaining `dep:` keys select a different set of events.

A replacement is indexed at the original and superseded occurrence days as well as its own. An omission inherits its earlier assertion's days. `read.effectiveStockMovements(from, through)` returns surviving physical assertions inside that inclusive time interval using the authored dates, with the original event identity for a corrected root. It excludes the compensating envelope. Opening balances and historical valuation require separate calculations.

`read.placementParents(nodeIds)` accepts a list of displayed places and returns only their direct parent edges. The document adapter reads the selected keys in bounded batches. Roots are absent from the map.

`read.eventsById` uses exact immutable event identities. `read.lots(itemId, lotIds)` uses exact item-qualified master keys. An allowed lot selection on positions is also sent to the adapter as qualified lot identities. The underlying adapter must index that column. `read.scoped` can discover populated revisions and their exact holds in the same physical pass. `read.summaryAndAvailability` derives selected totals from the signed rows captured for availability. Only the explicit warehouse feasibility report needs every active claim and its stock.

## Same-time historical assertions

Historical replay gives priority to physical occurrence time, then durable repair-envelope order, then caller order inside one atomic bundle, subject to explicit anchor prerequisites. This preserves append-only evidence order and lets a same-time `markMissing` followed by `place(outputOf(...))` remain deterministic without sorting user intent by arbitrary assertion identity. Explicit `afterEventId` remains the fail-closed escape hatch when one retained event must be the exact ordering anchor. Its prerequisite walk retains same-position precedence between unanchored stock facts instead of choosing an order that hides a shortage. The existing maximum merged occurrence skips a left-prefix conflict scan only when every merged fact already occurred; mixed and backdated histories retain the full required scan.


## Scoped stock and claim evidence

An indexed stock pool carries exact positions and `InventoryScopedReservationEvidence`. Exact-hold evidence contains only allocations matched through the selected position postings. Its allocation list is not the reservation's complete binding and must not be used to compare against the requested claim total. Complete reservation lookup, feasibility, consumption, revision, and retry authority remain in the reservation book. Canonical readers may supply complete retained rows through the same narrower read contract. An empty allocation list means a genuine broad claim; an exact claim with no matching positions is omitted.

Current exact-hold reads visit selected positions and their matching, unexpired allocation postings. Historical claim reads retain their revision-local lifecycle reconstruction. Multiple selected bindings of one claim are accumulated once, and unrelated bindings are not repeatedly filtered by availability or picking.

Ordered batches index newly reported deficits by direct placement and the already captured ancestry of that placement. Subtree requests therefore inspect their own prior deficits. If final measured balances require a retry, the existing picker tries one contributing request at a time, latest first. An unusable source- or destination-balance trial advances to the next contributor without repeating the contributor scan or changing the ordinary first pass. Eligibility retains only its latest pool, reusing it while checking earlier contributors in that same pool. That snapshot passes to the retry's per-pass cache when planning needs it. Other pool snapshots are released after their final request, while the debit overlay remains for the complete pass. This does not introduce a complete multi-request assignment search; typed resource-limit errors remain failures.

## Scoped historical prerequisites

A predecessor walk remembers blocked anchor chains only within its fixed insertion boundary and eligibility map. Missing or cyclic prerequisites cannot become eligible during that walk; a later insertion starts with fresh evidence. Ordinary tie boundaries and eligible funding remain unchanged.

A subtree count retains a live carrier's stock history through the definition or topology fact that needs it. Departure from the counted component does not make every later outside movement a count dependency. Restored ancestors and descendants carry the prefix required at their return, and related serial provenance remains strict.

## Selected carrier retirement and restoration

When one event empties selected nested carriers, the planner and reducer process selected children before their selected parents. This ordering depends on the current placement edges, not the spelling of node IDs. For k selected nodes, it sorts those identities once and visits only their selected direct-parent edges; ordering uses O(k log k) time and O(k) space. It does not read unrelated placement rows or broaden the bounded allocation search. Existing contents checks still reject retirement when unselected stock or children remain. A claim-free trial refreshes direct-stock postings only for its selected depleted carriers, once after all debits. It does not repeatedly copy a shared source-placement posting for each consumed loose row. Claim-protected trials retain their existing scoped claim indexes.

An exact authorized correction can restore a retired parent and its embodied child together. The reducer first derives final stock balances and serial indexes, activates only authorized positive embodiments, then applies stock-placement admission before any new retirements. The existing exact retirement, superseding correction, and authenticated historical omission rules remain the restoration authority. A parent without a final positive embodiment stays retired and cannot receive child stock.

## Seeded FIFO evidence

The segmented position-store seed may retain positive stock with unknown age. A receipt or conserved arrival that tops up that stock cannot infer its earlier origin. Conserved sources still require known age; an empty destination receives the source age, and a destination with a known age retains the older source or destination start.


## Document reads during a command

The document adapter looks up the operation receipt after reading the published head. On a miss, planners can reuse that revision, its catalogue lookup, placement paths and selected stock rows until this attempt ends. A position returned by a page can satisfy a later exact lookup. The adapter keeps at most one page of row observations, including absent keys. It does not serve these rows to the next command.

A receipt miss is valid only for the same adapter, operation ID, revision and fence epoch. Even an abort that leaves the stock revision unchanged advances the epoch. Before writing, the adapter checks the current head. Conditional writes still check the durable claim or row revision. A lost race reloads the winner's evidence. A preview closes its read window without writing.

The journal event row holds the full copy of an accepted event. Only a raced sequence can keep more than one. An inline publication stores that body before its delta. A staged one stores it during journal repair. The world delta and the retry receipt name it by sequence and digest. Bodies beyond the published sequence are never read. A writer that stops before publishing can leave its body at the next sequence. The writer that does publish there keeps its own body under a separate identity first, and journal repair then replaces the row. That separate row stays, so each raced sequence can cost one extra body per competing writer. Ordinary reads never use it after repair. The document port must therefore allow a conditional update on `journal-event` rows. An exact retry reads its receipt and one event row. An aborted operation keeps its event in the receipt because the journal never received it.

Stock, count, reservation, lot and transformation commands publish with one head update when their changed rows fit one inline page of about 125 KiB. The delta carries those rows, and count or reservation facts are read back from them. An operation without an event writes its receipt before any current row changes. Catalogue changes, first-use definitions and larger plans use the staged publisher.

A successful atomic create establishes the bytes for a new receipt or delta. On collision the writer reads and checks the retained row. In the staged publisher the claiming writer advances the stage flags from its own immutable plan. It can apply a single bounded state page directly when the published manifest matches, including any before-images required by the host. Larger plans use ordered pages. An interrupted command can still be finished from durable records by another process.

## Indexed counts and lot receipts

Adapters may implement `InventorySegmentedCountStorageCapability` behind the existing count facade. `readSegmentedCountState` reads one retained count and lifecycle operation. `commitSegmentedCountOperation` freezes a count delta, optional discrepancy event and eventless or event-bearing receipt under the shared world-revision and event-sequence fence. The reference adapter retains `InventorySegmentedOperationPlan` through the existing stage, publication and repair protocol. Publication exposes count state and stock together; an interruption after publication preserves the same replay receipt.

A direct count needs the physical balance at observation time. The reference and document journals keep the greatest occurrence time through each sequence, including replacements and embedded assertions. A late receipt never lowers this bound. The document journal stores the number on the immutable event row and remembers one prefix for consecutive appends. A new writer or a cold reader can look it up by sequence. Missing bounds disable the shortcut.

When the bound fits the observation time, the planner reads just the selected signed positions. Absolute counts read one exact bucket. If the bound fit only when the observation was saved, the planner checks for historical edits and selects the subsequent movements of that revision. It can undo later independent movements while preserving earlier ones learned late. The reverse calculation requires whole scalar units and enough room to rule out zero crossings and loss of decimal precision in any ordering. The final revision and sequence checks still cover every read and publication.

A correction or repair publishes the replayed measurement scale alongside its signed delta only where that delta would leave different precision. This includes a zero delta with a changed scale. Both publication paths check that the resulting physical quantity is unchanged by a precision restatement. Ordinary movements keep a row's finest scale until they empty it in recorded order. After a late entry, that can differ from physical order and leave `7` where a full replay spells `7.0`. The quantity is the same, and later edits keep the published spelling or replace it with the replayed one. A current count after an edit can use the signed rows directly. Edits across an older observation still require evidence at that cut.

A subtree count whose entire journal has occurred by the observation uses current subtree rows and validates the ancestry of each observed location, including empty locations. For an uncertain cut the reader follows serial, transfer, placement and funding dependencies. A rewritten history also needs the revision's current and superseded postings. Repeated head races retry the indexed plan and eventually report contention.

An immediate `counts.replaceAbsolute` has one operation ID and one publication. It selects the exact bucket, validates the observation and computes the discrepancy at one captured revision. The optional pure `prepareSegmentedCountStart` hook may reject missing valuation or add metadata for that discrepancy. The completed count, any stock adjustment and the retry receipt all publish together. A match still advances the world revision once and leaves the journal sequence unchanged. A competing write before the claim forces a fresh plan. Repair and exact retry use the frozen result.

Ordinary receive, issue, transfer and scrap facts remain independently publishable while a count is open. Reconciliation accounts for their occurrence times. Both adapters preserve the observation while a correction is published.

`counts.planReconciliation` returns the observed sheet, publication revision and any proposed adjustment. Committing uses the same planner at a fresh publication. Both paths share immutable event and position values. In-memory writes take ownership once and replace whole rows. Document reads use their decoded event values directly.

Receipt batches carrying lot metadata also use the indexed publisher, including ordinary serialized and embodied stock. `applyInventoryLotDefinitionAssertion` is the shared semantic owner for canonical and indexed assertions: first ownership is retained, identical assertions preserve it, conflicting definitions reject, and ordinary receipts cannot restore metadata removed by an authorized correction. Adapters must retain the original root even while the current definition is absent. Validate every touched lot and stock delta before freezing, then publish the event, lot facts, positions, receipt and application-owned cost facts under one shared head. Indexed expiry reads observe the newly published lot immediately. The same scoped lifetime rules apply to the physical changes produced by historical replay.

`test/indexed-counts.test.ts` and `test/indexed-lot-receipts.test.ts` exercise exact retries, eventless completion, observation-time discrepancies, head contention, repeated lot assertions, multi-line rejection and interruption around publication with complete-world reads forbidden. Their structural assertions complement the existing canonical count, lot-correction and storage-conformance suites.

## Indexed catalogue publication and selected definitions

Normal callers create `createInventoryOnce({ storage, clock })` and declare definitions through `inventory.catalog.extend({ operationId, occurredAtEpochMs, extension })`. They do not preload a complete catalogue or construct storage records. `catalog.inspectItem({ itemId, includeCompositions })` returns the selected item's active definition, retained revisions, packages, optional compositions and output definitions. Exact `catalog.itemRevision`, `catalog.packagingRevision` and active-definition methods remain grouped facade reads. An absent first-use item has no active definition and empty related lists.

The original append/activation declaration, header and metadata define retry intent before mutable reads. Immutable revision digests, explicit activation, unique source-package composition ownership and shared graph validation retain one semantic owner. A competing publication rebases the same declaration. An unchanged extension has a durable eventless receipt, advances the shared publication revision and leaves the journal sequence and catalogue root unchanged. A changed retry rejects even when it would produce the same resulting catalogue. Retained operations are resolved before the clock or current definitions.

`InventoryCatalogKeyedReader` reads immutable family/revision keys, active pointers and source-package ownership bindings. Relationship queries page only the selected item's revisions, its packages, or the requested transformation bucket. `prepareInventoryCatalogLookup` follows these exact dependencies under one captured root and returns an explicitly scoped `InventoryCatalogLookup`; it never represents a partial set as a complete `InventoryCatalog`. Adding an inactive item revision does not activate it. Retained package and composition revisions continue to interpret old stock after later activation.

`readSegmentedStockHead` returns only `{ worldRevision, recordSequence, catalogRoot }`. `commitSegmentedCatalogOperation` accepts the admitted touched-record delta, original intent, time and predecessor fences. The incremental commitment is distinct from the digest of a complete snapshot. `InventoryWorldState.catalogCommitment` preserves that publication commitment when a world is explicitly materialized; `world.catalog.digest` describes the full materialized definitions. Compact catalogue events retain `catalogDelta` and its resulting commitment. Native publication freezes changed records and index memberships, then publishes them with journal/receipt state under the existing shared head and repair protocol. A delta applier does not duplicate admission semantics.

Routine stock, count, composition, transformation and metadata paths load selected definitions and preserve the catalogue root at publication. Commands whose postings depend on stock also fence world revision and journal sequence. Exact definition-only commands rely on the publisher's current stock validation and need only the catalogue fence before publication. An Applying peer is resumed through the existing operation owner. A genuine unsupported native shape uses canonical coordination; ordinary contention retries remain indexed.

Complete catalogue materialization belongs to explicit bootstrap, complete catalogue administration, import/export, proof and unsupported canonical operations. A configured complete catalogue can establish genesis; it is not consulted to reinterpret later published definitions. `catalog.publish` and `publishInventoryCatalogIfChanged` remain deliberate complete-catalogue declarations. `publishInventoryCatalogExtension` is the standalone counterpart of the grouped extension command. Neither extension result includes a complete world.

`test/indexed-catalog.test.ts` and `test/keyed-catalog-admission.test.ts` cover selected keys, immutable ownership, activation, original-intent replay, no-op receipts, rebasing, publication repair and canonical equivalence. Routine tests forbid `readWorld()`. Definition bytes scale with the touched closure or explicitly selected relationship bucket, not unrelated definitions. Database cold/warm query counts, returned rows, bytes and query plans remain an adapter qualification obligation; absence of `readWorld()` alone is not a catalogue-size bound.

Indexed collection membership keeps one distinct item set for the requested reachable graph and caches only the requested sorted result. Admission follows packaged-output composition paths only from proposed composition definitions. An unrelated active-pointer update loads its direct dependencies; a retained row already loaded for activation is promoted to graph traversal if a proposed edge reaches it.

## Indexed composition opening and ordinary transformations

`compositions.previewOpen` runs the existing composition builder against the published catalogue and the exact current source lot. It returns a draft event plus the accepted world revision and event sequence. Opening and closing head reads fence the metadata read; a changed head retries within the bounded planning loop. The preview is side-effect-free and does not reserve stock. An application can authorize the exact source/output identities and pass the draft to its indexed cost planner at that revision. Money remains application-owned, and final publication must validate its cost facts at the accepted commit fence.

`InventorySegmentedCompositionStorageCapability` combines the existing head/stock publisher with `readSegmentedLotDefinition`. The latter reads the current lot assertion, not the retained root of a removed assertion. Opening freezes the original declaration before derived metadata reads. Completed or interrupted retries reuse the retained operation and event without consulting current source stock, lot metadata or the clock. Unsupported event shapes retain canonical admission; contention never silently changes the route to a whole-world read.

`stock.transform` and composition opening share the native stock publisher. `assertInventoryScopedTransformationAdmission` reads consumed-node parents/children, exact changed relations and effective outgoing genealogy reachable from proposed outputs. It calls the existing traceability reducer for duplicate, invalidation, replacement and final-cycle semantics, then returns only touched relation replacements or deletions. Adapters must fence those reads with the same head used to freeze and publish stock, lot, lineage, receipt and cost rows. The reference adapter uses existing journal resource postings and effective pending relations. Historical envelopes requiring nested graph reconstruction retain the canonical owner; this is not a replacement historical graph engine.

`test/indexed-transformations.test.ts`, `test/scoped-transformation-admission.test.ts` and the composition suite cover exact vectors/expiry, retained-path cycles, detached consumed nodes, same-operation replay, interrupted publication and canonical stock/lot/genealogy equivalence. The composition suite also counts a transformed output through the indexed count path.

## Indexed ordinary serialized and embodied stock

Receipt, issue, transfer and return of an ordinary serialized device use the existing exact stock rules without a complete world. Validation includes every touched position and the current positive owner of each touched item/serial. The existing position reducer enforces exactly one active unit and one positive position. Lot-bearing receipts use the staged publisher. Ordinary embodiment, individualization, retirement and derived parent changes use exact node definitions, retained serial bindings and selected direct-content checks through the shared lifetime/topology owner. A retained retired binding still prevents identity reuse. Historical serial envelopes retain canonical lifetime reconstruction.

`placement.move`, `unplace` and `moveContents` capture the selected node, embodied stock, direct children and required ancestry. Metadata-bearing moves resolve definitions from that same accepted catalogue. The final parent forest, serial stock and metadata publish together, preserving descendant direct anchors and the existing empty-before-retirement rule. Plain node definitions also use native metadata publication. The subtree-wide `issueContents`, `scrapContents`, `changeContentsStatus` and `clearContentsStatus` commands capture only the selected descendants and their direct stock postings. The existing physical builder preserves exact stock dimensions and live claims; a changed head replans the selected contents before publication.

`test/indexed-serial.test.ts` covers the receive/transfer/issue/return sequence, duplicate ownership across lots and placements, invalid active quantities, fractional issue and repair of a lot-bearing receipt. Database implementations still need their own atomic publication and indexed uniqueness evidence.


## Indexed selected summaries and previews

`read.positions`, `read.summary`, `collections.summary` and `fungibility.summary` use selected physical rows. Collection and fungibility summaries load their exact retained member definitions, keep signed quantities and empty members, and retain the existing roll-up and common-basis rules. They do not read reservation history. Summary row acquisition fences catalogue root, position revision and publication head; repeated contention reports failure rather than materializing a complete world.

`transformations.plan` uses the same capture for its immutable input forms and caller selectors. The shared preview excludes deficit rows from available input and returns the accepted world revision. Each input line is checked independently against its full selected stock: overlapping positions may count for several lines, so `applicable` reports per-line coverage rather than a disjoint allocation for one execution. `fungibility.plan` captures member pools, relevant expiry and ancestry, destination effects and the actual competing claim component before running the existing allocator. Neither preview reserves stock.

`stock.planRevisionTransition` captures all selected signed source rows plus raw current source-revision dependencies. A reservation whose current retained status is `Active` remains a transition blocker even after expiry; open counts and unfinished transfers also block independently of a narrower stock selector. `stock.transitionRevision` rechecks the approved plan at publication and requires post-event feasibility for its complete pre-event source-and-target claim component. The shared planner retains blocker ordering and exact revision semantics; unrelated warehouse shortages do not veto a disjoint transition.

## Indexed metadata, packages and transfer stages

Standalone lot definitions, placement-node definitions, traceability association changes, `stock.pack` and `stock.unpack` use the existing indexed stock publisher. Metadata-only events can have no stock effects. The same lot, graph, package and lifetime owners validate their selected dependencies before stock, metadata, relation changes and receipts become visible under one shared head. Traceability graph admission preserves the actual event kind: a genealogy assertion does not consume its source placement, while a physical transformation retains the detached, childless-input requirement. After a correction or omission, graph traversal resolves each reached edge against its current relation row.

`transfers.prepare`, `dispatch`, `receive` and `release` read the exact lifecycle row and retained line definitions. Preparation verifies physical source capacity and full post-event feasibility for the complete pre-event claim component reached from its source stock. An unrelated shortage does not veto that preparation. Later stages retain exact line partitions and use the shared lifecycle owner. Stock and transfer state publish atomically, and retained retries or repair use the original frozen event. Native head contention retries within the bounded loop and then fails explicitly.

## Indexed whereabouts reads

Current `read.whereabouts` discovers detached and missing positions in a live index. Each unresolved row carries its item and last placement, and leaves that index on resolution. Item and last-placement discovery can reuse the same rows for the final view. Exact cohort and time filters still apply. Unfiltered current reads enumerate only unresolved positions. `read.whereaboutsHistory` uses retained item, cohort or lifecycle postings, including resolved and invalidated histories. Corrections and omissions inherit the affected memberships.

The selected positions and retained event pages must share one published head. Three failed capture attempts report contention instead of switching to a complete-world read. Unfiltered whereabouts reports remain global, and adapters without the required native capabilities retain canonical coordination.


## Scalar catalogue selection

`ensureInventoryScalarCatalogRevision` resolves one scalar declaration through the existing selected item inspection and catalogue extension owners. Its result contains a lookup for that item, its retained revisions and exact packages, together with the selected revision and publication flags. Each call selects current retained meaning; an unchanged selection is a read without a durable operation, and required publication delegates exact intent and replay checks to the shared catalogue owner.

### Regression baseline for eventless document operations

In 0.1.4, registering both a whole-world projector and an event projector
can force a full inventory load for count and reservation changes without
stock events, and for unchanged catalogue declarations. The
SQLite count-history probe read 22 historical deltas with 8 unrelated
receipts and 112 with 64. Its indexed path previously read zero.

An extension whose projection is determined solely by journal events declares
`factsChangeOnlyWithEvents`. These operations then load no world and read no
unrelated history as the journal grows, including on exact retry. An extension
that derives facts from counts or reservations themselves leaves it unset and
still updates those facts when no stock event is emitted.

Like every indexed publication, these append one world delta and write no new
checkpoint. The next whole-world read or full-world publication replays the
deltas accumulated since the last one.

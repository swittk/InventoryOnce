# Durable inventory costs

This is the checklist for a document adapter with ordered, filtered pages, aligned multi-get, unique create and conditional update. Each row groups operations with the same reason for touching storage. The tests compare the first two columns with the public surface, field declarations and physical calls. A new entry needs a cost decision. The counts of source calls below are distinct sites, never a promise that a loop runs once.

## Public operations

Each name in a row belongs to the group on the left. A read starts from the published head. A cut shared by multiple reads is accepted only after checking for concurrent publication. Immutable journal ranges end at the captured sequence. Exact keys, including misses, are shared within a cut. A page shorter than the requested limit only proves exhaustion on a port guaranteeing full pages. Otherwise the last empty page is necessary. All rows marked read have zero business writes. Any opener may finish interrupted index repair first.

A command checks retained intent before planning. A matching retry returns its evidence without publishing again. A new command compares the opening head when publishing. A failed comparison can require a fresh attempt. “Publish” in the table means retaining the changed facts, one retry identity and a revision, plus the event and its searchable postings only when there is an event. The physical table below covers the compact, staged and recovery cases. Exact results grow with the selected rows and their dependency closure, including competing reservations, signed debt, container contents and ancestors. An unrestricted request can select the entire population.

| Group | Methods | Required inputs and effects |
| --- | --- | --- |
| catalog | activeItem itemRevision packagingRevision | Read named pointer or immutable revision and referenced definitions. |
| catalog | inspectItem itemRevisionsForItem | Read item membership and corresponding versions to expose the requested history. |
| catalog | publish extend | Check retained definitions for immutability. Complete replacement needs the retained catalogue, extension needs supplied keys and dependencies. Publish changed definitions, active pointers and relationship membership. |
| collections | activeDefinition definition | Read the named collection or its active pointer. |
| collections | summary | Read member revisions and selected balances for aggregation. |
| compositions | activeDefinition definition forSourcePackagingRevision | Read the exact composition pointer, version or source package binding. |
| compositions | previewOpen | Read package, contents and rules needed to predict the opening. |
| compositions | open | Validate the opening, publish source consumption, components and lineage. |
| fungibility | activeDefinition definition | Read pool version or active pointer. |
| fungibility | plan summary | Read member pools, scope and eligibility. Planning also resolves claims, debt, carriers and destination competition. |
| fungibility | issue scrap transfer | Apply that selection, publish consumed or relocated positions and affected dependencies. |
| transformations | activeDefinition definition activePage | Read a named definition or a bounded active-key range and the pointed versions. |
| transformations | definitionsForItem fromRevision toRevision betweenRevisions | Read relationship membership for the requested endpoint and resolve matching definitions. |
| transformations | plan | Read rule inputs, physical candidates and competing claims before producing the preview. |
| lots | define correct | Read the item and lot. A correction needs the original assertion and current owner. Publish metadata and any change to its effective history. |
| placement | define correct | Check the node, item and serial binding. Corrections also resolve the source assertion. Publish definition and binding changes. |
| placement | move unplace | Check current parent, proposed ancestry for cycles, node metadata and any embodied owner. Publish changed edges and associated position changes. |
| placement | moveContents issueContents scrapContents changeContentsStatus clearContentsStatus | Select the subtree and direct balances. Validate each affected pool, publish movements or status changes. |
| counts | start observe abandon | Check session and retry identity. Publish lifecycle evidence, current count and live revision dependency changes. |
| counts | planReconciliation | Read count observations and affected balances at the observation cut, including relevant later postings. |
| counts | reconcile replaceAbsolute | Read the count and eligible positions. A changed amount needs a movement. Publish one lifecycle result even for a match so retried observations cannot overwrite later stock. |
| reservations | reserve allocate allocateByPolicy refine | Read targeted claim, lifecycle, competing intervals and eligible backing. Publish claim version, operation and changed index paths. |
| reservations | consume consumeAllocated release expire | Locate current claim and affected backing. Publish lifecycle and interval changes. Consumption also posts the stock effect. |
| transfers | find | Read the named transfer and its retained state. |
| transfers | prepare | Resolve source and destination, revisions and claims to freeze the lines and publish pending dependencies. |
| transfers | dispatch receive release | Check retained phase and affected lines. Publish lifecycle, dependency and any in-transit or destination changes. |
| traceability | associate disassociate | Check endpoints and effective relation origins. Publish the changed relation assertions and corresponding current edges. |
| stock | receive receiveMany issue issueMany scrap scrapMany transfer transferMany reclassifyMany | Validate named source and target identities, balances, definitions and affected claims. Publish changed positions and any authored metadata in the batch. |
| stock | issueByPolicy issueManyByPolicy scrapByPolicy transferByPolicy transferManyByPolicy | Resolve selector pools, signed deficits, expiry and claims. Publish only actual allocations and movements. |
| stock | changeCustodian clearCustodian changeDispositionAuthority clearDispositionAuthority changeOwner clearOwner changeQualifiedDimension clearQualifiedDimension changeStatus clearStatus | Read both position identities and constraints. Publish the debit and credit that preserve quantity while changing a dimension. |
| stock | deindividualize individualize pack unpack transform | Read package or transformation rules and affected balances, serial ownership, cargo and claims. Publish consumed and produced identities and lineage. |
| stock | detach markMissing place | Locate the current or unresolved position. Publish whereabouts and placement changes, retaining the last known location for history. |
| stock | planRevisionTransition | Read affected revision dependencies including live counts, claims and pending transfers before planning. |
| stock | transitionRevision | Apply the checked migration of affected identities and publish replacement revision effects. |
| stock | planCorrection planHistorical | Resolve effective assertions and dependent chronology to validate a repair. |
| stock | correct recordHistorical | Check the edited facts and later affected balances. Older movements can identify an open shortage, precision or carried age. Stop at a proven empty opening. Connected dependencies may need their own history. Publish the edit, changed balances and dependent indexes. |
| read | head operation | Fetch publication metadata or retained operation evidence, including a referenced event when needed. |
| read | event eventsById events effectiveStockMovements whereaboutsHistory | Read event identities or ordered postings and hydrate the requested bodies or movement evidence. Corrections can expand the candidate set. |
| read | count countState reservation | Read exact lifecycle rows and requested retry or current-operation evidence. |
| read | lot lots lotAssociations packagingRevisions | Read exact masters, item membership or the requested relation origins. |
| read | placementAncestry placementChildren placementNode placementNodes placementParent placementParents | Walk requested edges or select node masters, optionally restricted by holder, item or serial. |
| read | positions whereabouts summary availability summaryAndAvailability | Read the requested signed positions and relevant placement or last-known facts. Availability adds claims and backing dependencies. |
| read | planAllocation planAllocations reservationFeasibility | Read candidate rows, eligibility and competing claims. Global feasibility requests all active claims and their backing. A batch quote also checks each holder it would empty: one definition, its direct stock and its direct children. |
| read | stockOverview datedPositions itemWork | Select requested items, qualifying expiry data or item-specific work and count sources. Initial full overview must enumerate requested stock. |
| read | withRevision scoped | Fence the requested callback, sharing selected facts until cut validation. |
| read | snapshot world | Explicitly materialize the complete world, including retained history and lifecycle books. |
| snapshot | availability collectionSummary compositionRevisionsForItem count datedPositions event events fungibilitySummary itemWork lot lots packagingRevisions placementAncestry placementChildren placementNode placementNodes placementParent planAllocation positions reservation reservationFeasibility stockOverview summary whereabouts whereaboutsHistory | Compute from the already materialized world. No new adapter calls. |
| reports | worldRevision recordSequence stockChangesSince | Return the captured fence or changed-item coverage for incremental refresh. Missing coverage forces a new selection. |
| reports | itemDefinition positions summaryAndAvailability placementNode placementChildren placementAncestry placementParents placementNodes lots countState datedPositions stockOverview itemWork | Use the corresponding selected read or exact catalogue key on the enclosing cut. No independent publication. |
| storage-port | readWorld readInventoryCatalogSnapshot readActiveTransformationPage withInventoryReadSnapshot | Resolve full world, published catalogue, active range or callback cut respectively. |
| storage-port | readOperation readMigrationManifest listApplyingOperations listApplyingMigrationManifests | Look up a terminal identity or the one active fence for recovery. |
| storage-port | begin beginMigrationManifest | Retain the plan and acquire exclusive ownership using the base cut. |
| storage-port | writeEvent writeProjection writeReservations writeCounts writeReceipt writeMigrationWorld | Persist required stages and mark progress so recovery skips finished work. |
| storage-port | complete completeMigrationManifest abort abortMigrationManifest | Publish or abandon the owned plan, retain terminal evidence and release ownership. |
| authority-port | read | Read the namespace gate for routing and write admission. |
| authority-port | admitLegacyWriter releaseLegacyWriter | Change active writer membership under revision comparison so cutover waits for admitted writers. |
| authority-port | certifyAdapter enterShadow enterDualRun recordDualRunMismatch | Record adapter proof, source comparison cut, start time and discrepancies needed for promotion. |
| authority-port | authorizeCutover claimFence releaseFence activate activateGreenfield | Check gate, writer state and source evidence. Bind or release ownership and record the chosen authority once. |
| authority-port | markCompatibilityProjectionApplied markCompatibilityProjectionFailed | Advance or mark the mirror checkpoint so a failed copy can resume independently. |

## Physical calls

Each row names one method and lists all its direct port calls in source order. Adjacent alternatives can be mutually exclusive. A cursor compare can lose to another writer and a staged row can outlive a lost claim. Retry reads distinguish a compatible winner from unrelated evidence.

| Method | Port calls | Reason |
| --- | --- | --- |
| atomic-document-storage.initialize | ensureClass ensureClass ensureClass read create | Declare head, history and delta. Read the existing namespace once or create an empty publication. |
| atomic-document-storage.readHeadUninitialized | read | Establish an authoritative cut for reads, conflict recovery or opening after a competing initializer. |
| atomic-document-storage.worldDeltaChain | read | Follow referenced deltas back to the requested base during reconstruction or catch-up. |
| atomic-document-storage.beginSegmentedOperation | compareAndSet | Acquire the operation fence at the observed base before exposing staged work. |
| atomic-document-storage.claimCanonicalHead | compareAndSet | Claim exclusive canonical operation or migration ownership against the captured base. |
| atomic-document-storage.markOperationFlag | compareAndSet | Checkpoint the completed stage under the same owner. |
| atomic-document-storage.complete | compareAndSet compareAndSet | Protect the canonical target and publish the completed world at the owned fence. |
| atomic-document-storage.completeSegmentedOperation | compareAndSet compareAndSet | Publish the accepted segmented target under its owned fence, including the distinct eventless path. |
| atomic-document-storage.abort | compareAndSet | Exclude a concurrent completion before committing abort evidence. |
| atomic-document-storage.writeMigrationWorld | compareAndSet | Attach the staged migration target to the owning manifest. |
| atomic-document-storage.completeMigrationManifest | compareAndSet | Publish the verified migration target exactly once. |
| atomic-document-storage.abortMigrationManifest | compareAndSet | Block publication by a competing migration completer. |
| atomic-document-storage.advanceCursor | compareAndSet | Confirm journal and state repair against both cursors and cut. An uncontested idle success supplies the next head. |
| immutable-blob-store.ensureSchema | ensureClass ensureClass | Declare manifest and bounded chunk storage. |
| immutable-blob-store.put | create | Create the content-addressed manifest after writing chunks. |
| immutable-blob-store.putChunk | create | Store a bounded payload part under its deterministic identity. |
| immutable-blob-store.requireDocument | read | Load a referenced manifest or verify an existing immutable part after collision. |
| immutable-blob-store.get | readMany | Hydrate the referenced chunks in order for large values. Stages share a verified operation or migration plan only under its immutable blob id. |
| indexed-journal.ensureSchema | ensureClass ensureClass | Declare journal bodies and ordered reverse lookups. |
| indexed-journal.timesThrough | read | Load a missing sequence prefix bound without scanning its events. |
| indexed-journal.prepare | create read | Stage the body once. Inspect the incumbent only on an occupied identity. |
| indexed-journal.readBodies | readMany read | Retrieve missing sequence bodies as a batch or singleton, preserving caller order. |
| indexed-journal.storePublished | create read compareAndSet read | Ensure the winning body, compare any incumbent, repair a losing preparation and verify a lost repair race. |
| indexed-journal.createRow | create read | Insert one posting per distinct key and sequence. Check a duplicate only on collision. |
| indexed-journal.readEvent | read | Fetch an uncached committed body at the named sequence. |
| indexed-journal.findEventById | readJournalPostings | Resolve an event id to its sequence. |
| indexed-journal.findEventByOperationId | readJournalPostings | Resolve the original operation through the committed prefix. |
| indexed-journal.readOmittedAssertionKeys | readJournalPostings | Reconstruct supersession dependencies even when a correction omits the original assertion. |
| indexed-journal.postingSequences | readJournalPostings | Resolve each ordered resource union before hydrating bodies. Keep up to 16 small sequence pages at exact immutable bounds for repeated probes. |
| indexed-journal.readEvents | readMany | Retrieve only selected, uncached events in bounded batches. |
| indexed-journal.queryPositionHistory | readJournalPostings | Use covering position movements and resolve edited entries from bodies. The canonical pass can reuse one small page at exactly the same bounds. |
| indexed-state.ensureSchema | ensureClass | Declare current, sparse searchable facts. |
| indexed-state.batch | read readMany read readMany | Direct singleton or multi-get outside a capture. Inside a capture, coalesce only missing ids and choose singleton or multi-get. |
| indexed-state.fact | read | Direct exact read without an attempt cache. |
| indexed-state.page | readStateRecords | Filter and order in the adapter before applying the page limit. |
| indexed-state.write | create compareAndSet read | Insert an absent fact or conditionally patch changed fields. Resolve a lost race before retrying. |
| publication-documents.readTerminalReceiptEvidence | read | Retrieve final evidence for a retained identity. |
| publication-documents.findRetainedIdentity | readMany | Probe competing retained identity kinds in one round trip. |
| publication-documents.writeTerminalReceipt | create read | Insert terminal proof and verify only a pre-existing winner. |
| publication-documents.releaseTerminalFence | compareAndSet | Release only the owner whose receipt is durable. |
| world-delta-documents.readPublished | read | Load a head-referenced replay or repair delta. |
| world-delta-documents.stage | create | Persist an immutable append for staged publication. |
| world-delta-documents.matchesStageRow | read | Verify the incumbent after a conflicting insert. |
| world-delta-documents.publishAppend | create compareAndSet | Prepare the compact delta then atomically switch the matching head. |

## Retained fields

Keys correspond to current schema declarations. A column can be required for one variant and absent for all others. A changed optional index must be cleared when its meaning ceases. The namespace on every family supports scoped queries and prevents consuming a different namespace's evidence. Physical ids provide uniqueness and keyed access. The names below describe logical storage before engine overhead, compression or replication.

| Declaration | Fields | Reason |
| --- | --- | --- |
| InventoryOnceDurableHeadFields | namespaceId revision recordSequence | Locate the one current publication, distinguish eventless revisions from the event prefix. |
| InventoryOnceDurableHeadFields | journalIndexedThrough stateIndexedRevision stateRootsJson targetStateBlobId | Resume incomplete indexing and verify current or staged fact roots. |
| InventoryOnceDurableHeadFields | catalogBlobId catalogRoot worldBlobId worldRoot worldDeltaHeadId worldDeltaCount | Locate base snapshots, bind their identity, and bound the append chain to replay. |
| InventoryOnceDurableHeadFields | fenceKind fenceEpoch fenceId fenceIntent fencePlanBlobId fenceBaseRevision fenceBaseWorldRoot fenceRecordedAt | Distinguish ownership, even after an aborted claim at the same revision. Resume the same intent, plan, base and time. |
| InventoryOnceDurableHeadFields | eventWritten projectionWritten reservationsWritten countsWritten receiptWritten worldWritten worldPublished abortClaimed | Independent durable recovery milestones. A completed write, a visible publication and an abort claim admit different next actions. |
| InventoryOnceDurableHeadFields | targetWorldBlobId targetWorldRoot | Locate and verify the candidate before moving the published root. |
| InventoryOnceDurableHistoryFields | namespaceId kind entityId intent state payload payloadDigest | Differentiate operation and manifest retries, bind non-derived intent, retain terminal outcome and verify compact receipt or reference. |
| InventoryOnceStateRecordFields | namespaceId recordKind recordKey revision present payloadJson | Identify and decode a current fact, compare repair order and prevent older repair from reviving a tombstone. A cleared fact needs no prior payload. |
| InventoryOnceStateRecordFields | itemId itemRevisionId serialId lotIdentity | Restrict selection by product, frozen version, serial or item-qualified lot. |
| InventoryOnceStateRecordFields | placementNodeId parentNodeId activeHolder hasUseBy | Select direct stock, immediate children, available physical holders or dated definitions. |
| InventoryOnceStateRecordFields | positionId genealogyFromNodeIdentity countSourceKey | Locate cost windows, relation origins and counts from one source without decoding unrelated payloads. |
| InventoryOnceStateRecordFields | activeFrom activeThrough | Select lifecycle rows spanning a requested instant. |
| InventoryOnceWorldDeltaFields | namespaceId operationId intentFingerprint previousDeltaId baseRevision nextRevision | Prove append identity and continuity from the prior accepted state. |
| InventoryOnceWorldDeltaFields | recordedAtEpochMs recordSequence eventSha256 | Reproduce the receipt time and bind any journal event by sequence and digest. |
| InventoryOnceWorldDeltaFields | stateChangesJson stateChangesSha256 | Recreate changed facts after interruption and verify the replay input independently of mutable indexes. |
| eventFields | namespaceId recordSequence eventJson eventDigest | Retain the authoritative occurrence, actor, source, business effects, metadata, correction references and retry evidence once per event. Verify the winning body. |
| eventFields | occurrenceBound occurrenceStart recordedStart recordedEnd | Bound effective and recorded time for a sequence prefix without loading earlier bodies. |
| postingFields | namespaceId resourceKey recordSequence movementJson | Locate each event from its distinct resources. Selected position postings cover ordinary movement history without fetching the complete batch. |
| blobFields | namespaceId kind digest byteLength chunkCount encoding | Locate, assemble, decode and verify a large catalogue, world or recovery plan. |
| chunkFields | namespaceId blobId chunkIndex data digest byteLength | Retain ordered bytes, detect missing or mismatched parts and verify duplicate creates. |
| InventoryAuthorityState | namespaceId revision mode activationKind cutoverAuthorizationId greenfieldAuthorizationId activeLegacyWriters | Route by current authority, compare transitions and exclude activation while legacy writers remain. |
| InventoryAuthorityState | adapterCertificationDigest adapterCertifiedAtEpochMs sourceRoot sourceRevision dualRunStartedAtEpochMs dualRunMismatchEvidence | Bind certification and discrepancies to the compared source and interval. |
| InventoryAuthorityState | fenceToken fenceStartedAtEpochMs sourcePlanDigest sourceCatalogDigest targetWorldRoot targetWorldRevision activatedAtEpochMs | Establish cutover ownership, identify approved inputs and verify the exact activated target and time. |
| InventoryAuthorityState | compatibilityProjectionWorldRevision compatibilityProjectionStatus compatibilityProjectionError | Resume a failed mirror without advancing beyond the last acknowledged world. |
| StateKind | Position WhereaboutsPosition | Signed stock and its selected physical history. Detached or missing stock is searchable by its last known location. |
| StateKind | Placement PlacementDefinition PlacementDefinitionRoot PlacementEmbodimentBinding | Direct edge, node attributes, original assertion and lifetime serial ownership including retirement. |
| StateKind | TraceabilityRelation Lot LotRoot | Effective genealogy, current lot metadata and the original correctable lot assertion. |
| StateKind | CatalogRecord CatalogIndex | Addressable definition or pointer and one membership per declared relationship. The key encodes its range. |
| StateKind | Reservation ReservationOperation ReservationCurrentOperation ReservationRevisionDependency | Read current state, replay lifecycle operations, locate terminal evidence and block transitions of claimed versions. |
| StateKind | ReservationIndexVersion ReservationIndexRoot ReservationIndexNode ReservationIndexInterval | Prove historical interval coverage, locate each posting tree, prune non-overlap and select exact lifecycle evidence. |
| StateKind | Transfer TransferRevisionDependency Count CountRevisionDependency CountOperation | Retain work state and count retries. Pending transfer lines and live counts block incompatible revision transitions. |

An event is not a balance cache. Deleting its evidence breaks historical correction or replay. Conversely, rebuilding live positions, claims or reverse lookups from the entire journal on every request would defeat selected reads. Growth includes unique historical operations, distinct resources, retained identities, tombstones and interrupted preparations. No age-based deletion is assumed. Caller-authored metadata, free text, indexes and database allocation can dominate byte totals. Bounded growth tests therefore fix the workload and measure actual storage as well as request counts.

import { InventoryOnceStateRecordKind as Kind } from './record-contract.js';
import type {
  InventoryReservationOperation,
  InventoryStockPositionKey,
} from '../kernel.js';
import {
  inventoryReservationIndexClauses,
  inventoryReservationMatchesQuery,
  InventoryReservationQuerySelection,
  inventoryReservationExactEvidencePostings,
  inventoryReservationExactEvidenceForPool,
  type InventorySegmentedReservationQueryResult,
  type QueryInventorySegmentedReservationsInput,
  type InventoryReservationIndexClause,
  type InventoryReservationExactAllocationEvidence,
  type InventoryScopedReservationEvidence,
  type InventoryReservationQualifiedDimensionsForRevision,
} from '../storage-api.js';
import {
  InventoryOnceIndexedState,
  inventoryOnceReservationFacts,
  inventoryOnceReservationIndexVersionFact,
  inventoryOnceReservationOperationFact,
  inventoryOnceStateFact,
  type InventoryOnceStateFact,
} from './indexed-state.js';
import {
  compareInventoryOnceReservationIntervals,
  inventoryOnceReservationInterval,
  inventoryOnceReservationLeaf,
  inventoryOnceReservationNodeKey,
  inventoryOnceReservationTreeRoot,
  refreshInventoryOnceReservationNode,
  type InventoryOnceReservationInterval,
  type InventoryOnceReservationTreeNode,
  type InventoryOnceReservationTreeRoot,
} from './indexed-reservation-tree.js';

/** One accepted core lifecycle change, frozen before the shared durable head is published. */
export interface PrepareInventoryOnceReservationInput {
  /** Exact currently published lifecycle evidence, absent only when creating the claim. */
  readonly previousOperation?: InventoryReservationOperation;
  /** New immutable operation supplied by core admission. */
  readonly operation: InventoryReservationOperation;
  /** Resolve declared dimensions from the exact immutable revision captured for this publication. */
  readonly qualifiedDimensionIdsForRevision: InventoryReservationQualifiedDimensionsForRevision;
}

/** Current claim rows and physical tree paths merged into the caller's existing immutable state plan. */
export interface InventoryOnceReservationChanges {
  /** Exact old touched facts, including temporal nodes closed by the accepted lifecycle change. */
  readonly before: readonly InventoryOnceStateFact[];
  /** Replacement touched facts; omitted old facts become ordinary revision-fenced tombstones. */
  readonly after: readonly InventoryOnceStateFact[];
}

/** Exact physical positions whose selected hold evidence is needed by one captured stock pool. */
export interface QueryInventoryOnceExactReservationEvidenceInput {
  /** Frozen item revision selected by the core pool planner. */
  readonly itemRevisionId: string;
  /** Authority time used against the same closed lifecycle intervals as ordinary reservation queries. */
  readonly atEpochMs: number;
  /** Only these position identities may contribute exact allocations to the result. */
  readonly positions: readonly InventoryStockPositionKey[];
}

/** Time-selected nodes and the query branches that chose each physical posting. */
interface ReservationQueryCandidateNodes {
  /** Each eligible node is read once even when several selected positions share its posting. */
  readonly nodes: ReadonlyMap<string, InventoryOnceReservationTreeNode>;
  /** Only these shared core clauses may test a node reached through the keyed posting. */
  readonly clausesByPostingKey: ReadonlyMap<string, ReadonlySet<InventoryReservationIndexClause>>;
}

/** One latest lifecycle and its reached branches that passed all required posting groups. */
interface ReservationQueryEligibleInterval {
  /** Latest eligible version of this reservation, chosen before checking any query branch. */
  readonly interval: InventoryOnceReservationInterval;
  /** Reached core clauses whose own position and ancestry still need the core matcher. */
  readonly clauses: ReservationQueryClauseMatches;
}

/** One immutable lifecycle reached through one or more selected keyed trees. */
interface ReservationQueryCandidate {
  /** The existing interval/node identity verifier uses the most recently visited physical node. */
  node: InventoryOnceReservationTreeNode;
  /** Shared posting origins, not a per-operation copy of each origin's selected positions. */
  readonly postings: string[];
}

/** One in-order step for a bounded broad query; decoded nodes wait until their left subtree is visited. */
interface ReservationBroadQueryStep {
  /** Core-owned posting for this physical tree. */
  readonly indexKey: string;
  /** Exact operation identity of the node to load or inspect. */
  readonly operationId: string;
  /** Already checked node, present only after its left subtree has been scheduled. */
  readonly node?: InventoryOnceReservationTreeNode;
}

/** Decode compact interval membership after a node read; missing or mismatched rows are corruption. */
function reservationIntervalFromFact(
  fact: InventoryOnceStateFact | undefined,
  node: InventoryOnceReservationTreeNode
): InventoryOnceReservationInterval {
  if (!fact)
    throw new Error('InventoryOnce reservation interval has no posting membership metadata.');
  const interval = JSON.parse(fact.payloadJson) as InventoryOnceReservationInterval;
  if (
    interval.operationId !== node.operationId ||
    interval.reservationId !== node.reservationId ||
    interval.lifecycleSequence !== node.lifecycleSequence ||
    interval.from !== node.from ||
    interval.until !== node.until
  ) {
    throw new Error(
      'InventoryOnce reservation interval metadata disagrees with its physical node.'
    );
  }
  return interval;
}

/** Decode one exact immutable operation only after its selected interval and key membership are accepted. */
function reservationOperationFromFact(
  fact: InventoryOnceStateFact | undefined,
  interval: InventoryOnceReservationInterval
): InventoryReservationOperation {
  if (!fact)
    throw new Error('InventoryOnce reservation interval has no retained lifecycle operation.');
  const operation = JSON.parse(fact.payloadJson) as InventoryReservationOperation;
  if (
    operation.operationId !== interval.operationId ||
    operation.reservationId !== interval.reservationId ||
    operation.lifecycleSequence !== interval.lifecycleSequence ||
    operation.reservationAfter.lastChangedAtEpochMs !== interval.from
  ) {
    throw new Error(
      'InventoryOnce reservation interval disagrees with its retained lifecycle operation.'
    );
  }
  return operation;
}

/** Collect the physical key universe once for root reads and structural membership matching. */
function reservationQueryPostingKeys(clauses: readonly InventoryReservationIndexClause[]): ReadonlySet<string> {
  const keys = new Set<string>();
  // The planner reuses each ancestor-key array across lots under the same placement.
  const seen = new Set<readonly string[]>();
  for (const { groups } of clauses) {
    for (const { keys: alternatives } of groups) {
      if (seen.has(alternatives)) continue;
      seen.add(alternatives);
      for (const key of alternatives) keys.add(key);
    }
  }
  return keys;
}

/** Check one reached core branch against the keys stored on the selected lifecycle interval. */
function reservationClauseMatchesKeys(
  clause: InventoryReservationIndexClause,
  membership: ReadonlySet<string>
): boolean {
  return clause.groups.every(/** Check that every group for this bounded operation. */ (group) => group.keys.some(/** Check whether any key for this bounded operation. */ (key) => membership.has(key)));
}

/** Each branch is posted under every alternative of one necessary key group. */
interface ReservationClauseRoute {
  /** Branches for which all groups are shared within this physical posting. */
  readonly common: InventoryReservationIndexClause[];
  /** Branches indexed by each alternative in their selected necessary group. */
  readonly keyed: Map<string, InventoryReservationIndexClause[]>;
}

/** Build a query-local second key only when the physical posting is shared. */
function reservationClauseRoute(
  posting: string,
  clauses: ReadonlySet<InventoryReservationIndexClause>
): ReservationClauseRoute {
  const common: InventoryReservationIndexClause[] = [];
  const keyed = new Map<string, InventoryReservationIndexClause[]>();
  // Many distinct clause branches can share one immutable ancestor key array.
  const clausesByGroup = new Map<readonly string[], Set<InventoryReservationIndexClause>>();
  // Preserve the authored group order for tie-breaking without reading the clause again.
  const prepared = new Map<InventoryReservationIndexClause, readonly (readonly string[])[]>();
  for (const clause of clauses) {
    const groups: (readonly string[])[] = [];
    for (const { keys } of clause.groups) {
      groups.push(keys);
      let groupClauses = clausesByGroup.get(keys);
      if (!groupClauses) clausesByGroup.set(keys, groupClauses = new Set());
      groupClauses.add(clause);
    }
    prepared.set(clause, groups);
  }
  // Count each clause once per key, including a key repeated in different groups.
  const groupsByKey = new Map<string, Set<InventoryReservationIndexClause>[]>();
  for (const [keys, groupClauses] of clausesByGroup) {
    for (const key of keys) {
      let contributors = groupsByKey.get(key);
      if (!contributors) groupsByKey.set(key, contributors = []);
      if (contributors[contributors.length - 1] !== groupClauses) contributors.push(groupClauses);
    }
  }
  const frequency = new Map<string, number>();
  const additional = new Set<InventoryReservationIndexClause>();
  for (const [key, contributors] of groupsByKey) {
    // Count the largest shared contribution directly and visit only the other branches.
    let broadest = contributors[0]!;
    for (const contributor of contributors) if (contributor.size > broadest.size) broadest = contributor;
    if (contributors.length === 1 || broadest.size === clauses.size) {
      frequency.set(key, broadest.size);
      continue;
    }
    additional.clear();
    for (const contributor of contributors) {
      if (contributor === broadest) continue;
      for (const clause of contributor) if (!broadest.has(clause)) additional.add(clause);
    }
    frequency.set(key, broadest.size + additional.size);
  }
  // Eligibility and selection cost depend on the posting and this clause population,
  // not on which clause uses the group. Infinity marks an already-proved or shared group.
  const costs = new Map<readonly string[], number>();
  for (const keys of clausesByGroup.keys()) {
    let cost = 0;
    let selective = false;
    for (const key of keys) {
      if (key === posting) {
        selective = false;
        break; // Already proved by the physical posting.
      }
      const count = frequency.get(key)!;
      cost += count;
      if (count < clauses.size) selective = true;
    }
    costs.set(keys, selective ? cost : Infinity);
  }
  for (const [clause, groups] of prepared) {
    let chosen: readonly string[] | undefined;
    let best = Infinity;
    for (const keys of groups) {
      const cost = costs.get(keys)!;
      if (cost < best) { best = cost; chosen = keys; }
    }
    if (!chosen) { common.push(clause); continue; }
    for (const key of chosen) {
      const reached = keyed.get(key);
      if (reached) reached.push(clause);
      else keyed.set(key, [clause]);
    }
  }
  return { common, keyed };
}

/** Match only branches reached through the actual posting and a necessary selected key. */
function* reservationMatchingQueryClauses(
  byPosting: ReservationQueryCandidateNodes['clausesByPostingKey'],
  routes: Map<string, ReservationClauseRoute | null>,
  postings: readonly string[],
  membership: ReadonlySet<string>
): Generator<InventoryReservationIndexClause> {
  const visited = new Set<InventoryReservationIndexClause>();
  /** Verify each reached branch at most once while preserving its residual predicate. */
  function* admit(clauses: Iterable<InventoryReservationIndexClause>) {
    for (const clause of clauses) {
      if (visited.has(clause)) continue;
      visited.add(clause);
      if (reservationClauseMatchesKeys(clause, membership)) yield clause;
    }
  }
  for (const key of postings) {
    const clauses = byPosting.get(key)!;
    if (clauses.size === 1) { yield* admit(clauses); continue; }
    let route = routes.get(key);
    if (route === undefined) {
      // The existing cursor already shares identical selected memberships.
      // Build a second key only when another distinct membership needs it.
      routes.set(key, null);
      yield* admit(clauses);
      continue;
    }
    if (route === null) {
      route = reservationClauseRoute(key, clauses);
      routes.set(key, route);
    }
    yield* admit(route.common);
    for (const member of membership) {
      const reached = route.keyed.get(member);
      if (reached) yield* admit(reached);
    }
  }
}

/** Share structural matches for equal physical criteria; exact matching still belongs to core. */
class ReservationQueryClauseMatches {
  /** Remember only witnesses that callers actually needed. */
  private readonly admitted: InventoryReservationIndexClause[] = [];

  /** Bind one structural cursor to this membership and its reached origins. */
  constructor(private readonly remaining: Generator<InventoryReservationIndexClause>) {}

  /** Each operation may stop at its first exact match without consuming another operation's alternatives. */
  *entries(): Generator<InventoryReservationIndexClause> {
    for (let index = 0; ; index++) {
      const cached = this.admitted[index];
      if (cached !== undefined) {
        yield cached;
        continue;
      }
      const next = this.remaining.next();
      if (next.done) return;
      this.admitted.push(next.value);
      yield next.value;
    }
  }
}

/** One preparation-local mutation buffer; no row is written before publication. */
class ReservationTreeChanges {
  /** Exact original facts read during this preparation, including known absent rows. */
  private readonly originals = new Map<string, InventoryOnceStateFact | undefined>();
  /** Old touched rows, excluding unrelated nodes merely read to calculate heights. */
  private readonly before = new Map<string, InventoryOnceStateFact>();
  /** Final replacement rows, including nodes changed more than once by a rotation. */
  private readonly after = new Map<string, InventoryOnceStateFact>();
  /** Changed or read node payloads so rotations reuse the same preparation-local view. */
  private readonly nodes = new Map<string, InventoryOnceReservationTreeNode>();

  /** Bind the captured reservation facts to their indexed read and change plan. */
  constructor(private readonly state: InventoryOnceIndexedState) {}

  /** Keep table families separate even when their exact core identities coincide. */
  private identity(kind: string, key: string): string {
    return JSON.stringify([kind, key]);
  }

  /** Read only exact facts; the publisher's captured head fences this preparation. */
  async fact(kind: Kind, key: string): Promise<InventoryOnceStateFact | undefined> {
    const identity = this.identity(kind, key);
    if (!this.originals.has(identity))
      this.originals.set(identity, await this.state.fact(kind, key));
    return this.originals.get(identity);
  }

  /** Fetch independent exact roots in one bounded native batch before following changed tree paths. */
  async roots(keys: readonly string[]): Promise<readonly (InventoryOnceStateFact | undefined)[]> {
    const rows = await this.state.factsByKeys(Kind.ReservationIndexRoot, keys);
    rows.forEach(/** Visit the selected row for this bounded operation. */ (row, index) =>
      this.originals.set(this.identity(Kind.ReservationIndexRoot, keys[index]!), row)
    );
    return rows;
  }

  /** Retain an existing current posting even when the replacement no longer has that position. */
  remove(fact: InventoryOnceStateFact): void {
    const identity = this.identity(fact.recordKind, fact.recordKey);
    this.before.set(identity, fact);
    this.after.delete(identity);
  }

  /** Keep one final replacement while preserving the captured original for the shared state differ. */
  put(fact: InventoryOnceStateFact): void {
    const identity = this.identity(fact.recordKind, fact.recordKey);
    const original = this.originals.get(identity);
    if (original) this.before.set(identity, original);
    this.after.set(identity, fact);
  }

  /** Read one native node; a missing child is corruption, never an empty claim set. */
  private async node(
    indexKey: string,
    operationId: string | null
  ): Promise<InventoryOnceReservationTreeNode | undefined> {
    if (operationId === null) return undefined;
    const key = inventoryOnceReservationNodeKey(indexKey, operationId);
    const cached = this.nodes.get(key);
    if (cached) return cached;
    const fact = await this.fact(Kind.ReservationIndexNode, key);
    if (!fact)
      throw new Error('InventoryOnce reservation interval tree is missing a referenced node.');
    const node = JSON.parse(fact.payloadJson) as InventoryOnceReservationTreeNode;
    if (node.indexKey !== indexKey || node.operationId !== operationId) {
      throw new Error('InventoryOnce reservation interval node identity mismatch.');
    }
    this.nodes.set(key, node);
    return node;
  }

  /** Stage an augmented node, leaving durable writes to the existing state-plan repair owner. */
  private save(node: InventoryOnceReservationTreeNode): InventoryOnceReservationTreeNode {
    const key = inventoryOnceReservationNodeKey(node.indexKey, node.operationId);
    this.nodes.set(key, node);
    this.put(inventoryOnceStateFact(Kind.ReservationIndexNode, key, node));
    return node;
  }

  /** Refresh physical size, height and interval-end summaries from exact child rows. */
  private async refresh(
    node: InventoryOnceReservationTreeNode
  ): Promise<InventoryOnceReservationTreeNode> {
    const [left, right] = await Promise.all([
      this.node(node.indexKey, node.leftOperationId),
      this.node(node.indexKey, node.rightOperationId),
    ]);
    return this.save(refreshInventoryOnceReservationNode(node, left, right));
  }

  /** Rotate a right-heavy subtree without changing any lifecycle interval membership. */
  private async rotateLeft(
    node: InventoryOnceReservationTreeNode
  ): Promise<InventoryOnceReservationTreeNode> {
    const root = await this.node(node.indexKey, node.rightOperationId);
    if (!root) throw new Error('InventoryOnce reservation interval rotation has no right child.');
    const child = await this.refresh({ ...node, rightOperationId: root.leftOperationId });
    return this.refresh({ ...root, leftOperationId: child.operationId });
  }

  /** Rotate a left-heavy subtree without changing any lifecycle interval membership. */
  private async rotateRight(
    node: InventoryOnceReservationTreeNode
  ): Promise<InventoryOnceReservationTreeNode> {
    const root = await this.node(node.indexKey, node.leftOperationId);
    if (!root) throw new Error('InventoryOnce reservation interval rotation has no left child.');
    const child = await this.refresh({ ...node, leftOperationId: root.rightOperationId });
    return this.refresh({ ...root, rightOperationId: child.operationId });
  }

  /** Close or insert one interval in logarithmic native reads, including equal-time lifecycle versions. */
  async setInterval(
    indexKey: string,
    rootOperationId: string | null,
    interval: InventoryOnceReservationInterval,
    mustExist: boolean,
    exactEvidence?: InventoryReservationExactAllocationEvidence
  ): Promise<InventoryOnceReservationTreeNode> {
    const current = await this.node(indexKey, rootOperationId);
    if (!current) {
      if (mustExist)
        throw new Error(
          'InventoryOnce reservation interval is missing its previous lifecycle posting.'
        );
      return this.save(inventoryOnceReservationLeaf(indexKey, interval, exactEvidence));
    }
    const order = compareInventoryOnceReservationIntervals(interval, current);
    let changed = current;
    if (order < 0) {
      const left = await this.setInterval(
        indexKey,
        current.leftOperationId,
        interval,
        mustExist,
        exactEvidence
      );
      changed = { ...current, leftOperationId: left.operationId };
    } else if (order > 0) {
      const right = await this.setInterval(
        indexKey,
        current.rightOperationId,
        interval,
        mustExist,
        exactEvidence
      );
      changed = { ...current, rightOperationId: right.operationId };
    } else {
      if (
        current.reservationId !== interval.reservationId ||
        current.lifecycleSequence !== interval.lifecycleSequence
      ) {
        throw new Error('InventoryOnce reservation interval identity changed.');
      }
      changed = { ...current, until: interval.until };
    }
    const node = await this.refresh(changed);
    const [left, right] = await Promise.all([
      this.node(indexKey, node.leftOperationId),
      this.node(indexKey, node.rightOperationId),
    ]);
    const balance = (left?.height ?? 0) - (right?.height ?? 0);
    if (balance > 1 && left) {
      const [leftLeft, leftRight] = await Promise.all([
        this.node(indexKey, left.leftOperationId),
        this.node(indexKey, left.rightOperationId),
      ]);
      if ((leftRight?.height ?? 0) > (leftLeft?.height ?? 0)) {
        const rotated = await this.rotateLeft(left);
        return this.rotateRight({ ...node, leftOperationId: rotated.operationId });
      }
      return this.rotateRight(node);
    }
    if (balance < -1 && right) {
      const [rightLeft, rightRight] = await Promise.all([
        this.node(indexKey, right.leftOperationId),
        this.node(indexKey, right.rightOperationId),
      ]);
      if ((rightLeft?.height ?? 0) > (rightRight?.height ?? 0)) {
        const rotated = await this.rotateRight(right);
        return this.rotateLeft({ ...node, rightOperationId: rotated.operationId });
      }
      return this.rotateLeft(node);
    }
    return node;
  }

  /** Return frozen facts only; replay uses the existing revision-fenced state apply method. */
  result(): InventoryOnceReservationChanges {
    return { before: [...this.before.values()], after: [...this.after.values()] };
  }
}

/** Native physical reservation history with core-owned posting selection and final matching. */
export class InventoryOnceIndexedReservations {
  /** Bind the captured reservation facts to their indexed read and change plan. */
  constructor(private readonly state: InventoryOnceIndexedState) {}

  /** Refuse an uninitialized namespace instead of reporting a falsely empty claim book. */
  private async requireVersion(): Promise<InventoryOnceStateFact> {
    const version = await this.state.fact(Kind.ReservationIndexVersion, 'current');
    if (!version || version.payloadJson !== '1') {
      throw new Error(
        'InventoryOnce reservation interval index needs explicit initialization for this namespace.'
      );
    }
    return version;
  }

  /** Freeze exact current-claim rows and only changed interval-tree paths before publication. */
  async prepare(
    input: PrepareInventoryOnceReservationInput
  ): Promise<InventoryOnceReservationChanges> {
    const { previousOperation, operation, qualifiedDimensionIdsForRevision } = input;
    const version = await this.requireVersion();
    const changes = new ReservationTreeChanges(this.state);
    const [currentFact, retainedOperation] = await Promise.all([
      changes.fact(Kind.ReservationCurrentOperation, operation.reservationId),
      changes.fact(Kind.ReservationOperation, operation.operationId),
    ]);
    const current = currentFact
      ? (JSON.parse(currentFact.payloadJson) as InventoryReservationOperation)
      : undefined;
    if (current?.operationId === operation.operationId) {
      if (JSON.stringify(current) !== JSON.stringify(operation))
        throw new Error('InventoryOnce reservation operation identity collision.');
      return { before: [], after: [] };
    }
    if (JSON.stringify(current) !== JSON.stringify(previousOperation)) {
      throw new Error(
        'InventoryOnce reservation preparation no longer has its captured current operation.'
      );
    }
    if (retainedOperation)
      throw new Error('InventoryOnce reservation operation identity was already retained.');
    if (operation.reservationId !== operation.reservationAfter.reservationId) {
      throw new Error('InventoryOnce reservation operation and current row identities disagree.');
    }
    if (
      previousOperation &&
      (operation.lifecycleSequence <= previousOperation.lifecycleSequence ||
        operation.reservationAfter.lastChangedAtEpochMs <
          previousOperation.reservationAfter.lastChangedAtEpochMs)
    ) {
      throw new Error('InventoryOnce reservation lifecycle order moved backwards.');
    }
    changes.remove(version);
    changes.put(inventoryOnceReservationIndexVersionFact());
    if (previousOperation) {
      for (const fact of inventoryOnceReservationFacts(previousOperation.reservationAfter))
        changes.remove(fact);
    }
    for (const fact of inventoryOnceReservationFacts(operation.reservationAfter)) changes.put(fact);
    changes.put(inventoryOnceReservationOperationFact(operation));
    changes.put(
      inventoryOnceStateFact(Kind.ReservationCurrentOperation, operation.reservationId, operation)
    );
    const previousInterval = previousOperation
      ? inventoryOnceReservationInterval(
          previousOperation,
          qualifiedDimensionIdsForRevision,
          operation.reservationAfter.lastChangedAtEpochMs
        )
      : undefined;
    const nextInterval = inventoryOnceReservationInterval(
      operation,
      qualifiedDimensionIdsForRevision
    );
    /** The core visits each affected allocation once; physical insertion only looks up its exact posting payload. */
    const nextExactEvidence = new Map(
      inventoryReservationExactEvidencePostings(operation).map(/** Map each selected posting to its exact retained identity. */ (posting) => [
        posting.key,
        posting.evidence,
      ])
    );
    if (previousInterval) {
      const previousFact = await changes.fact(
        Kind.ReservationIndexInterval,
        previousInterval.operationId
      );
      if (!previousFact)
        throw new Error(
          'InventoryOnce reservation interval is missing its previous posting metadata.'
        );
      changes.put(
        inventoryOnceStateFact(
          Kind.ReservationIndexInterval,
          previousInterval.operationId,
          previousInterval
        )
      );
    }
    if (nextInterval)
      changes.put(
        inventoryOnceStateFact(
          Kind.ReservationIndexInterval,
          nextInterval.operationId,
          nextInterval
        )
      );
    /** Key membership stays constant-time even when one affected claim has many exact allocations. */
    const previousKeys = new Set(previousInterval?.indexKeys ?? []);
    const nextKeys = new Set(nextInterval?.indexKeys ?? []);
    /** Only physical postings owned by the old or new core selector can change. */
    const keys = [...new Set([...previousKeys, ...nextKeys])];
    const roots = await changes.roots(keys);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index]!;
      const fact = roots[index];
      const root = fact
        ? (JSON.parse(fact.payloadJson) as InventoryOnceReservationTreeRoot)
        : undefined;
      if (root && root.indexKey !== key)
        throw new Error('InventoryOnce reservation interval root identity mismatch.');
      let node: InventoryOnceReservationTreeNode | undefined;
      let operationId = root?.operationId ?? null;
      if (previousInterval && previousKeys.has(key)) {
        node = await changes.setInterval(key, operationId, previousInterval, true);
        operationId = node.operationId;
      }
      if (nextInterval && nextKeys.has(key)) {
        node = await changes.setInterval(
          key,
          operationId,
          nextInterval,
          false,
          nextExactEvidence.get(key)
        );
      }
      if (!node) throw new Error('InventoryOnce reservation interval change has no touched root.');
      changes.put(
        inventoryOnceStateFact(Kind.ReservationIndexRoot, key, inventoryOnceReservationTreeRoot(node))
      );
    }
    return changes.result();
  }

  /** Read exact roots, omitting temporally exhausted postings before choosing a physical key group. */
  private async queryRoots(
    selectedKeys: ReadonlySet<string>,
    atEpochMs?: number,
  ): Promise<ReadonlyMap<string, InventoryOnceReservationTreeRoot>> {
    /** Exact roots let every core clause choose its smallest physical OR group before following nodes. */
    const keys = [...selectedKeys];
    const facts = await this.state.factsByKeys(Kind.ReservationIndexRoot, keys);
    const roots = new Map<string, InventoryOnceReservationTreeRoot>();
    for (let index = 0; index < keys.length; index++) {
      const fact = facts[index];
      if (!fact) continue;
      const root = JSON.parse(fact.payloadJson) as InventoryOnceReservationTreeRoot;
      if (root.indexKey !== keys[index])
        throw new Error('InventoryOnce reservation interval root identity mismatch.');
      if (atEpochMs !== undefined && root.latestUntil !== null && root.latestUntil <= atEpochMs)
        continue;
      roots.set(root.indexKey, root);
    }
    return roots;
  }

  /** Batch exact node reads for complete matching queries and compact exact-hold queries. */
  private async queryCandidateNodes(
    roots: ReadonlyMap<string, InventoryOnceReservationTreeRoot>,
    clauses: readonly InventoryReservationIndexClause[],
    atEpochMs: number
  ): Promise<ReservationQueryCandidateNodes> {
    /** Keep every reached branch beside its posting without traversing that posting again for another position. */
    const clausesByPostingKey = new Map<string, Set<InventoryReservationIndexClause>>();
    /** A group's live keys and cost depend only on the captured physical roots. */
    type LiveGroup = {
      /** Keys with actual roots at the requested cut, in the original group order. */
      readonly keys: string[];
      /** Total physical postings visited through this OR group. */
      readonly count: number;
    };
    const liveGroups = new Map<readonly string[], LiveGroup>();
    for (const clause of clauses) {
      let smallest: LiveGroup | undefined;
      for (const { keys } of clause.groups) {
        let group = liveGroups.get(keys);
        if (!group) {
          const liveKeys: string[] = [];
          let count = 0;
          for (const key of keys) {
            const root = roots.get(key);
            if (!root) continue;
            liveKeys.push(key);
            count += root.size;
          }
          liveGroups.set(keys, group = { keys: liveKeys, count });
        }
        if (!smallest || group.count < smallest.count) {
          smallest = group;
          if (group.count === 0) break;
        }
      }
      if (!smallest?.count) continue;
      for (const key of smallest.keys) {
        const reachedClauses =
          clausesByPostingKey.get(key) ?? new Set<InventoryReservationIndexClause>();
        reachedClauses.add(clause);
        clausesByPostingKey.set(key, reachedClauses);
      }
    }
    /** Node keys remain exact primary-index lookups; no claim table or immutable history is enumerated. */
    let pending = [...clausesByPostingKey.keys()].map(/** Map each selected key to its exact retained identity. */ (key) => ({
      indexKey: key,
      operationId: roots.get(key)!.operationId,
    }));
    const visited = new Set<string>();
    const candidates = new Map<string, InventoryOnceReservationTreeNode>();
    while (pending.length > 0) {
      const requested = pending;
      pending = [];
      const nodeKeys = requested.map(/** Map each selected entries to its exact retained identity. */ ({ indexKey, operationId }) =>
        inventoryOnceReservationNodeKey(indexKey, operationId)
      );
      const rows = await this.state.factsByKeys(Kind.ReservationIndexNode, nodeKeys);
      for (let index = 0; index < requested.length; index++) {
        const key = nodeKeys[index]!;
        if (visited.has(key))
          throw new Error('InventoryOnce reservation interval tree repeats a node.');
        visited.add(key);
        const row = rows[index];
        if (!row)
          throw new Error('InventoryOnce reservation interval tree is missing a referenced node.');
        const node = JSON.parse(row.payloadJson) as InventoryOnceReservationTreeNode;
        const wanted = requested[index]!;
        if (node.indexKey !== wanted.indexKey || node.operationId !== wanted.operationId) {
          throw new Error('InventoryOnce reservation interval node identity mismatch.');
        }
        if (node.latestUntil !== null && node.latestUntil <= atEpochMs) continue;
        if (node.leftOperationId !== null)
          pending.push({ indexKey: node.indexKey, operationId: node.leftOperationId });
        if (node.from > atEpochMs) continue;
        if (node.until === null || node.until > atEpochMs) candidates.set(key, node);
        if (node.rightOperationId !== null)
          pending.push({ indexKey: node.indexKey, operationId: node.rightOperationId });
      }
    }
    return { nodes: candidates, clausesByPostingKey };
  }

  /** Read only selected compact holds from exact temporal nodes; never load their full operation or key list. */
  async queryExactEvidence(
    input: QueryInventoryOnceExactReservationEvidenceInput
  ): Promise<readonly InventoryScopedReservationEvidence[]> {
    await this.requireVersion();
    if (!Number.isSafeInteger(input.atEpochMs))
      throw new Error(
        'InventoryOnce reservation query time must be safe-integer epoch milliseconds.'
      );
    const query: QueryInventorySegmentedReservationsInput = {
      selection: InventoryReservationQuerySelection.ExactAllocations,
      itemRevisionId: input.itemRevisionId,
      atEpochMs: input.atEpochMs,
      positions: input.positions.map(/** Project the selected position for this bounded operation. */ (position) => ({ position, ancestry: [] })),
    };
    /** Exact posting selection has no item-definition dependency. */
    const qualifiedDimensionIdsForRevision: InventoryReservationQualifiedDimensionsForRevision =
      () => {
        throw new Error(
          'InventoryOnce exact reservation evidence unexpectedly requested item dimensions.'
        );
      };
    const clauses = inventoryReservationIndexClauses(query, qualifiedDimensionIdsForRevision);
    const { nodes } = await this.queryCandidateNodes(
      await this.queryRoots(reservationQueryPostingKeys(clauses), input.atEpochMs),
      clauses,
      input.atEpochMs
    );
    /** Select one lifecycle before matching or combining selected allocations from several exact posting nodes. */
    const latest = new Map<string, number>();
    for (const node of nodes.values()) {
      if (!Number.isSafeInteger(node.lifecycleSequence))
        throw new Error('InventoryOnce reservation interval has an invalid lifecycle order.');
      const previous = latest.get(node.reservationId);
      if (previous === undefined || previous < node.lifecycleSequence)
        latest.set(node.reservationId, node.lifecycleSequence);
    }
    /** Compact values come from the core producer at publication, with no unrelated allocations attached. */
    const evidence: InventoryReservationExactAllocationEvidence[] = [];
    for (const node of nodes.values()) {
      if (node.lifecycleSequence !== latest.get(node.reservationId)) continue;
      const value = node.exactEvidence;
      if (value === undefined)
        throw new Error('InventoryOnce exact reservation node has no compact hold evidence.');
      if (value.reservationId !== node.reservationId || value.lastChangedAtEpochMs !== node.from) {
        throw new Error(
          'InventoryOnce exact reservation evidence disagrees with its lifecycle node.'
        );
      }
      // The core owns the physical exact-key recipe; verify this payload belongs to the node that stored it.
      const evidenceClauses = inventoryReservationIndexClauses(
        {
          selection: InventoryReservationQuerySelection.ExactAllocations,
          atEpochMs: input.atEpochMs,
          positions: [{ position: value.allocation.position, ancestry: [] }],
        },
        qualifiedDimensionIdsForRevision
      );
      if (
        !evidenceClauses.some(/** Check whether any clause for this bounded operation. */ (clause) =>
          clause.groups.some(/** Check whether any group for this bounded operation. */ (group) => group.keys.includes(node.indexKey))
        )
      ) {
        throw new Error(
          'InventoryOnce exact reservation evidence belongs to a different position posting.'
        );
      }
      evidence.push(value);
    }
    return inventoryReservationExactEvidenceForPool({ ...input, evidence });
  }

  /** Stop the core's broad diagnostic after two distinct active claims, without enumerating the whole revision. */
  private async queryBroadRepresentatives(
    input: QueryInventorySegmentedReservationsInput,
    roots: ReadonlyMap<string, InventoryOnceReservationTreeRoot>,
    clauses: readonly InventoryReservationIndexClause[]
  ): Promise<InventorySegmentedReservationQueryResult> {
    /** In-order traversal gives the same deterministic interval order after a tree rebuild or rotation. */
    const pending: ReservationBroadQueryStep[] = [...roots.values()].reverse().map(/** Map each selected root to its exact retained identity. */ (root) => ({
      indexKey: root.indexKey,
      operationId: root.operationId,
    }));
    /** A corrupt child cycle must fail instead of consuming the bounded result budget. */
    const visited = new Set<string>();
    /** Choose a lifecycle before residual matching; repeated versions never count as another claim. */
    const latest = new Map<string, InventoryOnceReservationInterval>();
    /** Count only distinct identities accepted by the core matcher, never raw tree nodes. */
    const matched = new Map<string, InventoryReservationOperation>();
    while (pending.length > 0 && matched.size < 2) {
      const step = pending.pop()!;
      if (step.node !== undefined) {
        const node = step.node;
        const interval = reservationIntervalFromFact(
          await this.state.fact(Kind.ReservationIndexInterval, node.operationId),
          node
        );
        const previous = latest.get(interval.reservationId);
        if (previous && previous.lifecycleSequence >= interval.lifecycleSequence) continue;
        latest.set(interval.reservationId, interval);
        matched.delete(interval.reservationId);
        // Every prior version closes at its next change. An interval covering this cut is the latest eligible version.
        const membership = new Set(interval.indexKeys);
        if (!clauses.some(/** Check whether any clause for this bounded operation. */ (clause) => reservationClauseMatchesKeys(clause, membership))) continue;
        const operation = reservationOperationFromFact(
          await this.state.fact(Kind.ReservationOperation, interval.operationId),
          interval
        );
        if (inventoryReservationMatchesQuery(operation, input))
          matched.set(operation.reservationId, operation);
        continue;
      }
      const key = inventoryOnceReservationNodeKey(step.indexKey, step.operationId);
      if (visited.has(key))
        throw new Error('InventoryOnce reservation interval tree repeats a node.');
      visited.add(key);
      const fact = await this.state.fact(Kind.ReservationIndexNode, key);
      if (!fact)
        throw new Error('InventoryOnce reservation interval tree is missing a referenced node.');
      const node = JSON.parse(fact.payloadJson) as InventoryOnceReservationTreeNode;
      if (node.indexKey !== step.indexKey || node.operationId !== step.operationId) {
        throw new Error('InventoryOnce reservation interval node identity mismatch.');
      }
      if (node.latestUntil !== null && node.latestUntil <= input.atEpochMs) continue;
      if (node.from <= input.atEpochMs) {
        if (node.rightOperationId !== null)
          pending.push({ indexKey: node.indexKey, operationId: node.rightOperationId });
        if (node.until === null || node.until > input.atEpochMs) pending.push({ ...step, node });
      }
      // Future starts can still have an eligible left descendant, but their right subtree is also in the future.
      if (node.leftOperationId !== null)
        pending.push({ indexKey: node.indexKey, operationId: node.leftOperationId });
    }
    const operations = [...matched.values()];
    operations.sort(/** Keep results in stable persisted identity order. */ (left, right) =>
      left.reservationId < right.reservationId
        ? -1
        : left.reservationId > right.reservationId
        ? 1
        : 0
    );
    return { operations };
  }

  /** Prove initialized history is empty without catalogue reads; the caller must still recheck its published head. */
  async queryIfEmpty(
    input: QueryInventorySegmentedReservationsInput
  ): Promise<InventorySegmentedReservationQueryResult | undefined> {
    await this.requireVersion();
    if (!Number.isSafeInteger(input.atEpochMs))
      throw new Error(
        'InventoryOnce reservation query time must be safe-integer epoch milliseconds.'
      );
    /** Every retained active lifecycle interval keeps this global posting, including intervals later closed by release or refinement. */
    const clauses = inventoryReservationIndexClauses({ atEpochMs: input.atEpochMs }, /** Resolve the selected typed input for this indexed operation. */ () => {
      throw new Error(
        'InventoryOnce empty reservation history probe unexpectedly requested item dimensions.'
      );
    });
    /** A present root may contain only old intervals; leave their time selection to the normal query. */
    const roots = await this.queryRoots(reservationQueryPostingKeys(clauses));
    return roots.size === 0 ? { operations: [] } : undefined;
  }

  /** Visit only intervals containing the requested time; hydrate immutable operations after that pruning. */
  async query(
    input: QueryInventorySegmentedReservationsInput,
    qualifiedDimensionIdsForRevision: InventoryReservationQualifiedDimensionsForRevision
  ): Promise<InventorySegmentedReservationQueryResult> {
    await this.requireVersion();
    if (!Number.isSafeInteger(input.atEpochMs))
      throw new Error(
        'InventoryOnce reservation query time must be safe-integer epoch milliseconds.'
      );
    const clauses = inventoryReservationIndexClauses(input, qualifiedDimensionIdsForRevision);
    const queryKeys = reservationQueryPostingKeys(clauses);
    const roots = await this.queryRoots(queryKeys, input.atEpochMs);
    if (input.selection === InventoryReservationQuerySelection.BroadRepresentatives) {
      return this.queryBroadRepresentatives(input, roots, clauses);
    }
    const selected = await this.queryCandidateNodes(roots, clauses, input.atEpochMs);
    /** Hydrate each selected immutable lifecycle once; retain only its chosen posting keys. */
    const candidates = new Map<string, ReservationQueryCandidate>();
    for (const node of selected.nodes.values()) {
      const candidate = candidates.get(node.operationId);
      if (candidate === undefined) candidates.set(node.operationId, { node, postings: [node.indexKey] });
      else {
        candidate.node = node;
        candidate.postings.push(node.indexKey);
      }
    }
    const candidateIds = [...candidates.keys()];
    const intervalFacts = await this.state.factsByKeys(Kind.ReservationIndexInterval, candidateIds);
    /** Latest eligible lifecycle wins before physical key intersection or the final core predicate. */
    const latest = new Map<string, InventoryOnceReservationInterval>();
    for (let index = 0; index < candidateIds.length; index++) {
      const interval = reservationIntervalFromFact(
        intervalFacts[index],
        candidates.get(candidateIds[index]!)!.node
      );
      const previous = latest.get(interval.reservationId);
      if (!previous || previous.lifecycleSequence < interval.lifecycleSequence)
        latest.set(interval.reservationId, interval);
    }
    const matchesByCriteria = new Map<string, ReservationQueryClauseMatches>();
    const routes = new Map<string, ReservationClauseRoute | null>();
    /** Verify a reached branch before reading the full operation, without expanding all alternatives. */
    const eligible: ReservationQueryEligibleInterval[] = [];
    for (const interval of latest.values()) {
      const { postings } = candidates.get(interval.operationId)!;
      // A single filter need not be interned. Wider origins share only membership that the query can see.
      let membership = interval.indexKeys;
      let criteria: string | undefined;
      if (postings.length > 1 || selected.clausesByPostingKey.get(postings[0]!)!.size > 1) {
        const relevant: string[] = [];
        for (const key of membership) if (queryKeys.has(key)) relevant.push(key);
        membership = relevant.sort();
        criteria = JSON.stringify([postings.sort(), membership]);
      }
      let matching = criteria === undefined ? undefined : matchesByCriteria.get(criteria);
      if (matching === undefined) {
        matching = new ReservationQueryClauseMatches(
          reservationMatchingQueryClauses(selected.clausesByPostingKey, routes, postings, new Set(membership))
        );
        if (criteria !== undefined) matchesByCriteria.set(criteria, matching);
      }
      if (!matching.entries().next().done) eligible.push({ interval, clauses: matching });
    }
    const operationFacts = await this.state.factsByKeys(
      Kind.ReservationOperation,
      eligible.map(/** Map each selected entries to its exact retained identity. */ ({ interval }) => interval.operationId)
    );
    /** Add a claim once only after one reached branch passes the core matcher; another branch may pass after an earlier miss. */
    const matched: InventoryReservationOperation[] = [];
    for (let index = 0; index < eligible.length; index++) {
      const candidate = eligible[index]!;
      const operation = reservationOperationFromFact(operationFacts[index], candidate.interval);
      for (const clause of candidate.clauses.entries()) {
        // Position clauses retain their own ancestry and deficit-pool flag; revision-wide clauses keep the original input.
        const residualInput: QueryInventorySegmentedReservationsInput =
          clause.positionQuery === undefined
            ? input
            : { ...input, positions: [clause.positionQuery] };
        if (!inventoryReservationMatchesQuery(operation, residualInput)) continue;
        matched.push(operation);
        break;
      }
    }
    matched.sort(/** Keep results in stable persisted identity order. */ (left, right) =>
      left.reservationId < right.reservationId
        ? -1
        : left.reservationId > right.reservationId
        ? 1
        : 0
    );
    return { operations: matched };
  }
}

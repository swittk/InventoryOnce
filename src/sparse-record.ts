/** Objects whose complete reachable graph has been proved deeply immutable. */
const inventoryDeeplyImmutableObjects = new WeakSet<object>();

/** Return whether one exact object already has a trusted deep-immutability proof. */
export function inventoryObjectIsKnownDeeplyImmutable(value: object): boolean {
  return inventoryDeeplyImmutableObjects.has(value);
}

/** Mark one frozen object after its complete reachable child graph has been proved immutable. */
export function markInventoryObjectDeeplyImmutable(value: object): void {
  if (!Object.isFrozen(value)) {
    throw new Error("Inventory deep-immutable marking requires a frozen object.");
  }
  inventoryDeeplyImmutableObjects.add(value);
}

/** Prove one recursively frozen graph immutable, reusing earlier trusted object proofs. */
export function inventoryObjectIsDeeplyImmutable(value: object): boolean {
  if (inventoryObjectIsKnownDeeplyImmutable(value)) return true;
  if (!Object.isFrozen(value)) return false;
  const visited: object[] = [];
  const pending: object[] = [value];
  const inspecting = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (
      current === undefined ||
      inventoryObjectIsKnownDeeplyImmutable(current) ||
      inspecting.has(current)
    ) {
      continue;
    }
    if (!Object.isFrozen(current)) return false;
    inspecting.add(current);
    visited.push(current);
    for (const child of Object.values(current)) {
      if (
        child !== null &&
        typeof child === "object" &&
        !inventoryObjectIsKnownDeeplyImmutable(child)
      ) {
        pending.push(child);
      }
    }
  }
  for (const current of visited) markInventoryObjectDeeplyImmutable(current);
  return true;
}

/** Objects with self-contained cached aggregates, safe as one-hop incremental digest bases. */
const inventoryFinalizedDigestObjects = new WeakSet<object>();

/** Private copy-on-write ancestry used to derive immutable record roots from changed keys only. */
export interface InventorySparseRecordLineage<T> {
  /** Immediate source record cloned into this record. */
  readonly base: Readonly<Record<string, T>>;
  /** Exact own keys changed after cloning, including deletions. */
  readonly changedKeys: ReadonlySet<string>;
  /** Monotonic mutation revision, including repeated writes to one changed key. */
  readonly revision: number;
}

/** Mutable private lineage retained only for live in-process copy-on-write records. */
interface MutableInventorySparseRecordLineage<T> {
  /** Immediate source record cloned into this record. */
  readonly base: Readonly<Record<string, T>>;
  /** Mutable changed-key set updated by the safe record mutation helpers. */
  readonly changedKeys: Set<string>;
  /** Monotonic mutation revision, including repeated writes to one changed key. */
  revision: number;
}

/** Record object -> immediate copy-on-write ancestry; never serialized or persisted. */
const inventorySparseRecordLineageByRecord = new WeakMap<
  object,
  MutableInventorySparseRecordLineage<unknown>
>();

/** Private lineage for one canonical sorted unique identity-set array. */
export interface InventorySortedIdentitySetLineage {
  /** Immediate sorted unique identity set used to construct this array. */
  readonly base: readonly string[];
  /** Identities added relative to the immediate base. */
  readonly added: ReadonlySet<string>;
  /** Identities removed relative to the immediate base. */
  readonly removed: ReadonlySet<string>;
}

/** Array object -> exact sorted-set copy-on-write ancestry; never persisted. */
const inventorySortedIdentitySetLineageByArray = new WeakMap<
  object,
  InventorySortedIdentitySetLineage
>();

/** Return whether one identity exists in a canonical sorted identity-set array. */
function inventorySortedIdentitySetHas(
  base: readonly string[],
  identity: string
): boolean {
  let low = 0;
  let high = base.length - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const candidate = base[middle];
    if (candidate === undefined) return false;
    if (candidate === identity) return true;
    if (candidate < identity) low = middle + 1;
    else high = middle - 1;
  }
  return false;
}

/** Apply exact membership changes and retain private lineage for incremental value hashing. */
export function updateInventorySortedIdentitySet(
  base: readonly string[],
  desiredMembership: ReadonlyMap<string, boolean>
): readonly string[] {
  if (desiredMembership.size === 0) return base;

  const added = new Set<string>();
  const removed = new Set<string>();
  for (const [identity, present] of desiredMembership) {
    const existed = inventorySortedIdentitySetHas(base, identity);
    if (present && !existed) added.add(identity);
    if (!present && existed) removed.add(identity);
  }
  if (added.size === 0 && removed.size === 0) return base;

  const additions = [...added];
  additions.sort();
  const ordered = new Array<string>(
    base.length - removed.size + additions.length
  );
  let baseIndex = 0;
  let additionIndex = 0;
  let outputIndex = 0;
  while (baseIndex < base.length || additionIndex < additions.length) {
    const baseIdentity = base[baseIndex];
    const addedIdentity = additions[additionIndex];
    if (
      addedIdentity !== undefined &&
      (baseIdentity === undefined || addedIdentity < baseIdentity)
    ) {
      ordered[outputIndex] = addedIdentity;
      additionIndex += 1;
      outputIndex += 1;
      continue;
    }
    if (baseIdentity !== undefined) {
      if (!removed.has(baseIdentity)) {
        ordered[outputIndex] = baseIdentity;
        outputIndex += 1;
      }
      baseIndex += 1;
      continue;
    }
    throw new Error("Inventory sorted identity-set merge lost one addition.");
  }
  if (outputIndex !== ordered.length) {
    throw new Error("Inventory sorted identity-set merge produced wrong size.");
  }

  Object.freeze(ordered);
  // Cold replay has no cached intermediate roots. Linking those full arrays would
  // retain replay history and recurse once per event at the first digest calculation.
  if (inventoryFinalizedDigestObjects.has(base)) {
    inventorySortedIdentitySetLineageByArray.set(ordered, {
      base,
      added,
      removed,
    });
  }
  return ordered;
}

/** Release predecessor arrays after their immutable aggregate has been cached. */
export function retireInventorySortedIdentitySetLineage(value: readonly unknown[]): void {
  inventoryFinalizedDigestObjects.add(value);
  inventorySortedIdentitySetLineageByArray.delete(value);
}

/** Return private sorted-identity-set ancestry when this array was updated in-process. */
export function inventorySortedIdentitySetLineage(
  value: readonly unknown[]
): InventorySortedIdentitySetLineage | undefined {
  return inventorySortedIdentitySetLineageByArray.get(value);
}

/** Create one prototype-free sparse record for arbitrary application-defined string keys. */
export function createInventorySparseRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/** Return whether an arbitrary-key sparse record owns one exact key. */
export function inventorySparseRecordHas(
  record: Readonly<Record<string, unknown>>,
  key: string
): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

/** Read one own sparse-record entry without accepting inherited Object.prototype properties. */
export function inventorySparseRecordValue<T>(
  record: Readonly<Record<string, T>>,
  key: string
): T | undefined {
  return inventorySparseRecordHas(record, key) ? record[key] : undefined;
}

/** Define one own enumerable sparse-record entry without invoking Object.prototype.__proto__. */
export function setInventorySparseRecordValue<T>(
  record: Record<string, T>,
  key: string,
  value: T
): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  const lineage = inventorySparseRecordLineageByRecord.get(record);
  if (lineage !== undefined) {
    lineage.changedKeys.add(key);
    lineage.revision += 1;
  }
}

/** Delete one own sparse-record entry while preserving copy-on-write root lineage. */
export function deleteInventorySparseRecordValue<T>(
  record: Record<string, T>,
  key: string
): boolean {
  if (!inventorySparseRecordHas(record, key)) return false;
  const deleted = Reflect.deleteProperty(record, key);
  if (!deleted) {
    throw new Error(`Inventory sparse record could not delete key '${key}'.`);
  }
  const lineage = inventorySparseRecordLineageByRecord.get(record);
  if (lineage !== undefined) {
    lineage.changedKeys.add(key);
    lineage.revision += 1;
  }
  return true;
}

/** Copy every own sparse-record entry into a fresh prototype-free record. */
export function cloneInventorySparseRecord<T>(
  record: Readonly<Record<string, T>>
): Record<string, T> {
  const clone = createInventorySparseRecord<T>();
  for (const key of Object.keys(record)) {
    clone[key] = record[key] as T;
  }
  // Only a finalized base makes incremental hashing useful. Cold construction keeps
  // ordinary materialized records without a hidden chain of predecessor snapshots.
  if (inventoryFinalizedDigestObjects.has(record)) {
    inventorySparseRecordLineageByRecord.set(clone, {
      base: record,
      changedKeys: new Set<string>(),
      revision: 0,
    });
  }
  return clone;
}

/** Release predecessor records after their immutable aggregate has been cached. */
export function retireInventorySparseRecordLineage(record: object): void {
  inventoryFinalizedDigestObjects.add(record);
  inventorySparseRecordLineageByRecord.delete(record);
}

/** Return private copy-on-write ancestry for one record when it was cloned in this process. */
export function inventorySparseRecordLineage<T>(
  record: Readonly<Record<string, T>>
): InventorySparseRecordLineage<T> | undefined {
  return inventorySparseRecordLineageByRecord.get(record) as
    | InventorySparseRecordLineage<T>
    | undefined;
}


/** Deep-freeze detached inventory facts while skipping already-proved immutable subgraphs. */
export function freezeInventoryOwnedValue<T extends object>(value: T): T {
  /** Pending newly-created objects whose children and own properties still need freezing. */
  const pending: object[] = [value];
  /** Shared/cyclic object identities are visited once during this publication. */
  const visited = new WeakSet<object>();
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || visited.has(current)) continue;
    visited.add(current);
    if (inventoryObjectIsKnownDeeplyImmutable(current)) continue;
    for (const value of Object.values(current)) {
      if (value !== null && typeof value === "object") pending.push(value);
    }
    if (!Object.isFrozen(current)) Object.freeze(current);
    markInventoryObjectDeeplyImmutable(current);
  }
  return value;
}

/** Retain a detached immutable inventory value, reusing only proved immutable descendants. */
export function snapshotInventoryOwnedValue<T extends object>(value: T): T {
  if (inventoryObjectIsKnownDeeplyImmutable(value)) return value;
  /** Copy the typed JSON containers without inheriting writable properties from caller-owned objects. */
  type Container = Record<string, unknown>;
  /** Each new reachable object has one replacement, including shared references. */
  const copies = new WeakMap<object, Container>();
  /** Complete each replacement before returning any part of the snapshot. */
  const pending: {
    /** Caller-owned container whose enumerable properties remain to be copied. */
    source: object;
    /** Owned replacement for this exact graph node. */
    destination: Container;
  }[] = [];
  /** Allocate a matching empty record or array; inventory facts contain only these JSON containers. */
  const allocate = (source: object): Container => {
    const destination = (Array.isArray(source) ? new Array(source.length) :
      Object.getPrototypeOf(source) === null ? createInventorySparseRecord() : {}) as Container;
    copies.set(source, destination);
    pending.push({ source, destination });
    return destination;
  };
  const root = allocate(value);
  while (pending.length > 0) {
    const { source, destination } = pending.pop()!;
    for (const key of Object.keys(source)) {
      const part: unknown = Reflect.get(source, key);
      const retained = part !== null && typeof part === "object" && !inventoryObjectIsKnownDeeplyImmutable(part)
        ? copies.get(part) ?? allocate(part) : part;
      // A reserved spelling in application metadata remains an ordinary own property.
      if (key === "__proto__") Object.defineProperty(destination, key, {
        value: retained, enumerable: true, writable: true, configurable: true,
      });
      else destination[key] = retained;
    }
    Object.freeze(destination);
    markInventoryObjectDeeplyImmutable(destination);
  }
  // The copy preserves the input's exact typed JSON shape and own properties.
  return root as T;
}

/** Detach one JSON-friendly retained fact without losing own-only dictionary prototypes. */
export function cloneInventoryRetainedData<T>(value: T): T {
  const cloned = structuredClone(value);
  restoreRetainedSparsePrototypes(value, cloned, new WeakSet<object>());
  return cloned;
}

/** Restore null-prototype dictionaries after platform cloning; shared subgraphs are visited once. */
function restoreRetainedSparsePrototypes(
  source: unknown,
  cloned: unknown,
  visited: WeakSet<object>
): void {
  if (source === null || typeof source !== "object" || cloned === null || typeof cloned !== "object" || visited.has(source)) return;
  visited.add(source);
  if (Object.getPrototypeOf(source) === null) Object.setPrototypeOf(cloned, null);
  for (const key of Object.keys(source)) {
    restoreRetainedSparsePrototypes(Reflect.get(source, key), Reflect.get(cloned, key), visited);
  }
}

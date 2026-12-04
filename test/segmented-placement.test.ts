import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import {
  createInMemoryInventorySegmentedPlacementStore,
  InventoryPlacementSegmentRevisionConflictError,
} from "../src/storage-api.js";
import {
  applyInventoryPlacementChanges,
  planInventoryPlacementChanges,
  type InventoryPlacementRelation,
  type InventoryPlacementState,
} from "../src/placement.js";

/** Create a valid deeply nested forest without recursion in the fixture itself. */
function placementChain(depth: number): InventoryPlacementState {
  const relationByNodeId: Record<string, InventoryPlacementRelation> =
    Object.create(null) as Record<string, InventoryPlacementRelation>;
  const childNodeIdsByParentNodeId: Record<string, string[]> =
    Object.create(null) as Record<string, string[]>;
  for (let index = 1; index < depth; index += 1) {
    const nodeId = "CHAIN-" + index;
    const parentNodeId = "CHAIN-" + (index - 1);
    relationByNodeId[nodeId] = {
      nodeId,
      parentNodeId,
      createdByEventId: "imported-forest",
    };
    childNodeIdsByParentNodeId[parentNodeId] = [nodeId];
  }
  return { relationByNodeId, childNodeIdsByParentNodeId };
}

/** Build one small forest with independently mutable parent/child input records. */
function smallForest(): InventoryPlacementState {
  return {
    relationByNodeId: {
      a: { nodeId: "a", parentNodeId: "room", createdByEventId: "old" },
      b: { nodeId: "b", parentNodeId: "a", createdByEventId: "old" },
      c: { nodeId: "c", parentNodeId: "b", createdByEventId: "old" },
    },
    childNodeIdsByParentNodeId: {
      room: ["a"],
      a: ["b"],
      b: ["c"],
    },
  };
}

describe("adapter-native segmented placement forest", () => {
  it("visits a shared final ancestor chain once for a valid sibling batch", () => {
    const depth = 64;
    const siblings = 64;
    const store = createInMemoryInventorySegmentedPlacementStore({ placement: placementChain(depth), revision: 0 });
    /** Count real parent reads from a conforming store, including each changed node's predecessor. */
    const parentReads = new Map<string, number>();
    const parentNodeId = (nodeId: string) => {
      parentReads.set(nodeId, (parentReads.get(nodeId) ?? 0) + 1);
      return store.parentNodeId(nodeId);
    };
    const changes = Array.from({ length: siblings }, (_, index) => ({
      nodeId: "SIBLING-" + index, toParentNodeId: "CHAIN-" + (depth - 1),
    }));
    expect(planInventoryPlacementChanges({ eventId: "attach-siblings", changes, parentNodeId,
      acceptsPlacement: () => true })).toEqual(changes);
    expect([...parentReads.values()].reduce((sum, count) => sum + count, 0)).toBe(depth + siblings);
    for (let index = 0; index < depth; index += 1) expect(parentReads.get("CHAIN-" + index)).toBe(1);
    expect(() => planInventoryPlacementChanges({
      eventId: "reject-final-cycle", parentNodeId, acceptsPlacement: () => true,
      changes: [
        { nodeId: "ordinary", toParentNodeId: "CHAIN-63" },
        { nodeId: "cycle-a", toParentNodeId: "cycle-b" },
        { nodeId: "cycle-b", toParentNodeId: "cycle-a" },
      ],
    })).toThrow("cycle");
    expect(store.revision()).toBe(0);
  });

  it("rejects overflowing prepared batches before publication and permits an empty final revision", /** Exercise accepted public revision inputs and legal edge batches. */ () => {
    /** The maximum safe revision is accepted canonical input to the exported storage helper. */
    const exhausted = createInMemoryInventorySegmentedPlacementStore({ placement: smallForest(), revision: Number.MAX_SAFE_INTEGER });
    const before = exhausted.materialize();
    const root = exhausted.contentRoot();
    expect(/** Reject the general batch before obtaining a publisher. */ () => exhausted.prepareChanges("overflow", [
      { nodeId: "b", fromParentNodeId: "a", toParentNodeId: "room" },
    ])).toThrow("nextRevision must be a safe integer");
    expect(/** Reject the sibling batch before obtaining a publisher. */ () => exhausted.prepareDirectContentsEdges("contents-overflow", [
      { nodeId: "b", fromParentNodeId: "a", toParentNodeId: "room" },
    ])).toThrow("nextRevision must be a safe integer");
    expect(exhausted.materialize()).toEqual(before);
    expect(exhausted.contentRoot()).toBe(root);
    expect(exhausted.revision()).toBe(Number.MAX_SAFE_INTEGER);
    const publishEmpty = exhausted.prepareChanges("empty", []);
    publishEmpty();
    expect(exhausted.materialize()).toEqual(before);
    expect(exhausted.contentRoot()).toBe(root);
    expect(exhausted.revision()).toBe(Number.MAX_SAFE_INTEGER);

    /** Two valid edge changes consume one revision, with no publication during preparation. */
    const lastBatch = createInMemoryInventorySegmentedPlacementStore({ placement: smallForest(), revision: Number.MAX_SAFE_INTEGER - 1 });
    const beforeBatchRoot = lastBatch.contentRoot();
    const publish = lastBatch.prepareChanges("last-safe-batch", [
      { nodeId: "b", fromParentNodeId: "a", toParentNodeId: "room" },
      { nodeId: "c", fromParentNodeId: "b", toParentNodeId: "room" },
    ]);
    expect(lastBatch.materialize()).toEqual(before);
    expect(lastBatch.contentRoot()).toBe(beforeBatchRoot);
    expect(lastBatch.revision()).toBe(Number.MAX_SAFE_INTEGER - 1);
    publish();
    expect(lastBatch.revision()).toBe(Number.MAX_SAFE_INTEGER);
    expect(lastBatch.childNodeIds("room")).toEqual(["a", "b", "c"]);
    expect(lastBatch.childNodeIds("a")).toEqual([]);
    expect(lastBatch.childNodeIds("b")).toEqual([]);
    expect(lastBatch.parentNodeId("b")).toBe("room");
    expect(lastBatch.parentNodeId("c")).toBe("room");
    /** Independently declare the final forest, including the unchanged edge and both new event owners. */
    const expectedForest: InventoryPlacementState = {
      /** Both moved children now share the room directly with the unchanged a edge. */
      relationByNodeId: {
        a: { nodeId: "a", parentNodeId: "room", createdByEventId: "old" },
        b: { nodeId: "b", parentNodeId: "room", createdByEventId: "last-safe-batch" },
        c: { nodeId: "c", parentNodeId: "room", createdByEventId: "last-safe-batch" },
      },
      /** No intermediate a or b child relation remains in the final topology. */
      childNodeIdsByParentNodeId: { room: ["a", "b", "c"] },
    };
    expect(lastBatch.materialize()).toEqual(expectedForest);
    expect(lastBatch.contentRoot()).toBe(createInMemoryInventorySegmentedPlacementStore({
      placement: expectedForest, revision: Number.MAX_SAFE_INTEGER,
    }).contentRoot());
  });

  it("admits 1k/5k/10k deep chains with linear-traversal constructor scale", () => {
    const elapsed: number[] = [];
    for (const depth of [1_000, 5_000, 10_000]) {
      const forest = placementChain(depth);
      const started = performance.now();
      const store = createInMemoryInventorySegmentedPlacementStore({
        placement: forest,
        revision: 7,
      });
      const elapsedMs = performance.now() - started;
      elapsed.push(elapsedMs);
      expect(store.revision()).toBe(7);
      expect(store.parentNodeId("CHAIN-" + (depth - 1))).toBe(
        "CHAIN-" + (depth - 2)
      );
      expect(store.childNodeIds("CHAIN-" + (depth - 2))).toEqual([
        "CHAIN-" + (depth - 1),
      ]);
      console.log(JSON.stringify({
        bench: "segmented-placement-constructor-deep-chain",
        depth,
        elapsedMs,
      }));
    }
    const baseline = elapsed[0] ?? 0;
    const deepest = elapsed[2] ?? 0;
    // 10x depth should not trigger the old 100x walk (~70ms -> ~6.7s).
    expect(deepest).toBeLessThan(baseline * 25 + 250);
  }, 60_000);

  it("rejects real cycles, including a cycle with an unrelated valid subtree", () => {
    const valid = placementChain(100);
    const relations: Record<string, InventoryPlacementRelation> = {
      ...valid.relationByNodeId,
      X: { nodeId: "X", parentNodeId: "Y", createdByEventId: "cycle" },
      Y: { nodeId: "Y", parentNodeId: "Z", createdByEventId: "cycle" },
      Z: { nodeId: "Z", parentNodeId: "X", createdByEventId: "cycle" },
    };
    expect(() => createInMemoryInventorySegmentedPlacementStore({
      placement: { ...valid, relationByNodeId: relations },
    })).toThrow("cycle");
    expect(() => createInMemoryInventorySegmentedPlacementStore({
      placement: {
        relationByNodeId: {
          self: {
            nodeId: "self",
            parentNodeId: "self",
            createdByEventId: "self",
          },
        },
        childNodeIdsByParentNodeId: {},
      },
    })).toThrow("own direct parent");
  });

  it("moves one edge with revision fences and rolls a cyclic change back completely", () => {
    const input = smallForest();
    const store = createInMemoryInventorySegmentedPlacementStore({
      placement: input,
      revision: 10,
    });
    const originalRoot = store.contentRoot();
    const original = store.materialize();
    expect(original).toEqual(input);
    expect(store.ancestry("c")).toEqual(["c", "b", "a", "room"]);
    expect(store.subtreeNodeIds("a")).toEqual(["a", "b", "c"]);

    expect(() => store.applyChange({
      expectedRevision: 9,
      nextRevision: 10,
      eventId: "stale",
      nodeId: "b",
      fromParentNodeId: "a",
      toParentNodeId: "room",
      targetAcceptsPlacement: true,
    })).toThrow(InventoryPlacementSegmentRevisionConflictError);

    expect(() => store.applyChange({
      expectedRevision: 10,
      nextRevision: 11,
      eventId: "attempt-cycle",
      nodeId: "a",
      fromParentNodeId: "room",
      toParentNodeId: "c",
      targetAcceptsPlacement: true,
    })).toThrow("cycle");

    expect(store.contentRoot()).toBe(originalRoot);
    expect(store.materialize()).toEqual(original);
    expect(store.revision()).toBe(10);

    const moved = store.applyChange({
      expectedRevision: 10,
      nextRevision: 11,
      eventId: "move-b",
      nodeId: "b",
      fromParentNodeId: "a",
      toParentNodeId: "room",
      targetAcceptsPlacement: true,
    });
    expect(moved.revision).toBe(11);
    expect(store.parentNodeId("b")).toBe("room");
    expect(store.childNodeIds("room")).toEqual(["a", "b"]);
    const roomChildren = store.childPostings("room");
    expect(roomChildren.size).toBe(2);
    expect([...roomChildren.ids].sort()).toEqual(["a", "b"]);
    const oldParentChildren = store.childPostings("a");
    expect(oldParentChildren.size).toBe(0);
    expect([...oldParentChildren.ids]).toEqual([]);
    expect(store.ancestry("c")).toEqual(["c", "b", "room"]);
    expect(store.contentRoot()).not.toBe(originalRoot);
    expect(store.materialize().relationByNodeId["b"]?.createdByEventId).toBe(
      "move-b"
    );
  });

  it("refines the canonical placement reducer over mixed moves and rejected cycles", () => {
    const original = smallForest();
    const store = createInMemoryInventorySegmentedPlacementStore({
      placement: original,
      revision: 1,
    });
    let canonical = original;
    let revision = 1;
    const commands = [
      { nodeId: "b", toParentNodeId: "room" },
      { nodeId: "a", toParentNodeId: "c" },
      { nodeId: "c", toParentNodeId: "a" },
      { nodeId: "a", toParentNodeId: "room" },
      { nodeId: "b", toParentNodeId: "c" },
      { nodeId: "c", toParentNodeId: "room" },
      { nodeId: "a", toParentNodeId: "b" },
      { nodeId: "b", toParentNodeId: "a" },
    ];
    for (const [index, command] of commands.entries()) {
      const fromParentNodeId =
        canonical.relationByNodeId[command.nodeId]?.parentNodeId;
      if (fromParentNodeId === command.toParentNodeId) continue;
      const eventId = "differential-place-" + index;
      const change = {
        nodeId: command.nodeId,
        ...(fromParentNodeId === undefined ? {} : { fromParentNodeId }),
        toParentNodeId: command.toParentNodeId,
      };
      const beforeRoot = store.contentRoot();
      const beforeState = store.materialize();
      let next: InventoryPlacementState | undefined;
      try {
        next = applyInventoryPlacementChanges({
          state: canonical,
          eventId,
          changes: [change],
          acceptsPlacement: () => true,
        });
      } catch {
        expect(() => store.applyChange({
          expectedRevision: revision,
          nextRevision: revision + 1,
          eventId,
          ...change,
          targetAcceptsPlacement: true,
        })).toThrow();
        expect(store.contentRoot()).toBe(beforeRoot);
        expect(store.materialize()).toEqual(beforeState);
        expect(store.revision()).toBe(revision);
        continue;
      }
      store.applyChange({
        expectedRevision: revision,
        nextRevision: revision + 1,
        eventId,
        ...change,
        targetAcceptsPlacement: true,
      });
      canonical = next;
      revision += 1;
      expect(store.materialize()).toEqual(canonical);
      expect(store.revision()).toBe(revision);
    }
  });

  it("uses the same authenticated root after rebuilding an equivalent forest in another insertion order", () => {
    const forest = smallForest();
    const first = createInMemoryInventorySegmentedPlacementStore({
      placement: forest,
      revision: 1,
    });
    const reversedRelations = Object.fromEntries(
      Object.entries(forest.relationByNodeId).reverse()
    );
    const rebuilt = createInMemoryInventorySegmentedPlacementStore({
      placement: {
        relationByNodeId: reversedRelations,
        childNodeIdsByParentNodeId: {},
      },
      revision: 1,
    });
    expect(rebuilt.contentRoot()).toBe(first.contentRoot());
    expect(rebuilt.materialize()).toEqual(first.materialize());
  });
});

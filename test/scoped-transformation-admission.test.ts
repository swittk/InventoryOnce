import { describe, expect, it } from "vitest";
import { createInventoryTraceabilityEvent } from "../src/kernel.js";
import { createTabletCatalog, time0 } from "./test-fixtures.js";
import {
  InventoryEventKind,
  InventoryTraceabilityRelationAction,
  InventoryTraceabilityRelationKind,
  type InventoryEventDraft,
  type InventoryTraceabilityRelationChange,
} from "../src/events.js";
import {
  InventoryTraceabilityNodeKind,
  inventoryTraceabilityNodeIdentity,
  type InventoryTraceabilityNodeRef,
} from "../src/model.js";
import {
  assertInventoryScopedTransformationAdmission,
  type InventoryScopedTransformationAdmissionReader,
} from "../src/scoped-transformation-admission.js";
import {
  inventoryTraceabilityRelationIdentity,
  type InventoryTraceabilityRelation,
} from "../src/traceability.js";

/** Exact endpoints shared by a retained genealogy edge and its proposed addition. */
interface GenealogyEndpoints {
  /** Consumed or ancestor node. */
  readonly from: InventoryTraceabilityNodeRef;
  /** Produced or descendant node. */
  readonly to: InventoryTraceabilityNodeRef;
}

/** Published genealogy with the creating event needed for correction admission. */
interface RetainedGenealogyInput extends GenealogyEndpoints {
  /** Exact retained event that first asserted this relation. */
  readonly createdByEventId?: string;
}

/** Small conformant graph and placement facts exposed through indexed reads. */
interface AdmissionFixtureInput {
  /** Currently effective relations, including an optional disjoint component. */
  readonly relations?: readonly InventoryTraceabilityRelation[];
  /** Current direct placement parent for each placed node. */
  readonly parents?: ReadonlyMap<string, string>;
}

/** Indexed reader plus the exact keys requested by admission. */
interface AdmissionFixture {
  /** Fenced facts supplied to the helper without a complete projection. */
  readonly reader: InventoryScopedTransformationAdmissionReader;
  /** Exact relation identities requested from retained truth. */
  readonly relationReads: string[];
  /** Full node identities requested from coarse outgoing candidate indexes. */
  readonly outgoingReads: string[];
  /** Placement nodes whose direct parent was inspected. */
  readonly parentReads: string[];
  /** Placement nodes whose direct children were inspected. */
  readonly childReads: string[];
}

/** Build one distinct external node without unrelated catalogue or stock setup. */
function externalNode(id: string): InventoryTraceabilityNodeRef {
  return { kind: InventoryTraceabilityNodeKind.External, id };
}

/** Build one effective genealogy relation with its retained creating event. */
function retainedGenealogy({
  from,
  to,
  createdByEventId = "retained-transformation",
}: RetainedGenealogyInput): InventoryTraceabilityRelation {
  return { kind: InventoryTraceabilityRelationKind.Genealogy, from, to, createdByEventId };
}

/** Propose one genealogy addition using the same exact node identities. */
function addGenealogy({ from, to }: GenealogyEndpoints): InventoryTraceabilityRelationChange {
  return {
    action: InventoryTraceabilityRelationAction.Add,
    kind: InventoryTraceabilityRelationKind.Genealogy,
    from,
    to,
  };
}

/** Invalidate one retained relation against an explicit creating-event expectation. */
function invalidateGenealogy(
  relation: InventoryTraceabilityRelation,
  creatingEventId: string = relation.createdByEventId,
): InventoryTraceabilityRelationChange {
  return {
    action: InventoryTraceabilityRelationAction.Invalidate,
    kind: relation.kind,
    from: relation.from,
    to: relation.to,
    invalidatesCreatedByEventId: creatingEventId,
  };
}

/** Supply only the already-built event fields owned by scoped admission. */
function admissionEvent(
  traceabilityChanges: readonly InventoryTraceabilityRelationChange[],
): Pick<InventoryEventDraft, "eventId" | "kind" | "traceabilityChanges"> {
  return { eventId: "admitted-transformation", kind: InventoryEventKind.Transformation, traceabilityChanges };
}

/** Match the retained resource index's deliberately coarse kind/id lookup key. */
function coarseNodeKey(node: InventoryTraceabilityNodeRef): string {
  return JSON.stringify([node.kind, node.id]);
}

/** Serve small indexed facts while exposing whether admission reads a disjoint component. */
function admissionFixture({
  relations = [],
  parents = new Map<string, string>(),
}: AdmissionFixtureInput = {}): AdmissionFixture {
  /** Exact retained relations preserve creating-event identity independently of adjacency. */
  const relationsById = new Map<string, InventoryTraceabilityRelation>();
  /** Candidate rows share the existing coarse resource key and may include another item's lot. */
  const outgoingByNode = new Map<string, InventoryTraceabilityRelation[]>();
  for (const relation of relations) {
    relationsById.set(
      inventoryTraceabilityRelationIdentity(relation.kind, relation.from, relation.to),
      relation,
    );
    if (relation.kind !== InventoryTraceabilityRelationKind.Genealogy) continue;
    const key = coarseNodeKey(relation.from);
    const outgoing = outgoingByNode.get(key) ?? [];
    outgoing.push(relation);
    outgoingByNode.set(key, outgoing);
  }
  /** Direct child evidence agrees with the same fixture's parent facts. */
  const childrenByParent = new Map<string, string[]>();
  for (const [child, parent] of parents) {
    const children = childrenByParent.get(parent) ?? [];
    children.push(child);
    childrenByParent.set(parent, children);
  }
  const relationReads: string[] = [];
  const outgoingReads: string[] = [];
  const parentReads: string[] = [];
  const childReads: string[] = [];
  const reader: InventoryScopedTransformationAdmissionReader = {
    placement: {
      /** Return the current direct parent without enumerating the placement tree. */
      parentNodeId(nodeId) {
        parentReads.push(nodeId);
        return parents.get(nodeId);
      },
      /** Return direct children through the asynchronous adapter shape. */
      async childNodeIds(nodeId) {
        childReads.push(nodeId);
        return childrenByParent.get(nodeId) ?? [];
      },
    },
    /** Retrieve one effective relation through its exact identity. */
    async relation(identity) {
      relationReads.push(identity);
      return relationsById.get(identity);
    },
    /** Return conformant effective candidates under the coarser resource-index key. */
    async outgoingGenealogy(node) {
      outgoingReads.push(inventoryTraceabilityNodeIdentity(node));
      return outgoingByNode.get(coarseNodeKey(node)) ?? [];
    },
  };
  return { reader, relationReads, outgoingReads, parentReads, childReads };
}

describe("scoped transformation admission", () => {
  it.each(["parent", "child"] as const)(
    "rejects a consumed placement node that retains a %s",
    async (attachment) => {
      const input: InventoryTraceabilityNodeRef = {
        kind: InventoryTraceabilityNodeKind.PlacementNode,
        id: "consumed-node",
      };
      const parents = new Map<string, string>();
      if (attachment === "parent") parents.set(input.id, "installed-parent");
      else parents.set("mounted-child", input.id);
      const { reader } = admissionFixture({ parents });

      await expect(assertInventoryScopedTransformationAdmission({
        event: admissionEvent([addGenealogy({ from: input, to: externalNode("output") })]),
        reader,
      })).rejects.toThrow("unplaced and have no child nodes");
    },
  );

  it("admits pure Traceability genealogy from an attached placement without consuming it", async () => {
    const from: InventoryTraceabilityNodeRef = {
      kind: InventoryTraceabilityNodeKind.PlacementNode,
      id: "attached-source",
    };
    const to = externalNode("genealogy-output");
    const { reader, parentReads, childReads } = admissionFixture({
      parents: new Map([[from.id, "installed-parent"]]),
    });
    const event = createInventoryTraceabilityEvent({
      catalog: createTabletCatalog(),
      operationId: "trace-attached-source",
      occurredAtEpochMs: time0,
      changes: [addGenealogy({ from, to })],
    });

    await expect(assertInventoryScopedTransformationAdmission({ event, reader })).resolves.toStrictEqual([{
      identity: inventoryTraceabilityRelationIdentity(InventoryTraceabilityRelationKind.Genealogy, from, to),
      relation: retainedGenealogy({ from, to, createdByEventId: event.eventId }),
    }]);
    expect(event.kind).toBe(InventoryEventKind.Traceability);
    expect(event.stockEffects).toEqual([]);
    expect(parentReads).toEqual([]);
    expect(childReads).toEqual([]);
  });

  it("rejects an exact genealogy edge already retained by another event", async () => {
    const edge = retainedGenealogy({ from: externalNode("input"), to: externalNode("output") });
    const { reader } = admissionFixture({ relations: [edge] });

    await expect(assertInventoryScopedTransformationAdmission({
      event: admissionEvent([addGenealogy(edge)]),
      reader,
    })).rejects.toThrow("already exists");
  });

  it("rejects a cycle through multiple retained genealogy hops", async () => {
    const a = externalNode("a");
    const b = externalNode("b");
    const c = externalNode("c");
    const { reader } = admissionFixture({
      relations: [
        retainedGenealogy({ from: a, to: b }),
        retainedGenealogy({ from: b, to: c }),
      ],
    });

    await expect(assertInventoryScopedTransformationAdmission({
      event: admissionEvent([addGenealogy({ from: c, to: a })]),
      reader,
    })).rejects.toThrow("cycle");
  });

  it("admits an atomic edge replacement even when its first change would form a temporary cycle", async () => {
    const a = externalNode("a");
    const b = externalNode("b");
    const original = retainedGenealogy({ from: a, to: b, createdByEventId: "original-production" });
    const { reader } = admissionFixture({ relations: [original] });

    // The complete event removes a -> b; validating b -> a before that removal would be wrong.
    const event = admissionEvent([
      addGenealogy({ from: b, to: a }),
      invalidateGenealogy(original),
    ]);
    await expect(assertInventoryScopedTransformationAdmission({ event, reader })).resolves.toStrictEqual([
      {
        identity: inventoryTraceabilityRelationIdentity(InventoryTraceabilityRelationKind.Genealogy, b, a),
        relation: retainedGenealogy({ from: b, to: a, createdByEventId: event.eventId }),
      },
      {
        identity: inventoryTraceabilityRelationIdentity(original.kind, original.from, original.to),
      },
    ]);
  });

  it("rejects an invalidation naming a different creating event", async () => {
    const edge = retainedGenealogy({
      from: externalNode("input"),
      to: externalNode("output"),
      createdByEventId: "actual-production",
    });
    const { reader } = admissionFixture({ relations: [edge] });

    await expect(assertInventoryScopedTransformationAdmission({
      event: admissionEvent([invalidateGenealogy(edge, "different-production")]),
      reader,
    })).rejects.toThrow("expected creating event");
  });

  it("filters coarse lot candidates by the complete item-qualified node identity", async () => {
    const input = externalNode("input");
    const selectedLot: InventoryTraceabilityNodeRef = {
      kind: InventoryTraceabilityNodeKind.Lot,
      itemId: "selected-item",
      id: "shared-lot",
    };
    const otherLot: InventoryTraceabilityNodeRef = {
      kind: InventoryTraceabilityNodeKind.Lot,
      itemId: "other-item",
      id: "shared-lot",
    };
    const selectedTail = externalNode("selected-tail");
    const unrelatedTail = externalNode("unrelated-tail");
    const fixture = admissionFixture({
      relations: [
        retainedGenealogy({ from: selectedLot, to: selectedTail }),
        retainedGenealogy({ from: otherLot, to: unrelatedTail }),
        retainedGenealogy({ from: unrelatedTail, to: input }),
      ],
    });

    const event = admissionEvent([addGenealogy({ from: input, to: selectedLot })]);
    await expect(assertInventoryScopedTransformationAdmission({
      event,
      reader: fixture.reader,
    })).resolves.toStrictEqual([{
      identity: inventoryTraceabilityRelationIdentity(InventoryTraceabilityRelationKind.Genealogy, input, selectedLot),
      relation: retainedGenealogy({ from: input, to: selectedLot, createdByEventId: event.eventId }),
    }]);
    expect(fixture.outgoingReads).toEqual(expect.arrayContaining([
      inventoryTraceabilityNodeIdentity(selectedLot),
      inventoryTraceabilityNodeIdentity(selectedTail),
    ]));
    expect(fixture.outgoingReads).not.toContain(inventoryTraceabilityNodeIdentity(unrelatedTail));
    expect(fixture.outgoingReads).not.toContain(inventoryTraceabilityNodeIdentity(otherLot));
  });

  it("rejects a cycle formed jointly by new additions against an empty retained graph", async () => {
    const a = externalNode("a");
    const b = externalNode("b");
    const c = externalNode("c");
    const { reader } = admissionFixture();

    await expect(assertInventoryScopedTransformationAdmission({
      event: admissionEvent([
        addGenealogy({ from: a, to: b }),
        addGenealogy({ from: b, to: c }),
        addGenealogy({ from: c, to: a }),
      ]),
      reader,
    })).rejects.toThrow("cycle");
  });

  it("admits a detached input while reading only its relevant retained genealogy", async () => {
    const input: InventoryTraceabilityNodeRef = {
      kind: InventoryTraceabilityNodeKind.PlacementNode,
      id: "detached-input",
    };
    const a = externalNode("a");
    const b = externalNode("b");
    const c = externalNode("c");
    const disjointFrom = externalNode("disjoint-from");
    const disjointTo = externalNode("disjoint-to");
    const disjointEdge = retainedGenealogy({ from: disjointFrom, to: disjointTo });
    const fixture = admissionFixture({
      relations: [
        retainedGenealogy({ from: a, to: b }),
        retainedGenealogy({ from: b, to: c }),
        disjointEdge,
      ],
      parents: new Map([["unrelated-child", "unrelated-parent"]]),
    });

    const event = admissionEvent([addGenealogy({ from: input, to: a })]);
    await expect(assertInventoryScopedTransformationAdmission({
      event,
      reader: fixture.reader,
    })).resolves.toStrictEqual([{
      identity: inventoryTraceabilityRelationIdentity(InventoryTraceabilityRelationKind.Genealogy, input, a),
      relation: retainedGenealogy({ from: input, to: a, createdByEventId: event.eventId }),
    }]);
    expect(new Set(fixture.parentReads)).toEqual(new Set([input.id]));
    expect(new Set(fixture.childReads)).toEqual(new Set([input.id]));
    expect(fixture.outgoingReads).toEqual(expect.arrayContaining([
      inventoryTraceabilityNodeIdentity(a),
      inventoryTraceabilityNodeIdentity(b),
      inventoryTraceabilityNodeIdentity(c),
    ]));
    expect(fixture.outgoingReads).not.toContain(inventoryTraceabilityNodeIdentity(disjointFrom));
    expect(fixture.outgoingReads).not.toContain(inventoryTraceabilityNodeIdentity(disjointTo));
    expect(fixture.relationReads).not.toContain(
      inventoryTraceabilityRelationIdentity(disjointEdge.kind, disjointEdge.from, disjointEdge.to),
    );
  });
});

/** A complete selected repair plan, either inline or as ordered immutable page references. */
export type InventoryDocumentStateRepairPlan<Roots, Row, Page> = {
  /** Roots selected by the authority head for the entire plan. */
  readonly roots: Roots;
  /** Frozen predecessors on an inline page; paged repairs retain them per page. */
  readonly previousRows?: readonly Row[];
} & (
  | {
      /** Inline rows, including deletion markers. */
      readonly rows: readonly Row[];
      /** An inline plan never selects retained pages. */
      readonly pages?: undefined;
    }
  | {
      /** In-order references bound by the retained immutable manifest. */
      readonly pages: readonly Page[];
      /** A paged plan never includes inline facts. */
      readonly rows?: undefined;
    }
);

/** Apply one selected state plan without collecting all of its repair rows in memory. */
export interface InventoryDocumentStateRepairInput<Roots, Row, Page> {
  /** Revision selected by the observed published head. */
  readonly revision: number;
  /** Exact serialized roots retained with that head. */
  readonly expectedRootsJson: string;
  /** The already selected plan from the host's immutable evidence. */
  readonly plan: InventoryDocumentStateRepairPlan<Roots, Row, Page>;
  /** Verify and load a single immutable page before any effect for that page. */
  readPage(reference: Page): Promise<{
    /** The facts and deletion markers stored in this verified page. */
    readonly rows: readonly Row[];
    /** Frozen before-images for the same verified page. */
    readonly previousRows?: readonly Row[];
  }>;
  /** Persist optional host evidence before overwriting the prior rows. Must be retry safe. */
  beforeApply?(revision: number, pageIndex: number, rows: readonly Row[], previousRows: readonly Row[]): Promise<void>;
  /** Apply exactly the selected rows at the published revision. Must be retry safe. */
  apply(revision: number, roots: Roots, rows: readonly Row[]): Promise<void>;
}

/** Replay the selected plan in order; the caller advances its cursor only after this returns. */
export async function applyInventoryDocumentStatePlan<Roots, Row, Page>({
  revision,
  expectedRootsJson,
  plan,
  readPage,
  beforeApply,
  apply,
}: InventoryDocumentStateRepairInput<Roots, Row, Page>): Promise<void> {
  if (JSON.stringify(plan.roots) !== expectedRootsJson)
    throw new Error('InventoryOnce state plan roots disagree with the published head.');
  if (plan.pages !== undefined) {
    let pageIndex = 0;
    for (const reference of plan.pages) {
      const page = await readPage(reference);
      if (beforeApply) await beforeApply(revision, pageIndex, page.rows, page.previousRows ?? []);
      await apply(revision, plan.roots, page.rows);
      pageIndex += 1;
    }
    return;
  }
  if (beforeApply) await beforeApply(revision, 0, plan.rows, plan.previousRows ?? []);
  await apply(revision, plan.roots, plan.rows);
}

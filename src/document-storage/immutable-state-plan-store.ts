import type {
  InventoryOnceImmutableBlobReference,
  InventoryOnceImmutableBlobStore,
} from './immutable-blob-store.js';
/** Ordered current-state facts and the complete published roots selected for them. */
export interface InventoryOnceStatePlan<Row, Roots> {
  /** Complete committed roots, shared by all plan pages. */
  readonly roots: Roots;
  /** Immutable facts and tombstones in their original order. */
  readonly rows: readonly Row[];
}

/** Keep normal repair pages near one MiB; one wider fact keeps the existing blob limit. */
export const INVENTORY_ONCE_STATE_PLAN_PAGE_TARGET_BYTES = 1024 * 1024;
/** Fixed JSON braces, field name and array brackets before rows and commas are added. */
const EMPTY_PAGE_BYTES = Buffer.byteLength('{"rows":[]}', 'utf8');
const EMPTY_CAPTURED_PAGE_BYTES = Buffer.byteLength('{"rows":[],"previousRows":[]}', 'utf8');
/** Read bounded groups even when thousands of tiny tombstones replace wide original rows. */
const PREDECESSOR_READ_BATCH = 32;

/** One immutable page selected by the published repair manifest. */
export interface InventoryOnceStatePlanPageReference {
  /** Content-addressed page in the same namespace as its manifest. */
  readonly blobId: string;
  /** Separate before-image when one replacement and its predecessor cannot share a target-sized blob. */
  readonly previousBlobId?: string;
  /** Exact number of facts in this page, including tombstones. */
  readonly rowCount: number;
}

/** A bounded slice of the original ordered repair facts. */
export interface InventoryOnceStatePlanPage<Row> {
  /** Original facts without rewriting their payloads, keys or presence flags. */
  readonly rows: readonly Row[];
  /** Absent when no extension reads these before-images. */
  readonly previousRows?: readonly Row[];
}

/** Small immutable repair manifest; its content identity binds every ordered page. */
export interface InventoryOnceStatePlanManifest<Roots> {
  /** Same position and placement roots frozen by the complete state plan. */
  readonly roots: Roots;
  /** Every page, in the original row order, written before this manifest. */
  readonly pages: readonly InventoryOnceStatePlanPageReference[];
  /** All fact families are counted; position and placement roots do not cover them all. */
  readonly rowCount: number;
}

/** Capture only existing predecessors; each map key is its requested replacement row. */
type CapturePrevious<Row> = (rows: readonly Row[]) => Promise<ReadonlyMap<Row, Row>>;

/** Group each replacement and its predecessor together, counting the exact JSON sent to storage. */
export async function* inventoryOnceStatePlanPages<Row>(
  rows: readonly Row[],
  targetBytes: number,
  capturePrevious?: CapturePrevious<Row>,
): AsyncGenerator<{
  /** Ordered replacements and the frozen values they replace. */
  page: InventoryOnceStatePlanPage<Row>;
  /** Actual UTF-8 size of the serialized page. */
  bytes: number;
}> {
  const emptyBytes = capturePrevious ? EMPTY_CAPTURED_PAGE_BYTES : EMPTY_PAGE_BYTES;
  let pageRows: Row[] = [];
  let previousRows: Row[] = [];
  let bytes = emptyBytes;
  const batchSize = capturePrevious ? PREDECESSOR_READ_BATCH : rows.length;
  for (let start = 0; start < rows.length; start += batchSize) {
    const end = Math.min(start + batchSize, rows.length);
    const before = capturePrevious && await capturePrevious(rows.slice(start, end));
    for (let index = start; index < end; index++) {
      const row = rows[index]!;
      const previous = before?.get(row);
      const pairBytes = Buffer.byteLength(JSON.stringify(row)) +
        (previous === undefined ? 0 : Buffer.byteLength(JSON.stringify(previous)));
      let separators = Number(pageRows.length > 0) + Number(previous !== undefined && previousRows.length > 0);
      if (pageRows.length && bytes + separators + pairBytes > targetBytes) {
        yield { page: capturePrevious ? { rows: pageRows, previousRows } : { rows: pageRows }, bytes };
        pageRows = [];
        previousRows = [];
        bytes = emptyBytes;
        separators = 0;
      }
      bytes += pairBytes + separators;
      pageRows.push(row);
      if (previous !== undefined) previousRows.push(previous);
    }
  }
  if (pageRows.length || !rows.length)
    yield { page: capturePrevious ? { rows: pageRows, previousRows } : { rows: pageRows }, bytes };
}

/** Save large repair plans without creating one JSON string for all their facts. */
export class InventoryOnceImmutableStatePlanStore<Row, Roots> {
  /** Existing namespace-isolated blob owner retains its encoding and size checks. */
  constructor(private readonly blobs: InventoryOnceImmutableBlobStore) {}

  /** Write every bounded page before returning the immutable manifest used by the head. */
  async put(
    plan: InventoryOnceStatePlan<Row, Roots>,
    capturePrevious?: CapturePrevious<Row>,
  ): Promise<InventoryOnceImmutableBlobReference & {
    /** The exact single page just persisted, for immediate application by its own writer. */
    readonly inline?: InventoryOnceStatePlan<Row, Roots> & InventoryOnceStatePlanPage<Row>;
  }> {
    /** Capture input membership before any page writer can yield; row values are immutable. */
    const rows = plan.rows.slice();
    /** Retain the original published roots along with the selected row membership. */
    const roots = structuredClone(plan.roots);
    /** Count only facts committed to retained page references. */
    let rowCount = 0;
    /** Page references are appended only after their complete immutable writes succeed. */
    const pages: InventoryOnceStatePlanPageReference[] = [];
    // Never retain a growing list of page bodies or wide before-images for large publications.
    let single: InventoryOnceStatePlanPage<Row> | undefined;
    for await (const { page, bytes } of inventoryOnceStatePlanPages(rows, INVENTORY_ONCE_STATE_PLAN_PAGE_TARGET_BYTES, capturePrevious)) {
      if (!page.rows.length) continue;
      // Two independently valid wide facts need not fit the serializer together.
      if (bytes > INVENTORY_ONCE_STATE_PLAN_PAGE_TARGET_BYTES && page.previousRows?.length) {
        const { blobId: previousBlobId } = await this.blobs.put('published-state-plan-page-v1', { rows: page.previousRows });
        const { blobId } = await this.blobs.put('published-state-plan-page-v1', { rows: page.rows });
        pages.push({ blobId, previousBlobId, rowCount: page.rows.length });
      } else {
        const { blobId } = await this.blobs.put('published-state-plan-page-v1', page);
        pages.push({ blobId, rowCount: page.rows.length });
      }
      single = pages.length === 1 && bytes <= INVENTORY_ONCE_STATE_PLAN_PAGE_TARGET_BYTES ? page : undefined;
      rowCount += page.rows.length;
    }
    const manifest: InventoryOnceStatePlanManifest<Roots> = {
      roots,
      pages,
      rowCount,
    };
    const reference = await this.blobs.put('published-state-plan-v1', manifest);
    return single ? { ...reference, inline: { roots, ...single } } : reference;
  }

  /** Read roots and the complete ordered page list without loading any repair rows. */
  async readManifest(blobId: string): Promise<InventoryOnceStatePlanManifest<Roots>> {
    const manifest = await this.blobs.get<InventoryOnceStatePlanManifest<Roots>>(
      blobId,
      'published-state-plan-v1'
    );
    // The retained total also covers reservation and metadata facts outside the two state roots.
    let rowCount = 0;
    for (const page of manifest.pages) rowCount += page.rowCount;
    if (rowCount !== manifest.rowCount) {
      throw new Error('InventoryOnce state plan manifest row count disagrees with its pages.');
    }
    return manifest;
  }

  /** Verify one immutable page and its retained row count before repair applies its facts. */
  async readPage(
    reference: InventoryOnceStatePlanPageReference
  ): Promise<InventoryOnceStatePlanPage<Row>> {
    const page = await this.blobs.get<InventoryOnceStatePlanPage<Row>>(
      reference.blobId,
      'published-state-plan-page-v1'
    );
    if (page.rows.length !== reference.rowCount) {
      throw new Error('InventoryOnce state plan page row count disagrees with its manifest.');
    }
    if (reference.previousBlobId) {
      const { rows: previousRows } = await this.blobs.get<InventoryOnceStatePlanPage<Row>>(
        reference.previousBlobId, 'published-state-plan-page-v1'
      );
      return { rows: page.rows, previousRows };
    }
    return page;
  }
}

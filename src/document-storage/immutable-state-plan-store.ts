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

/** One immutable page selected by the published repair manifest. */
export interface InventoryOnceStatePlanPageReference {
  /** Content-addressed page in the same namespace as its manifest. */
  readonly blobId: string;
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

/** Save large repair plans without creating one JSON string for all their facts. */
export class InventoryOnceImmutableStatePlanStore<Row, Roots> {
  /** Existing namespace-isolated blob owner retains its encoding and size checks. */
  constructor(private readonly blobs: InventoryOnceImmutableBlobStore) {}

  /** Write every bounded page before returning the immutable manifest used by the head. */
  async put(
    plan: InventoryOnceStatePlan<Row, Roots>,
    capturePrevious?: (rows: readonly Row[]) => Promise<readonly Row[]>,
  ): Promise<InventoryOnceImmutableBlobReference> {
    /** Capture input membership before any page writer can yield; row values are immutable. */
    const rows = plan.rows.slice();
    /** Retain the original published roots along with the selected row membership. */
    const roots = plan.roots;
    /** Count only facts committed to retained page references. */
    let rowCount = 0;
    /** Page references are appended only after their complete immutable writes succeed. */
    const pages: InventoryOnceStatePlanPageReference[] = [];
    /** Only the current page's original row references are buffered here. */
    let pageRows: Row[] = [];
    /** Exact UTF-8 JSON size of this page, including its wrapper and row separators. */
    let pageBytes = EMPTY_PAGE_BYTES;
    for (const row of rows) {
      // Measure one flat fact, including the extra escaping of its payloadJson string.
      const rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8');
      const separatorBytes = pageRows.length === 0 ? 0 : 1;
      if (
        pageRows.length > 0 &&
        pageBytes + separatorBytes + rowBytes > INVENTORY_ONCE_STATE_PLAN_PAGE_TARGET_BYTES
      ) {
        const page = await this.putPage(pageRows, capturePrevious);
        pages.push(page);
        rowCount += page.rowCount;
        pageRows = [];
        pageBytes = EMPTY_PAGE_BYTES;
      }
      // A single wide fact gets its own page; the unchanged blob owner enforces its limit.
      pageBytes += rowBytes + (pageRows.length === 0 ? 0 : 1);
      pageRows.push(row);
    }
    if (pageRows.length > 0) {
      const page = await this.putPage(pageRows, capturePrevious);
      pages.push(page);
      rowCount += page.rowCount;
    }
    const manifest: InventoryOnceStatePlanManifest<Roots> = {
      roots,
      pages,
      rowCount,
    };
    return this.blobs.put('published-state-plan-v1', manifest);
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
    return page;
  }

  /** Freeze one complete page before adding its reference to the future manifest. */
  private async putPage(
    rows: readonly Row[],
    capturePrevious?: (rows: readonly Row[]) => Promise<readonly Row[]>,
  ): Promise<InventoryOnceStatePlanPageReference> {
    const page: InventoryOnceStatePlanPage<Row> = capturePrevious
      ? { rows, previousRows: await capturePrevious(rows) }
      : { rows };
    const reference = await this.blobs.put('published-state-plan-page-v1', page);
    return { blobId: reference.blobId, rowCount: rows.length };
  }
}

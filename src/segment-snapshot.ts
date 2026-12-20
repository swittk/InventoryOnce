import type { InventorySegmentedResult } from "./segmented-state.js";

/** One reader whose publication revision can be rechecked after an indexed read. */
interface InventoryRevisionReader {
  /** Return the revision captured by this reader, or the latest visible revision for a live reader. */
  revision(): InventorySegmentedResult<number>;
}

/** Side-effect-free indexed read over one adapter publication. */
interface InventoryPublishedSegmentRead<Reader extends InventoryRevisionReader, Result> {
  /** Read a fresh segment from the same storage, including after reader replacement. */
  readonly readSegment: () => InventorySegmentedResult<Reader>;
  /** Derive the result from this attempt's reader; may run again if publication races. */
  readonly read: (segment: Reader) => InventorySegmentedResult<Result>;
  /** Segment name for the contention diagnostic. */
  readonly kind: "placement" | "position";
  /** Maximum attempts already chosen by the owning read entry point. */
  readonly maxAttempts: number;
}

/** Confirm this reader and the current reader still belong to the opening revision. */
async function hasSamePublishedRevision<Reader extends InventoryRevisionReader>(
  segment: Reader,
  revision: number,
  readSegment: () => InventorySegmentedResult<Reader>
): Promise<boolean> {
  if (await segment.revision() !== revision) return false;
  // A canonical publication can replace an otherwise unchanged reader object.
  return await (await readSegment()).revision() === revision;
}

/** Publish either a value or the original error only if it came from a stable revision. */
export async function readInventoryPublishedSegment<Reader extends InventoryRevisionReader, Result>({
  readSegment, read, kind, maxAttempts,
}: InventoryPublishedSegmentRead<Reader, Result>): Promise<Result> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const segment = await readSegment();
    const revision = await segment.revision();
    let value: Result;
    try {
      value = await read(segment);
    } catch (error) {
      // Combining valid edges from two publications can look like a cycle.
      // An actual error on a stable publication must still reach the caller.
      if (await hasSamePublishedRevision(segment, revision, readSegment)) throw error;
      continue;
    }
    if (await hasSamePublishedRevision(segment, revision, readSegment)) return value;
  }
  throw new Error("Inventory " + kind + " read could not capture one published revision after " + maxAttempts + " attempts.");
}

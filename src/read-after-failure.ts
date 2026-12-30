/** Run a diagnostic read after a failure, keeping the original failure when that read also fails. */
export async function readAfterInventoryFailure<T>(failure: unknown, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch {
    // A failed check cannot show that a publication moved, or replace the error the caller needs.
    throw failure;
  }
}

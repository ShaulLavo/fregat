/**
 * `promise.finally(cleanup)` for an async cleanup: settles once the cleanup has,
 * with the promise's outcome, unless the cleanup itself fails.
 */
export async function finallyAsync<T>(
  promise: Promise<T>,
  cleanup: () => Promise<unknown>,
): Promise<T> {
  try {
    return await promise
  } finally {
    await cleanup()
  }
}

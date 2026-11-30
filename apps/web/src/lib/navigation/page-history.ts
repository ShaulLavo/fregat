// The picker pushes entries with the current address so the system Back gesture can step through them.
export const PAGE_LOCAL_ENTRY_KEY = 'pageLocalDepth'

export function pageLocalEntryDepth(state: unknown): number | null {
  if (typeof state !== 'object' || state === null || !(PAGE_LOCAL_ENTRY_KEY in state)) return null
  const depth = state[PAGE_LOCAL_ENTRY_KEY]
  return typeof depth === 'number' ? depth : null
}

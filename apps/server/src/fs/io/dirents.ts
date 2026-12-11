// Sorts `dirents` in place and returns it; callers own the fresh `readdir` array.
export function sortedDirents<T extends { name: string }>(dirents: T[]) {
  dirents.sort((left, right) => left.name.localeCompare(right.name))
  return dirents
}

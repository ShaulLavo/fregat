import type { EditorScrollPosition } from '@singapore-editor/dom'

export function scrollPositionsEqual(
  current: EditorScrollPosition | undefined,
  next: EditorScrollPosition,
) {
  return current !== undefined && current.left === next.left && current.top === next.top
}

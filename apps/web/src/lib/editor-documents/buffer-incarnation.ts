import type { EditorTextBuffer } from '@singapore-editor/core/document'

const bufferIncarnations = new WeakMap<EditorTextBuffer, string>()
let nextBufferIncarnation = 1

export function editorBufferIncarnation(buffer: EditorTextBuffer): string {
  const existing = bufferIncarnations.get(buffer)
  if (existing) return existing

  const incarnation = `buf:${nextBufferIncarnation}`
  nextBufferIncarnation += 1
  bufferIncarnations.set(buffer, incarnation)
  return incarnation
}

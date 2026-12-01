import type { SourceLines } from '../utils/semantic-ir'

export type MarkdownCodeBlockProps = {
  readonly code: string
  /** The fence has not closed yet; its last line may still be mid-token. */
  readonly incomplete: boolean
  readonly language: string
  /** Everything after the language on the fence line, e.g. `title="src/foo.ts"`. */
  readonly meta: string | undefined
  readonly sourceLines?: SourceLines
}

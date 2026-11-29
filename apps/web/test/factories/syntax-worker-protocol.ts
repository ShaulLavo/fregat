import type { TextEdit } from '@singapore-editor/core/document'
import type {
  DocumentWorkerPoint,
  DocumentWorkerReadReference,
  DocumentWorkerSourceCommand,
  DocumentWorkerSourceResult,
} from '@singapore-editor/core/internal/document-worker'
import type { VscodeThemeRegistration } from '@singapore-editor/core/rendering'
import type { TreeSitterWorkerOwner } from '@singapore-editor/tree-sitter'

// The owners expose these payload-bearing methods through symbol keys in their public declarations.
type TreeSitterBackend = ReturnType<
  Extract<
    TreeSitterWorkerOwner[keyof TreeSitterWorkerOwner],
    () => { parse: (...args: never[]) => unknown }
  >
>
type TreeSitterParsePayload = Parameters<TreeSitterBackend['parse']>[0]
type TreeSitterEditPayload = Parameters<TreeSitterBackend['edit']>[0]
type TreeSitterRangePayload = Parameters<NonNullable<TreeSitterBackend['queryRange']>>[0]
type TreeSitterResult =
  | Awaited<ReturnType<TreeSitterBackend['parse']>>
  | Awaited<ReturnType<NonNullable<TreeSitterBackend['queryRange']>>>

type HighlightOpenPayload = {
  readonly type: 'highlightOpen'
  readonly source: DocumentWorkerReadReference
  readonly documentId: string
  readonly runtimeSessionId: string
  readonly languageId: string
  readonly themeRevision: string
  readonly themeRegistration: VscodeThemeRegistration
  readonly maxLineLength: number
}

type HighlightEditPayload = {
  readonly type: 'highlightEdit'
  readonly source: DocumentWorkerReadReference
  readonly previousPoint: DocumentWorkerPoint
  readonly documentId: string
  readonly runtimeSessionId: string
  readonly languageId: string
  readonly themeRevision: string
  readonly themeRegistration: VscodeThemeRegistration
  readonly edits: readonly TextEdit[]
}

type HighlightThemePayload = {
  readonly type: 'highlightTheme' | 'highlightRecolor'
  readonly runtimeSessionId?: string
  readonly themeRevision: string
  readonly themeRegistration: VscodeThemeRegistration
}

type SourcePayload = {
  readonly type: 'source'
  readonly command: DocumentWorkerSourceCommand
}

type DisposeDocumentPayload = {
  readonly type: 'disposeDocument'
  readonly runtimeSessionId: string
}

type TreeSitterWirePayload<Payload, Type extends string> = Payload & {
  readonly type: Type
  readonly generation: number
  readonly cancellationBuffer?: SharedArrayBuffer
}

export type TreeSitterFixturePayload =
  | SourcePayload
  | DisposeDocumentPayload
  | TreeSitterWirePayload<TreeSitterParsePayload, 'parse'>
  | TreeSitterWirePayload<TreeSitterEditPayload, 'edit'>
  | TreeSitterWirePayload<TreeSitterRangePayload, 'queryRange'>

export type TreeSitterFixtureResponse =
  | {
      readonly id: number
      readonly ok: true
      readonly result?: DocumentWorkerSourceResult | TreeSitterResult
    }
  | { readonly id: number; readonly ok: false; readonly error: string }

export type SyntaxWorkerRequest = {
  readonly id: number
  readonly payload:
    | TreeSitterFixturePayload
    | HighlightOpenPayload
    | HighlightEditPayload
    | HighlightThemePayload
}

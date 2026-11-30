import type { BrowserTextMetrics } from '@singapore-editor/core'
import type { CSSProperties } from 'react'

export const EXCERPT_EDITOR_FONT_SIZE = 12
export const EXCERPT_EDITOR_LINE_HEIGHT = 22
const EXCERPT_EDITOR_CHARACTER_WIDTH = 8
export const SEARCH_RESULT_FILE_EDITOR_ROW_GAP = 6
export const SEARCH_RESULT_VIRTUAL_FALLBACK_COUNT = 8
export const SEARCH_RESULT_VIRTUAL_BASE_MIN_OVERSCAN = 640
export const SEARCH_RESULT_VIRTUAL_BASE_OVERSCAN_RATIO = 1
export const SEARCH_RESULT_VIRTUAL_FAST_MIN_OVERSCAN = 1_100
export const SEARCH_RESULT_VIRTUAL_FAST_OVERSCAN_RATIO = 1.4
export const SEARCH_RESULT_VIRTUAL_FLING_MIN_OVERSCAN = 1_800
export const SEARCH_RESULT_VIRTUAL_FLING_OVERSCAN_RATIO = 2.1
export const SEARCH_RESULT_VIRTUAL_FAST_SCROLL_PX_PER_MS = 1.2
export const SEARCH_RESULT_VIRTUAL_FLING_SCROLL_PX_PER_MS = 4
export const SEARCH_RESULT_VIRTUAL_OVERSCAN_IDLE_DELAY_MS = 180
export const SEARCH_RESULT_FILE_EDITOR_FULL_RENDER_LINE_LIMIT = 16
export const SEARCH_RESULT_FILE_EDITOR_LINE_OVERSCAN = 560
export const SEARCH_RESULT_VIRTUAL_PADDING = 12
export const SEARCH_RESULT_VIRTUAL_ROW_OFFSET = 6
export const FILE_RESULTS_EDITOR_MIN_HEIGHT = 28
export const FILE_RESULTS_ROW_VERTICAL_PADDING = 8

// A parked editor keeps its DOM and layout for the next file; zero height at the top adds no overflow.
export const SEARCH_RESULT_FILE_EDITOR_POOL_HIDDEN_STYLE = {
  contentVisibility: 'hidden',
  height: 0,
  pointerEvents: 'none',
  transform: 'translateY(0)',
} satisfies CSSProperties

export const SEARCH_RESULT_CURSOR_LINE_HIGHLIGHT = {
  gutterBackground: false,
  gutterNumber: false,
  rowBackground: false,
} as const
export const SEARCH_RESULT_FILE_EDITOR_TEXT_METRICS = {
  characterWidth: EXCERPT_EDITOR_CHARACTER_WIDTH,
  rowHeight: EXCERPT_EDITOR_LINE_HEIGHT,
} satisfies BrowserTextMetrics
export const SEARCH_RESULT_FILE_DOCUMENT_ID_PREFIX = 'search-result-file:'

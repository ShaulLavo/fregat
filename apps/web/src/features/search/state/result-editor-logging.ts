import { createEditorLoggingPlugin, type EditorLogEvent } from '@singapore-editor/core/logging'
import { log } from '@/lib/client-logging/client-logging'

export const searchResultEditorLoggingPlugin = createEditorLoggingPlugin(
  logSearchResultEditorEvent,
  {
    name: 'platform.search-result-editor-logging',
  },
)

function logSearchResultEditorEvent(event: EditorLogEvent): void {
  if (event.level !== 'warn' && event.level !== 'error') return

  log[event.level]({
    ...event,
    area: 'editor',
    surface: 'search-result',
  })
}

import type { EditorToken } from '@singapore-editor/core/syntax'
import { createHighlightingService, highlightLines } from '@singapore-editor/highlighting'
import { languageIdForFilePath } from '@workspace/client-core/files/language'
import { loadVscodeThemeRegistration } from '@workspace/client-core/themes/registration'

type ViewerToken = {
  readonly content: string
  readonly color?: string
}

export type ViewerTokens = readonly (readonly ViewerToken[])[]

export function createViewerSyntax() {
  let maxTokenizationLineLength = 20_000
  const service = createHighlightingService({
    maxTokenizationLineLength: () => maxTokenizationLineLength,
  })
  const themes = new Map<'dark' | 'light', ReturnType<typeof loadVscodeThemeRegistration>>()
  let disposed = false

  function loadTheme(appearance: 'dark' | 'light') {
    const existing = themes.get(appearance)
    if (existing) return existing
    const loaded = loadVscodeThemeRegistration(`${appearance}-plus`)
    themes.set(appearance, loaded)
    return loaded
  }

  return {
    async tokenize(
      path: string,
      content: string,
      appearance: 'dark' | 'light',
      maxLineLength: number,
    ): Promise<ViewerTokens> {
      const language = languageIdForFilePath(path)
      if (!language || !service.grammarFor(language) || disposed) return plainLines(content)
      const registration = await loadTheme(appearance)
      if (disposed) return []
      maxTokenizationLineLength = maxLineLength
      try {
        const result = await service.highlight(content, {
          language,
          theme: {
            format: 'vscode',
            definition: { ...registration, name: `${appearance}-plus`, type: appearance },
          },
        })
        if (disposed) return []
        return highlightedLines(content, result.tokens)
      } catch (error) {
        if (disposed) return []
        throw error
      }
    },
    dispose() {
      disposed = true
      void service.dispose()
    },
  }
}

function plainLines(content: string): ViewerTokens {
  return content.split('\n').map((text) => [{ content: text }])
}

function highlightedLines(content: string, tokens: readonly Readonly<EditorToken>[]): ViewerTokens {
  return highlightLines(content, tokens).map((line) =>
    line.map((segment) =>
      segment.style?.color
        ? { content: segment.text, color: segment.style.color }
        : { content: segment.text },
    ),
  )
}

import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { useDiagramTheme } from '@/features/chat/hooks/use-diagram-theme'
import type { MermaidRenderer } from '@/features/chat/state/markdown/mermaid'
import { CopyButton } from '@/components/copy-button'
import { useSettingValue } from '@/hooks/use-setting-value'
import { mountDiagram } from '@/features/chat/state/markdown/diagram-display'

type DiagramState = {
  readonly chart: string
  readonly error: string | null
  readonly svg: string | null
}

/**
 * A settled mermaid fence as a diagram. The source stays visible until the
 * SVG is in, and stays as the fallback when the graph does not parse.
 */
export function AssistantMarkdownMermaid({
  chart,
  mermaid,
}: {
  readonly chart: string
  readonly mermaid: MermaidRenderer
}) {
  const theme = useDiagramTheme()
  const fontWaitMs = useSettingValue('chat.diagramFontWaitMs')
  const diagram = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<DiagramState | null>(null)
  const current = state?.chart === chart ? state : null

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    mermaid.render(chart, theme, { fontWaitMs, signal }).then(
      (svg) => {
        if (!signal.aborted) setState({ chart, error: null, svg })
      },
      (error: unknown) => {
        if (signal.aborted) return

        const message = error instanceof Error ? error.message : String(error)
        setState({ chart, error: message, svg: null })
      },
    )
    return () => controller.abort()
  }, [chart, theme, mermaid, fontWaitMs])

  useLayoutEffect(() => {
    if (diagram.current && current?.svg) mountDiagram(diagram.current, current.svg)
  }, [current?.svg])

  return (
    <div
      className='my-4 flex w-full min-w-0 flex-col gap-2 rounded-lg p-2'
      data-language='mermaid'
      data-markdown='mermaid-block'
    >
      <div
        className='text-muted-foreground flex h-8 items-center justify-between gap-2 text-xs select-none'
        data-markdown-copy=''
      >
        <span className='truncate pl-1 font-mono'>mermaid</span>
        <span aria-label='Diagram actions' className='flex items-center gap-0.5' role='toolbar'>
          <CopyButton label='diagram source' text={chart} />
        </span>
      </div>
      {current?.svg ? (
        <div
          aria-label='Mermaid diagram'
          className='overflow-x-auto p-2'
          ref={diagram}
          role='img'
        />
      ) : (
        <pre className='overflow-x-auto bg-transparent p-2 text-xs leading-5'>
          <code className='font-mono'>{chart}</code>
        </pre>
      )}
      {current?.error ? (
        <p className='text-destructive text-2xs px-2 pb-1 font-mono'>{current.error}</p>
      ) : null}
    </div>
  )
}

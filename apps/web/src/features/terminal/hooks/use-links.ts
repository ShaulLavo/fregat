import { useQueryClient } from '@tanstack/react-query'
import type { Terminal } from 'ghostty-webgpu'
import { useEffect, useEffectEvent } from 'react'

import { useOpenFileReference } from '@/features/chat/hooks/timeline/use-open-file-reference'
import { readTerminalPathLinks, type TerminalPathLink } from '@/features/terminal/utils/links'
import { terminalQueryKeys } from '@/features/terminal/utils/query-keys'
import type { Client } from '@/lib/environments/client'
import { reportError } from '@/lib/error-feedback/client-error-feedback'
import { toClientError } from '@/lib/errors/client-error-taxonomy'
import { log } from '@/lib/client-logging/client-logging'
import { clientLogContext } from '@/lib/environments/log-context'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import { isFileEntry } from '@/lib/files/file-system-types'
import { createRpcError } from '@/lib/errors/structured-errors'

const STAT_TIMEOUT_MS = 2000

export function useTerminalLinks(
  terminal: Pick<Terminal, 'registerLinkProvider'> | null,
  rootPath: string,
) {
  const { openResolvedFileReference } = useOpenFileReference()
  const queryClient = useQueryClient()
  const client = clientForQueryClient(queryClient)

  const openResolvedLink = useEffectEvent((link: TerminalPathLink, path: string) => {
    openResolvedFileReference({ column: link.column, line: link.line, path })
  })

  useEffect(() => {
    if (!terminal) return
    let currentIntent: symbol | undefined
    let disposed = false

    async function activate(link: TerminalPathLink) {
      if (disposed) return
      const intent = Symbol()
      currentIntent = intent
      try {
        const target = await queryClient.query({
          queryKey: terminalQueryKeys.link(link.target),
          retry: false,
          staleTime: 0,
          queryFn: ({ signal }) => statTerminalPath(client, link.target, signal),
        })
        if (disposed || intent !== currentIntent) return
        const isFile = isFileEntry(target)
        log.info({
          ...clientLogContext(client),
          action: 'terminal.link.open',
          area: 'terminal',
          column: link.column,
          isFile,
          line: link.line,
          path: target.path,
          rootPath,
        })
        if (isFile) openResolvedLink(link, target.path)
        else
          reportError({ category: 'not_a_file', message: 'Choose a file to open in the editor.' })
      } catch (error) {
        if (!disposed && intent === currentIntent) reportError(toClientError(error))
      }
    }

    const registration = terminal.registerLinkProvider({
      provideLinks(_row, _rowIndex, context) {
        if (!context) return undefined
        const links = readTerminalPathLinks(context.logicalLine)
        if (links.length === 0) return undefined
        return links.map((link) => ({
          activate: () => activate(link),
          range: link.range,
          text: link.text,
        }))
      },
    })

    return () => {
      disposed = true
      registration.dispose()
    }
  }, [client, queryClient, rootPath, terminal])
}

async function statTerminalPath(
  client: Client,
  target: TerminalPathLink['target'],
  signal: AbortSignal,
) {
  const response = await client.fs['stat-local'].get({
    query: target,
    fetch: { signal: AbortSignal.any([signal, AbortSignal.timeout(STAT_TIMEOUT_MS)]) },
  })
  if (response.error) throw createRpcError(response.error)
  return response.data
}

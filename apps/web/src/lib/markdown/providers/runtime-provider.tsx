import { useQuery } from '@tanstack/react-query'
import { MarkdownSessionContext } from '@workspace/markdown/providers/session-context'
import { Spinner } from '@workspace/ui/components/spinner'
import { use, type ReactNode } from 'react'

import { ModuleLoadError } from '@/components/feedback/module-load-error'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'

import { markdownRuntimeQueryOptions } from '../state/runtime'

export function MarkdownRuntimeProvider({
  children,
  fallback,
  label = 'Markdown renderer',
}: {
  readonly children: ReactNode
  readonly fallback: ReactNode
  readonly label?: string
}) {
  const override = use(MarkdownSessionContext)
  const query = useQuery(
    { ...markdownRuntimeQueryOptions(), enabled: override === null },
    resourceQueryClient,
  )
  if (override) return children
  if (query.isPending)
    return (
      <>
        {fallback}
        <Spinner size='sm' label={`Loading ${label}`} />
      </>
    )
  if (query.isError)
    return (
      <>
        {fallback}
        <ModuleLoadError label={label} onRetry={() => void query.refetch()} />
      </>
    )

  return (
    <MarkdownSessionContext value={query.data.createSession}>{children}</MarkdownSessionContext>
  )
}

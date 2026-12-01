import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query'
import type { MarkdownSessionFactory } from '@workspace/markdown/utils/session'

import { runMutation } from '@/lib/requests/mutations/run'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'

import { markdownRuntimeError } from '../utils/errors'
import { markdownMutationKeys } from '../utils/mutation-keys'
import { markdownQueryKeys } from '../utils/query-keys'

export type MarkdownRuntime = {
  readonly createSession: MarkdownSessionFactory
}

export function markdownRuntimeQueryOptions(client: QueryClient = resourceQueryClient) {
  const load = mutationOptions({
    mutationKey: markdownMutationKeys.runtime,
    scope: { id: 'markdown.runtime' },
    networkMode: 'always',
    retry: false,
    mutationFn: async (): Promise<MarkdownRuntime> => {
      const cached = client.getQueryData<MarkdownRuntime>(markdownQueryKeys.runtime)
      if (cached) return cached
      return initializeMarkdownRuntime()
    },
    onSuccess: (runtime) => {
      client.setQueryData(markdownQueryKeys.runtime, runtime)
    },
  })
  return queryOptions({
    queryKey: markdownQueryKeys.runtime,
    staleTime: 'static',
    gcTime: Infinity,
    structuralSharing: false,
    networkMode: 'always',
    retry: false,
    retryOnMount: false,
    queryFn: () => runMutation(client, load, undefined),
  })
}

async function initializeMarkdownRuntime(): Promise<MarkdownRuntime> {
  try {
    const [session, parser, runtime] = await Promise.all([
      import('@workspace/markdown/utils/session'),
      import('@workspace/markdown/utils/tree-sitter-session'),
      import('@workspace/markdown/utils/tree-sitter-runtime'),
    ])
    const { treeSitterMarkdownAssets: assets } = runtime
    await parser.initializeTreeSitterMarkdown({
      parser: { locateFile: () => assets.parser },
      grammar: assets.grammar,
      math: true,
      mathGrammar: assets.mathGrammar,
      resolver: assets.resolver,
    })
    return { createSession: session.createMarkdownSession }
  } catch (cause) {
    throw markdownRuntimeError(cause)
  }
}

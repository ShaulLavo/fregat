import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query'
import type { MarkdownSessionFactory } from '@workspace/markdown/utils/session'

import { chatMutationKeys } from '@/features/chat/utils/mutation-keys'
import { chatMarkdownQueryKeys } from '@/features/chat/utils/query-keys'
import { markdownRuntimeError } from '@/features/chat/utils/module-errors'
import { runMutation } from '@/lib/requests/mutations/run'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'

type MarkdownRuntime = { readonly createSession: MarkdownSessionFactory }

export function chatMarkdownQueryOptions(client: QueryClient = resourceQueryClient) {
  const load = mutationOptions({
    mutationKey: chatMutationKeys.markdownRuntime,
    scope: { id: 'chat.markdown-runtime' },
    networkMode: 'always',
    retry: false,
    mutationFn: async (): Promise<MarkdownRuntime> => {
      const cached = client.getQueryData<MarkdownRuntime>(chatMarkdownQueryKeys.runtime)
      if (cached) return cached
      return initializeMarkdown()
    },
    onSuccess: (runtime) => {
      client.setQueryData(chatMarkdownQueryKeys.runtime, runtime)
    },
  })
  return queryOptions({
    queryKey: chatMarkdownQueryKeys.runtime,
    staleTime: 'static',
    gcTime: Infinity,
    structuralSharing: false,
    networkMode: 'always',
    retry: false,
    retryOnMount: false,
    queryFn: () => runMutation(client, load, undefined),
  })
}

async function initializeMarkdown(): Promise<MarkdownRuntime> {
  try {
    const [candidate, runtime] = await Promise.all([
      import('@workspace/markdown/utils/tree-sitter-session'),
      import('@workspace/markdown/utils/tree-sitter-runtime'),
    ])
    const { treeSitterMarkdownAssets: assets } = runtime
    await candidate.initializeTreeSitterMarkdown({
      parser: { locateFile: () => assets.parser },
      grammar: assets.grammar,
      chatGrammar: assets.chatGrammar,
      resolver: assets.resolver,
    })
    return { createSession: candidate.createTreeSitterMarkdownSession }
  } catch (cause) {
    throw markdownRuntimeError(cause)
  }
}

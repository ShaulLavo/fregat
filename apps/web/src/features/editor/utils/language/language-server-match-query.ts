import {
  LSP_FEATURE_IDS,
  type LspFeatureId,
  type LspMatch as LanguageServerMatch,
} from '@workspace/contracts'
import type { QueryClient } from '@tanstack/react-query'
import { clientForQueryClient } from '@/lib/environments/state/query-clients'
import {
  editorQueryKeys,
  type LanguageServerMatchConfigurationSnapshot,
} from '@/features/editor/utils/query-keys'
import { createRpcError } from '@/lib/errors/structured-errors'

const LANGUAGE_SERVER_MATCH_STALE_MS = 30_000

export function languageServerMatchQueryOptions(
  rootPath: string,
  matchPath: string,
  snapshot: LanguageServerMatchConfigurationSnapshot,
) {
  return {
    queryFn: async ({
      signal,
      client,
    }: {
      readonly signal: AbortSignal
      readonly client: QueryClient
    }) => {
      const response = await clientForQueryClient(client).lsp.match.get({
        query: { path: matchPath, root: rootPath },
        fetch: { signal },
      })
      if (response.error) throw createRpcError(response.error)

      return languageServerMatches(response.data)
    },
    queryKey: editorQueryKeys.languageServerMatches(rootPath, matchPath, snapshot),
    staleTime: LANGUAGE_SERVER_MATCH_STALE_MS,
  }
}

export function languageServerMatches(value: unknown): readonly LanguageServerMatch[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const match = languageServerMatch(item)
    return match ? [match] : []
  })
}

function languageServerMatch(value: unknown): LanguageServerMatch | null {
  if (!value || typeof value !== 'object') return null

  const match = value as Record<string, unknown>
  if (typeof match.root !== 'string') return null
  if (typeof match.serverId !== 'string') return null
  const features = languageServerFeatures(match.features)
  if (!features) return null

  return { root: match.root, serverId: match.serverId, features }
}

function languageServerFeatures(value: unknown): LanguageServerMatch['features'] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null

  const features: Partial<Record<LspFeatureId, number>> = {}
  for (const [feature, rank] of Object.entries(value)) {
    if (!LSP_FEATURE_IDS.includes(feature as LspFeatureId)) return null
    if (typeof rank !== 'number' || !Number.isInteger(rank) || rank < 0) return null
    features[feature as LspFeatureId] = rank
  }

  return features
}

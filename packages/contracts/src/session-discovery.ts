import type { ProviderInstanceId } from './chat-ids'
import type { errorSummary } from './error-fields'

export type DiscoveryFailureContext = { providerInstanceId: ProviderInstanceId } & (
  | { stage: 'provider-scan'; rootCount: number }
  | {
      stage: 'reconciliation'
      cwd: string | null
      sessionId: string
    }
)

export type DiscoveryErrorSummary = ReturnType<typeof errorSummary>

export type DiscoveryResponseError = DiscoveryErrorSummary & {
  cause?: DiscoveryErrorSummary
}

export type DiscoveryScanResult = {
  scanned: number
  imported: number
  refreshed: number
  messages: number
  skipped: Record<string, number>
  failures: (DiscoveryFailureContext & { error: DiscoveryResponseError })[]
}

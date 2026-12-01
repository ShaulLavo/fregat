import { treaty } from '@elysia/eden'
import type { PlatformTransportRoutes } from '@workspace/contracts/transport'
import type { Elysia } from 'elysia'

export type TransportApp = Elysia<
  '',
  { decorator: {}; store: {}; derive: {}; resolve: {} },
  { typebox: {}; error: {} },
  { schema: {}; standaloneSchema: {}; macro: {}; macroFn: {}; parser: {}; response: {} },
  PlatformTransportRoutes
>

export type Client = ReturnType<typeof treaty<TransportApp>>

export type EnvironmentClientOptions = {
  readonly origin: string
  readonly headers?: () => Record<string, string>
  readonly fetcher?: typeof fetch
}

export function createEnvironmentClient({
  origin,
  headers,
  fetcher,
}: EnvironmentClientOptions): Client {
  // Settings and identifiers can contain date-shaped strings that must stay literal.
  return treaty<TransportApp>(canonicalServerOrigin(origin), { headers, fetcher, parseDate: false })
}

export function canonicalServerOrigin(origin: string): string {
  const url = new URL(origin)
  return `${url.origin}${url.pathname.replace(/\/+$/u, '')}`
}

import {
  logEventQuerySchema,
  logHistoryQuerySchema,
  logLiveQuerySchema,
} from '@workspace/contracts/transport'
import { Elysia, status } from 'elysia'

import { recordClientLog } from './client-ingest'
import { LogReaderService } from './log-reader'
import { sseResponse, toSse } from '../sse'

export function observabilityRoutes(options: { logs?: LogReaderService } = {}) {
  const logs = options.logs ?? new LogReaderService()

  return new Elysia({ name: 'observability-routes' }).group('/_log', (app) =>
    app
      .post('/ingest', ({ body, request }) => {
        const result = recordClientLog(body, request)
        if (result.ok) return status(204, undefined)

        return status(400, routeErrorMessage(result.message))
      })
      .group('/dashboard', (dashboard) =>
        dashboard
          .get(
            '/history',
            ({ query, request }) => logs.history({ ...query, signal: request.signal }),
            {
              query: logHistoryQuerySchema,
            },
          )
          .get(
            '/event',
            async ({ query }) => {
              const result = await logs.event(query.id, query)
              if (result) return result

              return status(404, routeErrorMessage('Log event not found.'))
            },
            {
              query: logEventQuerySchema,
            },
          )
          .get(
            '/live',
            ({ query, request }) =>
              sseResponse(
                (signal) =>
                  toSse(logs.live({ ...query, signal }), {
                    event: (item) => item.kind,
                  }),
                request.signal,
              ),
            {
              query: logLiveQuerySchema,
            },
          ),
      ),
  )
}

function routeErrorMessage(message: string): { error: { message: string } } {
  return { error: { message } }
}

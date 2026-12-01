import {
  logEventQuerySchema,
  logHistoryQuerySchema,
  logLiveQuerySchema,
} from '@workspace/contracts/transport'
import { Elysia } from 'elysia'

import { recordClientLog } from './client-ingest'
import { LogReaderService } from './log-reader'
import { sseResponse, toSse } from '../sse'

export function observabilityRoutes(options: { logs?: LogReaderService } = {}) {
  const logs = options.logs ?? new LogReaderService()

  return new Elysia({ name: 'observability-routes' }).group('/_log', (app) =>
    app
      .post('/ingest', ({ body, request, set }) => {
        const result = recordClientLog(body, request)
        if (result.ok) {
          set.status = 204
          return null
        }

        set.status = 400
        return { error: { message: result.message } }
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
            async ({ query, set }) => {
              const result = await logs.event(query.id, query)
              if (result) return result

              set.status = 404
              return { error: { message: 'Log event not found.' } }
            },
            {
              query: logEventQuerySchema,
            },
          )
          .get(
            '/live',
            ({ query, request }) =>
              sseResponse(
                toSse(logs.live({ ...query, signal: request.signal }), {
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

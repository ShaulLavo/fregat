import { systemIdentityQuerySchema } from '@workspace/contracts/transport'
import { Elysia } from 'elysia'
import { IDENTITY_PROOF_HEADER } from './identity-key'
import type { SystemService } from './service'

export function systemRoutes(system: SystemService) {
  return new Elysia({ name: 'system-routes' })
    .get(
      '/system/identity',
      ({ request, server, query, set }) => {
        system.requireLocal(request, server)
        const proof = query.challenge ? system.proof(query.challenge) : null
        if (proof) set.headers[IDENTITY_PROOF_HEADER] = proof
        return system.identity()
      },
      { query: systemIdentityQuerySchema },
    )
    .get('/system/capabilities', ({ request, server }) => system.capabilities(request, server))
}

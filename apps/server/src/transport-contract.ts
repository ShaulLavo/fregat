import type { PlatformTransportRoutes } from '@workspace/contracts/transport'
import type { App } from './app'

type IsAny<T> = 0 extends 1 & T ? true : false
type IsEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

type EndpointShape = {
  body: unknown
  params: unknown
  query: unknown
  headers: unknown
  response: Record<number, unknown>
}

type NormalizeRecord<T> = { [K in keyof T]: T[K] }

type ResponseMatches<ServerResponse, ContractResponse> = [
  Exclude<keyof ServerResponse, keyof ContractResponse>,
] extends [never]
  ? [Exclude<keyof ContractResponse, keyof ServerResponse>] extends [never]
    ? {
        [Status in keyof ContractResponse & keyof ServerResponse]: [
          ServerResponse[Status],
        ] extends [ContractResponse[Status]]
          ? [ContractResponse[Status]] extends [ServerResponse[Status]]
            ? true
            : {
                readonly mismatch: 'response-wider-in-contract'
                readonly status: Status
                readonly server: ServerResponse[Status]
                readonly contract: ContractResponse[Status]
              }
          : {
              readonly mismatch: 'response-incompatible'
              readonly status: Status
              readonly server: ServerResponse[Status]
              readonly contract: ContractResponse[Status]
            }
      }[keyof ContractResponse & keyof ServerResponse]
    : {
        readonly mismatch: 'missing-status-on-server'
        readonly missing: Exclude<keyof ContractResponse, keyof ServerResponse>
      }
  : {
      readonly mismatch: 'extra-status-on-server'
      readonly extra: Exclude<keyof ServerResponse, keyof ContractResponse>
    }

type FieldMatches<Name extends string, ServerField, ContractField> =
  IsAny<ServerField> extends true
    ? { readonly mismatch: 'any-field'; readonly field: Name }
    : [ServerField] extends [ContractField]
      ? [ContractField] extends [ServerField]
        ? true
        : {
            readonly mismatch: 'field-mismatch'
            readonly field: Name
            readonly server: ServerField
            readonly contract: ContractField
          }
      : {
          readonly mismatch: 'field-mismatch'
          readonly field: Name
          readonly server: ServerField
          readonly contract: ContractField
        }

type EndpointIssues<Server extends EndpointShape, Contract extends EndpointShape> = Exclude<
  | FieldMatches<'body', Server['body'], Contract['body']>
  | FieldMatches<'params', NormalizeRecord<Server['params']>, NormalizeRecord<Contract['params']>>
  | FieldMatches<'query', Server['query'], Contract['query']>
  | FieldMatches<'headers', Server['headers'], Contract['headers']>
  | ResponseMatches<Server['response'], Contract['response']>,
  true
>

type EndpointMatches<Server, Contract> = Server extends EndpointShape
  ? Contract extends EndpointShape
    ? [EndpointIssues<Server, Contract>] extends [never]
      ? true
      : EndpointIssues<Server, Contract>
    : { readonly mismatch: 'expected-subtree-got-endpoint'; readonly server: Server }
  : Contract extends EndpointShape
    ? { readonly mismatch: 'expected-endpoint-got-subtree'; readonly contract: Contract }
    : RouteTreeMatches<Server, Contract>

type RouteTreeMatches<Server, Contract> = [Exclude<keyof Server, keyof Contract>] extends [never]
  ? [Exclude<keyof Contract, keyof Server>] extends [never]
    ? {
        [Segment in keyof Contract & keyof Server]: EndpointMatches<
          Server[Segment],
          Contract[Segment]
        > extends true
          ? true
          : {
              readonly segment: Segment
              readonly issue: EndpointMatches<Server[Segment], Contract[Segment]>
            }
      }[keyof Contract & keyof Server]
    : {
        readonly mismatch: 'missing-route-on-server'
        readonly missing: Exclude<keyof Contract, keyof Server>
      }
  : {
      readonly mismatch: 'extra-route-on-server'
      readonly extra: Exclude<keyof Server, keyof Contract>
    }

type ServerTransportAudit = Exclude<RouteTreeMatches<App['~Routes'], PlatformTransportRoutes>, true>

/**
 * Compile-time proof that `App['~Routes']` matches `PlatformTransportRoutes`
 * bidirectionally across every path, HTTP/WS method, input schema, status code,
 * and response payload.
 */
export type AssertServerMatchesTransportContract =
  IsEqual<ServerTransportAudit, never> extends true ? true : ServerTransportAudit

export const SERVER_MATCHES_TRANSPORT_CONTRACT: AssertServerMatchesTransportContract = true

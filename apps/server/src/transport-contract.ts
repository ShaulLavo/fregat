import type { PlatformTransportRoutes } from '@workspace/contracts/transport'
import type { App } from './app'

type IsAny<T> = 0 extends 1 & T ? true : false
type IsEqual<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

type AnyFreeLeaf =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | ((...args: never[]) => unknown)
  | Date
  | RegExp
  | Response
  | Request
  | Headers
  | Blob
  | File
  | ArrayBuffer
  | ArrayBufferView
  | URL
  | URLSearchParams

type Atomic =
  | AnyFreeLeaf
  | Error
  | ReadableStream<unknown>
  | WritableStream<unknown>
  | Map<unknown, unknown>
  | Set<unknown>
  | Promise<unknown>

type TupleContainsAny<
  T extends readonly unknown[],
  Depth extends readonly unknown[],
> = T extends readonly []
  ? false
  : T extends readonly [infer Head, ...infer Tail]
    ? ContainsAny<Head, readonly [...Depth, unknown]> | TupleContainsAny<Tail, Depth>
    : T extends readonly [...infer Init, infer Last]
      ? TupleContainsAny<Init, Depth> | ContainsAny<Last, readonly [...Depth, unknown]>
      : number extends T['length']
        ? T extends readonly (infer Item)[]
          ? ContainsAny<Item, readonly [...Depth, unknown]>
          : false
        : T extends readonly [(infer Head)?, ...infer Tail]
          ? ContainsAny<Head, readonly [...Depth, unknown]> | TupleContainsAny<Tail, Depth>
          : false

type ContainsAny<T, Depth extends readonly unknown[] = []> =
  IsAny<T> extends true
    ? true
    : Depth['length'] extends 16
      ? false
      : T extends AnyFreeLeaf
        ? false
        : T extends readonly unknown[]
          ? TupleContainsAny<T, Depth>
          : T extends ReadonlyMap<infer Key, infer Value>
            ?
                | ContainsAny<Key, readonly [...Depth, unknown]>
                | ContainsAny<Value, readonly [...Depth, unknown]>
            : T extends ReadonlySet<infer Item>
              ? ContainsAny<Item, readonly [...Depth, unknown]>
              : T extends ReadableStream<infer Chunk>
                ? ContainsAny<Chunk, readonly [...Depth, unknown]>
                : T extends WritableStream<infer Chunk>
                  ? ContainsAny<Chunk, readonly [...Depth, unknown]>
                  : T extends AsyncGenerator<infer Yield, infer Return, infer Next>
                    ?
                        | ContainsAny<Yield, readonly [...Depth, unknown]>
                        | ContainsAny<Return, readonly [...Depth, unknown]>
                        | ContainsAny<Next, readonly [...Depth, unknown]>
                    : T extends Generator<infer Yield, infer Return, infer Next>
                      ?
                          | ContainsAny<Yield, readonly [...Depth, unknown]>
                          | ContainsAny<Return, readonly [...Depth, unknown]>
                          | ContainsAny<Next, readonly [...Depth, unknown]>
                      : T extends Promise<infer Resolved>
                        ? ContainsAny<Resolved, readonly [...Depth, unknown]>
                        : T extends object
                          ? {
                              [K in keyof T]-?: ContainsAny<T[K], readonly [...Depth, unknown]>
                            }[keyof T]
                          : false

type HasAny<T> = true extends ContainsAny<T> ? true : false

type DeepNormalize<T, Depth extends readonly unknown[] = []> =
  IsAny<T> extends true
    ? T
    : Depth['length'] extends 16
      ? T
      : T extends Atomic
        ? T
        : T extends object
          ? { [K in keyof T]: DeepNormalize<T[K], readonly [...Depth, unknown]> }
          : T

type EndpointShape = {
  body: unknown
  params: unknown
  query: unknown
  headers: unknown
  response: Record<number, unknown>
}

type ExactValueMatch<ServerValue, ContractValue, Mismatch> =
  HasAny<ServerValue> extends true
    ? { readonly mismatch: 'any-on-server'; readonly detail: Mismatch }
    : HasAny<ContractValue> extends true
      ? { readonly mismatch: 'any-in-contract'; readonly detail: Mismatch }
      : IsEqual<DeepNormalize<ServerValue>, DeepNormalize<ContractValue>> extends true
        ? true
        : Mismatch

type ResponseMatches<ServerResponse, ContractResponse> = [
  Exclude<keyof ServerResponse, keyof ContractResponse>,
] extends [never]
  ? [Exclude<keyof ContractResponse, keyof ServerResponse>] extends [never]
    ? {
        [Status in keyof ContractResponse & keyof ServerResponse]: ExactValueMatch<
          ServerResponse[Status],
          ContractResponse[Status],
          {
            readonly mismatch: 'response-mismatch'
            readonly status: Status
            readonly server: ServerResponse[Status]
            readonly contract: ContractResponse[Status]
          }
        >
      }[keyof ContractResponse & keyof ServerResponse]
    : {
        readonly mismatch: 'missing-status-on-server'
        readonly missing: Exclude<keyof ContractResponse, keyof ServerResponse>
      }
  : {
      readonly mismatch: 'extra-status-on-server'
      readonly extra: Exclude<keyof ServerResponse, keyof ContractResponse>
    }

type FieldMatches<Name extends string, ServerField, ContractField> = ExactValueMatch<
  ServerField,
  ContractField,
  {
    readonly mismatch: 'field-mismatch'
    readonly field: Name
    readonly server: ServerField
    readonly contract: ContractField
  }
>

type EndpointIssues<Server extends EndpointShape, Contract extends EndpointShape> = Exclude<
  | FieldMatches<'body', Server['body'], Contract['body']>
  | FieldMatches<'params', Server['params'], Contract['params']>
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

type SubtreeIssue<Server, Contract> = Exclude<EndpointMatches<Server, Contract>, true>

type RouteTreeMatches<Server, Contract> = [Exclude<keyof Server, keyof Contract>] extends [never]
  ? [Exclude<keyof Contract, keyof Server>] extends [never]
    ? {
        [Segment in keyof Contract & keyof Server]: [
          SubtreeIssue<Server[Segment], Contract[Segment]>,
        ] extends [never]
          ? true
          : {
              readonly segment: Segment
              readonly issue: SubtreeIssue<Server[Segment], Contract[Segment]>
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

export type AssertRouteTreesMatch<Server, Contract> =
  IsEqual<Exclude<RouteTreeMatches<Server, Contract>, true>, never> extends true
    ? true
    : Exclude<RouteTreeMatches<Server, Contract>, true>

/**
 * Compile-time proof that `App['~Routes']` matches `PlatformTransportRoutes`
 * bidirectionally with exact type equality across every path, HTTP/WS method,
 * input schema, status code, and response payload.
 */
export type AssertServerMatchesTransportContract = AssertRouteTreesMatch<
  App['~Routes'],
  PlatformTransportRoutes
>

export const SERVER_MATCHES_TRANSPORT_CONTRACT: AssertServerMatchesTransportContract = true

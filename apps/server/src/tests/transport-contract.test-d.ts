import type { RouteEndpoint } from '@workspace/contracts/transport'
import type {
  AssertRouteTreesMatch,
  AssertServerMatchesTransportContract,
} from '../transport-contract'

type BaseRoutes = {
  items: {
    get: RouteEndpoint<{
      query: { search?: string }
      response: { 200: { id: string; count: number } }
    }>
  }
}

// Positive: live server routes match the published transport contract exactly.
const liveProof: AssertServerMatchesTransportContract = true

// Positive: equivalent intersected shapes normalize cleanly.
type IntersectedRoutes = {
  items: {
    get: RouteEndpoint<{
      query: { search?: string }
      response: { 200: { id: string } & { count: number } }
    }>
  }
}
const intersectedProof: AssertRouteTreesMatch<IntersectedRoutes, BaseRoutes> = true

// Negative: optional query field added on server side must fail.
type ExtraServerQueryRoutes = {
  items: {
    get: RouteEndpoint<{
      query: { search?: string; extra?: boolean }
      response: { 200: { id: string; count: number } }
    }>
  }
}
// @ts-expect-error -- server-only optional query field must fail exact equality
const extraServerQuery: AssertRouteTreesMatch<ExtraServerQueryRoutes, BaseRoutes> = true

// Negative: optional query field added on contract side must fail.
type ExtraContractQueryRoutes = {
  items: {
    get: RouteEndpoint<{
      query: { search?: string; extra?: boolean }
      response: { 200: { id: string; count: number } }
    }>
  }
}
// @ts-expect-error -- contract-only optional query field must fail exact equality
const extraContractQuery: AssertRouteTreesMatch<BaseRoutes, ExtraContractQueryRoutes> = true

// Negative: contract-only optional response field must fail.
type ExtraContractResponseRoutes = {
  items: {
    get: RouteEndpoint<{
      query: { search?: string }
      response: { 200: { id: string; count: number; hint?: string } }
    }>
  }
}
// @ts-expect-error -- contract-only optional response field must fail exact equality
const extraContractResponse: AssertRouteTreesMatch<BaseRoutes, ExtraContractResponseRoutes> = true

// Negative: server-only optional response field must fail.
type ExtraServerResponseRoutes = {
  items: {
    get: RouteEndpoint<{
      query: { search?: string }
      response: { 200: { id: string; count: number; hint?: string } }
    }>
  }
}
// @ts-expect-error -- server-only optional response field must fail exact equality
const extraServerResponse: AssertRouteTreesMatch<ExtraServerResponseRoutes, BaseRoutes> = true

// Negative: `any` in contract response must fail.
type AnyContractResponseRoutes = {
  items: {
    get: RouteEndpoint<{
      query: { search?: string }
      // oxlint-disable-next-line typescript/no-explicit-any -- negative test verifying `any` is rejected
      response: { 200: any }
    }>
  }
}
// @ts-expect-error -- `any` in contract 200 response must fail
const anyContractResponse: AssertRouteTreesMatch<BaseRoutes, AnyContractResponseRoutes> = true

// Negative: `any` in server response must fail.
// @ts-expect-error -- `any` in server 200 response must fail
const anyServerResponse: AssertRouteTreesMatch<AnyContractResponseRoutes, BaseRoutes> = true

// Negative: `any` on both sides must still fail.
// @ts-expect-error -- `any` on both sides must fail
const anyBothSides: AssertRouteTreesMatch<AnyContractResponseRoutes, AnyContractResponseRoutes> =
  true

// Negative: shared nested `{ id: any }` on both sides must fail.
type NestedAnyRoutes = {
  items: {
    get: RouteEndpoint<{
      query: { search?: string }
      // oxlint-disable-next-line typescript/no-explicit-any -- negative test verifying nested `any` is rejected
      response: { 200: { id: any; nested?: readonly { value: string }[] } }
    }>
  }
}
// @ts-expect-error -- shared nested `{ id: any }` on both sides must fail
const sharedNestedAny: AssertRouteTreesMatch<NestedAnyRoutes, NestedAnyRoutes> = true

// Negative: nested `any` inside array/union/Map/AsyncGenerator on both sides must fail.
type DeepContainerAnyRoutes = {
  items: {
    get: RouteEndpoint<{
      query: { search?: string }
      // oxlint-disable-next-line typescript/no-explicit-any -- negative test verifying container `any` is rejected
      response: { 200: string | { entries: readonly { payload: any }[] } }
    }>
  }
}
// @ts-expect-error -- nested `any` inside union/array on both sides must fail
const sharedDeepContainerAny: AssertRouteTreesMatch<
  DeepContainerAnyRoutes,
  DeepContainerAnyRoutes
> = true

// Negative: nested `any` inside AsyncGenerator yield or Map value with `unknown` sibling must fail.
type GeneratorAnyRoutes = {
  items: {
    get: RouteEndpoint<{
      // oxlint-disable-next-line typescript/no-explicit-any -- negative test verifying AsyncGenerator `any` is rejected
      response: { 200: AsyncGenerator<{ event: any }, void, unknown> }
    }>
  }
}
// @ts-expect-error -- nested `any` inside AsyncGenerator yield must fail
const sharedGeneratorAny: AssertRouteTreesMatch<GeneratorAnyRoutes, GeneratorAnyRoutes> = true

type MapAnyRoutes = {
  items: {
    get: RouteEndpoint<{
      // oxlint-disable-next-line typescript/no-explicit-any -- negative test verifying Map value `any` is rejected even with `unknown` key
      response: { 200: ReadonlyMap<unknown, { id: any }> }
    }>
  }
}
// @ts-expect-error -- nested `any` inside Map value must fail even with `unknown` key
const sharedMapAny: AssertRouteTreesMatch<MapAnyRoutes, MapAnyRoutes> = true

// Negative: missing/extra route must fail.
type ExtraRouteTree = BaseRoutes & {
  extra: {
    get: RouteEndpoint<{ response: { 200: { ok: true } } }>
  }
}
// @ts-expect-error -- extra route on server must fail
const extraRoute: AssertRouteTreesMatch<ExtraRouteTree, BaseRoutes> = true
// @ts-expect-error -- missing route on server must fail
const missingRoute: AssertRouteTreesMatch<BaseRoutes, ExtraRouteTree> = true

// Negative: extra/missing status code must fail.
type ExtraStatusRoutes = {
  items: {
    get: RouteEndpoint<{
      query: { search?: string }
      response: { 200: { id: string; count: number }; 404: { error: string } }
    }>
  }
}
// @ts-expect-error -- extra status on server must fail
const extraStatus: AssertRouteTreesMatch<ExtraStatusRoutes, BaseRoutes> = true
// @ts-expect-error -- missing status on server must fail
const missingStatus: AssertRouteTreesMatch<BaseRoutes, ExtraStatusRoutes> = true

void [
  liveProof,
  intersectedProof,
  extraServerQuery,
  extraContractQuery,
  extraContractResponse,
  extraServerResponse,
  anyContractResponse,
  anyServerResponse,
  anyBothSides,
  sharedNestedAny,
  sharedDeepContainerAny,
  sharedGeneratorAny,
  sharedMapAny,
  extraRoute,
  missingRoute,
  extraStatus,
  missingStatus,
]

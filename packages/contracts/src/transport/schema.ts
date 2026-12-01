/** Elysia's structured validation rejection payload returned on status 422. */
export type ValidationErrorResponse = {
  type: 'validation'
  on: string
  summary?: string
  message?: string
  found?: unknown
  property?: string
  expected?: string
}

export type ValidatedResponse<Ok> = {
  200: Ok
  422: ValidationErrorResponse
}

export type RouteEndpoint<
  Spec extends {
    body?: unknown
    params?: Record<string, unknown>
    query?: unknown
    headers?: unknown
    response: Record<number, unknown>
  },
> = {
  body: 'body' extends keyof Spec ? Spec['body'] : unknown
  params: 'params' extends keyof Spec ? Spec['params'] : {}
  query: 'query' extends keyof Spec ? Spec['query'] : unknown
  headers: 'headers' extends keyof Spec ? Spec['headers'] : unknown
  response: Spec['response']
}

export type WsEndpoint<
  Spec extends {
    body?: unknown
    params?: Record<string, unknown>
    query?: unknown
    headers?: unknown
    response?: Record<number, unknown>
  } = {},
> = {
  body: 'body' extends keyof Spec ? Spec['body'] : {}
  params: 'params' extends keyof Spec ? Spec['params'] : {}
  query: 'query' extends keyof Spec ? Spec['query'] : {}
  headers: 'headers' extends keyof Spec ? Spec['headers'] : {}
  response: 'response' extends keyof Spec ? Spec['response'] : {}
}

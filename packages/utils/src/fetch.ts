/** The URL a `fetch` call targets, whatever form its input takes. */
export function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

/** A `fetch` body the caller sent as text, such as JSON. */
export function textBody(body: BodyInit | null | undefined): string {
  if (typeof body === 'string') return body
  throw new TypeError('Expected a text request body')
}

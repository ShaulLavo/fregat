import { describe, expect, it } from 'vitest'
import { requestUrl, textBody } from '../fetch'

describe('requestUrl', () => {
  it('reads strings, URLs and requests', () => {
    expect(requestUrl('http://a.test/x')).toBe('http://a.test/x')
    expect(requestUrl(new URL('http://a.test/y'))).toBe('http://a.test/y')
    expect(requestUrl(new Request('http://a.test/z'))).toBe('http://a.test/z')
  })
})

describe('textBody', () => {
  it('returns text bodies and rejects others', () => {
    expect(textBody('{"a":1}')).toBe('{"a":1}')
    expect(() => textBody(new Uint8Array([1]))).toThrow(TypeError)
    expect(() => textBody(undefined)).toThrow(TypeError)
  })
})

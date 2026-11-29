import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { invalidateCheckout } from '@/lib/invalidate-checkout'
import { gitKeys } from '@/lib/query-keys'
import { expect, test } from '../../../test/fixtures'

test('a checkout revision replaces an in-flight initial read in a subfolder view', async () => {
  const client = new QueryClient()
  const key = gitKeys.status('checkout/subfolder')
  const unrelated = gitKeys.status('other')
  const first = Promise.withResolvers<string>()
  let reads = 0
  client.setQueryData(unrelated, 'cached')
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: () => {
      reads += 1
      return reads === 1 ? first.promise : Promise.resolve('after pull')
    },
  })
  const unsubscribe = observer.subscribe(() => undefined)
  try {
    expect(reads).toBe(1)
    const revised = invalidateCheckout(client, 'checkout', 'checkout/subfolder')
    first.resolve('before pull')
    await revised
    expect(client.getQueryData(key)).toBe('after pull')
    expect(client.getQueryState(unrelated)?.isInvalidated).toBe(false)
  } finally {
    unsubscribe()
    client.clear()
  }
})

import { MutationObserver, onlineManager, QueryClient, QueryObserver } from '@tanstack/react-query'
import { invalidateCheckout } from '@/lib/comparisons/invalidate-checkout'
import { gitKeys } from '@/lib/requests/query-keys'
import { expect, test } from '../../../test/fixtures'

test.for([
  gitKeys.status('checkout/subfolder'),
  gitKeys.branchRemoteState('checkout/subfolder'),
  gitKeys.diff('checkout/subfolder/readme.md', false),
] as const)('a checkout revision replaces an in-flight initial read of %j', async (key) => {
  const client = new QueryClient()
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
    await invalidateCheckout(client, 'checkout', 'checkout/subfolder')
    first.resolve('before pull')
    await expect.poll(() => client.getQueryData(key)).toBe('after pull')
    expect(client.getQueryState(unrelated)?.isInvalidated).toBe(false)
  } finally {
    unsubscribe()
    client.clear()
  }
})

test('a checkout revision preserves an imperative historical file read', async () => {
  const client = new QueryClient()
  const response = Promise.withResolvers<string>()
  const opened = client.query({
    queryKey: gitKeys.file('checkout/readme.md', 'historical-commit'),
    queryFn: () => response.promise,
  })
  try {
    await invalidateCheckout(client, 'checkout')
    response.resolve('historical contents')
    await expect(opened).resolves.toBe('historical contents')
  } finally {
    response.resolve('historical contents')
    await opened.catch(() => undefined)
    client.clear()
  }
})

test('a checkout revision refreshes a mounted diff after its shared open settles', async () => {
  const client = new QueryClient()
  const before = Promise.withResolvers<string>()
  const after = Promise.withResolvers<string>()
  const key = gitKeys.diff('checkout/readme.md', false)
  let reads = 0
  const options = {
    queryKey: key,
    queryFn: () => (++reads === 1 ? before.promise : after.promise),
  }
  const observer = new QueryObserver(client, options)
  const unsubscribe = observer.subscribe(() => undefined)
  try {
    const opened = client.query(options)
    await Promise.all([
      invalidateCheckout(client, 'checkout'),
      invalidateCheckout(client, 'checkout'),
    ])
    before.resolve('diff opened by navigation')
    await expect(opened).resolves.toBe('diff opened by navigation')
    after.resolve('diff after revision')
    await expect.poll(() => observer.getCurrentResult().data).toBe('diff after revision')
    expect(reads).toBe(2)
  } finally {
    before.resolve('done')
    after.resolve('done')
    unsubscribe()
    client.clear()
  }
})

test('a checkout revision preserves an active diff at immutable blob IDs', async () => {
  const client = new QueryClient()
  const pending = Promise.withResolvers<string>()
  const key = gitKeys.blobDiff({ path: 'readme.md', oldObjectId: 'old', newObjectId: 'new' })
  const observer = new QueryObserver(client, { queryKey: key, queryFn: () => pending.promise })
  const unsubscribe = observer.subscribe(() => undefined)
  try {
    const revised = invalidateCheckout(client, '')
    pending.resolve('historical diff')
    await revised
    expect(client.getQueryData(key)).toBe('historical diff')
  } finally {
    unsubscribe()
    client.clear()
  }
})

test('a completed push settles while an offline diff waits to reconnect', async () => {
  const client = new QueryClient()
  const wasOnline = onlineManager.isOnline()
  const key = gitKeys.diff('checkout/readme.md', false)
  const entered = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<string>()
  let reads = 0
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn: async () => (++reads === 1 ? 'before push' : 'after reconnect'),
    initialData: 'before push',
    staleTime: Infinity,
  })
  const push = new MutationObserver(client, {
    mutationFn: () => {
      entered.resolve()
      return reply.promise
    },
    onSuccess: () => invalidateCheckout(client, 'checkout'),
    scope: { id: 'checkout-remote' },
  })
  onlineManager.setOnline(true)
  client.mount()
  const unsubscribe = observer.subscribe(() => undefined)
  const completed = push.mutate()
  try {
    await entered.promise
    onlineManager.setOnline(false)
    void observer.refetch({ cancelRefetch: false })
    expect(observer.getCurrentResult().fetchStatus).toBe('paused')
    reply.resolve('pushed')

    await expect.poll(() => push.getCurrentResult().status).toBe('success')
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
    expect(observer.getCurrentResult().data).toBe('before push')
    expect(reads).toBe(0)
    onlineManager.setOnline(true)
    await expect.poll(() => observer.getCurrentResult().data).toBe('after reconnect')
    expect(reads).toBe(2)
  } finally {
    reply.resolve('pushed')
    onlineManager.setOnline(true)
    await completed
    unsubscribe()
    client.unmount()
    client.clear()
    onlineManager.setOnline(wasOnline)
  }
})

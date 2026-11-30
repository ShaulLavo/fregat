import { formatUsd } from '@/lib/chat-session/usd'

export function UsageCacheSavings({ costUsd }: { readonly costUsd: number | null }) {
  return (
    <>
      Cache savings{' '}
      {costUsd === null ? (
        'unavailable'
      ) : (
        <span className='font-mono tabular-nums'>{formatUsd(costUsd)}</span>
      )}
    </>
  )
}

import { useEffect, useState } from 'react'

export function usePdfWidth() {
  const [host, setHost] = useState<HTMLDivElement | null>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    if (!host) return
    const observer = new ResizeObserver((entries) => {
      const entry = entries.at(-1)
      if (entry) setWidth(Math.floor(entry.contentRect.width))
    })
    observer.observe(host)
    return () => observer.disconnect()
  }, [host])
  return { host, setHost, width }
}

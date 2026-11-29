import { setTimeout as delay } from 'node:timers/promises'
import { useLayoutEffect, useRef, useState } from 'react'

const TYPING_COOLDOWN_MS = 800

export function useRequestPresentation(key: string | null, active: boolean) {
  const [presented, setPresented] = useState<string | null>(null)
  if (presented !== null && presented !== key) setPresented(null)
  const shown = key !== null && presented === key
  const rearm = useRef<(() => void) | null>(null)

  useLayoutEffect(() => {
    if (!key || !active || shown) return
    let deadline: AbortController | undefined
    const restart = () => {
      deadline?.abort()
      const controller = new AbortController()
      deadline = controller
      void delay(TYPING_COOLDOWN_MS, undefined, { signal: controller.signal }).then(() => {
        if (!controller.signal.aborted) setPresented(key)
      }, ignoreCancelledDeadline)
    }
    rearm.current = restart
    restart()
    return () => {
      rearm.current = null
      deadline?.abort()
    }
  }, [key, active, shown])

  return { shown, onTyped: () => rearm.current?.() }
}

function ignoreCancelledDeadline() {}

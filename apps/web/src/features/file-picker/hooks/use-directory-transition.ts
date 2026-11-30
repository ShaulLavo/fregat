import { directoryQueryOptions } from '@/features/file-picker/state/directory-query'
import { hasPrefetchRoom } from '@/lib/intent-prefetch/state/scheduler'
import { filePickerKeys } from '@/lib/requests/query-keys'
import { errorMessage } from '@/lib/errors/error-message'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef } from 'react'

import { toastError } from '@/lib/error-feedback/toast-error'

export function useDirectoryTransition({
  currentPath,
  enabled,
  showHidden,
}: {
  currentPath: string
  enabled: boolean
  showHidden: boolean
}) {
  const queryClient = useQueryClient()
  const requestIdRef = useRef(0)

  useLayoutEffect(() => {
    requestIdRef.current += 1
  }, [currentPath, enabled, showHidden])

  useEffect(
    () => () => {
      requestIdRef.current += 1
    },
    [],
  )

  const beginDirectoryIntent = () => {
    requestIdRef.current += 1
    return requestIdRef.current
  }

  const preloadDirectory = (path: string) => {
    if (!enabled || path === currentPath) return

    return queryClient
      .query(directoryQueryOptions({ path, query: '', showHidden }))
      .then(() => undefined)
      .catch(() => undefined)
  }

  /** A row's hover or scroll intent: a guess, so it waits when enough listings are already loading. */
  const guessDirectory = (path: string) => {
    if (!hasPrefetchRoom('folders', queryClient, { queryKey: filePickerKeys.directories() })) return
    return preloadDirectory(path)
  }

  const loadDirectory = async (path: string, intentId?: number) => {
    if (!enabled) return false

    const requestId = intentId ?? beginDirectoryIntent()
    if (requestId !== requestIdRef.current) return false
    if (path === currentPath) {
      return true
    }

    try {
      await queryClient.query(directoryQueryOptions({ path, query: '', showHidden }))
    } catch (cause) {
      if (requestId !== requestIdRef.current) return false

      toastError('Could not open folder', {
        description: errorMessage(cause, 'The folder could not be loaded.'),
      })
      return false
    }

    return requestId === requestIdRef.current
  }

  return { beginDirectoryIntent, guessDirectory, loadDirectory, preloadDirectory }
}

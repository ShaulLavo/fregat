import { use, useCallback } from 'react'
import { useSettingValue } from '@/hooks/use-setting-value'
import type { FilesystemPath } from '@/lib/documents/utils/types'
import { FileOpenIntentContext } from '@/lib/file-open-intent/providers/context'
import type {
  FileOpenIntent,
  FileOpenIntentInterest,
  FileOpenIntentSource,
  FileOpenIntentTrigger,
} from '@/lib/file-open-intent/state/service'

const noInterest: FileOpenIntentInterest = { release() {} }

/** Warms one caller's file snapshot in its captured editor environment. */
export function useFileIntent(source: FileOpenIntentSource) {
  const service = use(FileOpenIntentContext)?.service
  const master = useSettingValue('prefetch.enabled')
  const enabled = useSettingValue('prefetch.files') && master
  // Caller lifetime effects depend on this callback identity.
  return useCallback(
    (
      path: FilesystemPath,
      trigger: FileOpenIntentTrigger,
      options: Pick<FileOpenIntent, 'knownSize' | 'rootPath' | 'tabId'> = {},
    ): FileOpenIntentInterest =>
      enabled && service ? service.prepare({ ...options, path, source, trigger }) : noInterest,
    [service, enabled, source],
  )
}

import { useQuery } from '@tanstack/react-query'

import { ModuleLoadError } from '@/components/feedback/module-load-error'
import type { SettingsPage } from '@/features/settings/components/page'
import { PageLoading } from '@/features/settings/components/page-loading'
import { settingsPageQueryOptions } from '@/features/settings/utils/page-query'
import { resourceQueryClient } from '@/lib/requests/resources/state/query-client'

type SettingsHostProps = NonNullable<Parameters<typeof SettingsPage>[0]>

export function DeferredSettingsPage(
  props: SettingsHostProps & Required<Pick<SettingsHostProps, 'workspaceScope'>>,
) {
  const query = useQuery(settingsPageQueryOptions, resourceQueryClient)
  if (query.isPending) return <PageLoading showJson={false} />
  if (query.isError)
    return <ModuleLoadError label='settings' onRetry={() => void query.refetch()} />

  const { SettingsPage: View } = query.data
  return <View {...props} />
}

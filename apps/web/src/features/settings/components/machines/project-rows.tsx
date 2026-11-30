import { Spinner } from '@workspace/ui/components/spinner'

import { ProjectTitleModelRow } from '@/features/settings/components/machines/project-title-model-row'
import { ProjectSettingRow } from '@/features/settings/components/machines/project-setting-row'
import { useSettingsProjection } from '@/lib/settings-owner/hooks/use-settings-projection'
import { PROJECT_SETTING_ROWS } from '@/features/settings/utils/project-settings'

/** The project's overrides as the owning machine's settings resolve them. */
export function ProjectRows({ projectId }: { readonly projectId: string }) {
  const projection = useSettingsProjection()
  if (!projection) return <Spinner size='md' label='Loading project settings' />

  return (
    <>
      <ProjectTitleModelRow projectId={projectId} values={projection.values} />
      {PROJECT_SETTING_ROWS.map((row) => (
        <ProjectSettingRow
          key={row.id}
          projectId={projectId}
          row={row}
          values={projection.values}
        />
      ))}
    </>
  )
}

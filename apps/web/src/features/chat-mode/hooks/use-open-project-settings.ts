import { useCommandBus } from '@/keymap/hooks/use-command-bus'
import type { SettingsProject } from '@/lib/project-settings/state/selection'

export function useOpenProjectSettings() {
  const bus = useCommandBus()
  return (project: SettingsProject) =>
    void bus.dispatch('workspace.showSettings', {
      input: { kind: 'project-settings', project },
      source: { kind: 'programmatic', caller: 'project-settings' },
    })
}

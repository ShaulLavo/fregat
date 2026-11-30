import { DiagnosticFixProvider } from '@/providers/diagnostic-fix-provider'
import { useSyncExternalStore, type ReactNode } from 'react'

import { WorkspaceEditorProvider } from '@/components/workspace-editor-provider'
import { useApplicationRuntime } from '@/hooks/use-application-runtime'

export function TestEditorStateProvider({ children }: { readonly children: ReactNode }) {
  const application = useApplicationRuntime()
  const environment = useSyncExternalStore(application.subscribe, application.getSnapshot)
  return (
    <WorkspaceEditorProvider runtime={environment.editor}>
      <DiagnosticFixProvider>{children}</DiagnosticFixProvider>
    </WorkspaceEditorProvider>
  )
}

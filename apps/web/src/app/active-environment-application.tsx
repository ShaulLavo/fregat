import { ServerUpdateStatus } from '@/features/server-update/components/status'
import { useSyncExternalStore, type ReactNode } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { TooltipProvider } from '@workspace/ui/components/tooltip'
import { TooltipLayer } from '@workspace/ui/patterns/tooltip-layer'

import { ReloadSafetyContext } from '@/lib/reload-safety'
import { Toaster } from '@workspace/ui/components/sonner'
import { ConnectionGate } from '@/features/environments/components/connection-gate'
import { EditorColorThemeProvider } from '@/components/editor-color-theme-provider'
import { LanguageServerMatchProvider } from '@/features/editor/providers/language-server-match-provider'
import { WorkspaceEditorProvider } from '@/components/workspace-editor-provider'
import { AppearanceProvider } from '@/features/settings/providers/appearance-provider'
import { useApplicationRuntime } from '@/hooks/use-application-runtime'
import { FeedbackLayer } from '@/components/feedback-layer'
import { FileIconSprite } from '@/components/file-icon-sprite'
import { ErrorActionProvider } from '@/providers/error-action-provider'

export function ActiveEnvironmentApplication({ children }: { readonly children: ReactNode }) {
  const application = useApplicationRuntime()
  const active = useSyncExternalStore(application.subscribe, application.getSnapshot)

  return (
    <QueryClientProvider key={active.origin} client={active.queryClient}>
      <ErrorActionProvider>
        <Toaster />
        <ReloadSafetyContext value={application.reloadSafety}>
          <TooltipProvider>
            <ConnectionGate origin={active.origin} recovery={<ServerUpdateStatus />}>
              <LanguageServerMatchProvider>
                <AppearanceProvider>
                  <EditorColorThemeProvider>
                    <WorkspaceEditorProvider runtime={active.editor}>
                      {children}
                    </WorkspaceEditorProvider>
                    <TooltipLayer />
                    <FeedbackLayer />
                    <FileIconSprite />
                  </EditorColorThemeProvider>
                </AppearanceProvider>
              </LanguageServerMatchProvider>
            </ConnectionGate>
          </TooltipProvider>
        </ReloadSafetyContext>
      </ErrorActionProvider>
    </QueryClientProvider>
  )
}

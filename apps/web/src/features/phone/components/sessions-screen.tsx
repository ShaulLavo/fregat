import { useContext } from 'react'
import { RenderErrorBoundary } from '@workspace/ui/patterns/render-error-boundary'

import { SessionRail } from '@/features/chat-mode/components/rail/session-rail'
import { Header } from '@/features/phone/components/header'
import { SettingsButton } from '@/features/phone/components/settings-button'
import { preloadSession } from '@/features/phone/utils/preload-session'
import type { ScreenProps } from '@/features/phone/utils/screen-query'
import { PhoneShellSlotsContext } from '@/features/phone/providers/shell-slots-context'

/** The phone's first screen: every session, the ones waiting on you first. */
export function SessionsScreen({ session }: Pick<ScreenProps, 'session'>) {
  const warmOverlays = useContext(PhoneShellSlotsContext)?.warmOverlays

  function warmAfterList() {
    preloadSession()
    warmOverlays?.()
  }

  return (
    <section aria-label='Sessions' className='flex h-full min-h-0 flex-col'>
      <Header actions={<SettingsButton caller='phone-sessions' />} title='Sessions' />
      <div className='min-h-0 flex-1'>
        <RenderErrorBoundary label='Sessions'>
          <SessionRail onReady={warmAfterList} session={session} standalone />
        </RenderErrorBoundary>
      </div>
    </section>
  )
}

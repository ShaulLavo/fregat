import type { ReactNode } from 'react'

import { FilePickerProvider } from '@/app/file-picker-provider'
import { warmDeferredOverlays } from '@/app/overlays/modules'
import { SessionSlotsProvider } from '@/app/session-slots'
import { MachineFormContext } from '@/components/machine-form'
import { CommandPaletteContext } from '@/components/command-palette'
import { CommandPalette } from '@/features/command-palette/components/dialog'
import { MachineForm } from '@/app/machine-form'
import { PhoneShellSlotsContext } from '@/features/phone/providers/shell-slots-context'
import { ServerUpdateStatus } from '@/features/server-update/components/status'

const phoneSlots = { warmOverlays: warmDeferredOverlays, UpdateStatus: ServerUpdateStatus }

const machineSlots = { Form: MachineForm }
const commandPalette = <CommandPalette />

export function ProductUi({ children }: { readonly children: ReactNode }) {
  return (
    <FilePickerProvider>
      <MachineFormContext value={machineSlots}>
        <SessionSlotsProvider>
          <PhoneShellSlotsContext value={phoneSlots}>
            <CommandPaletteContext value={commandPalette}>{children}</CommandPaletteContext>
          </PhoneShellSlotsContext>
        </SessionSlotsProvider>
      </MachineFormContext>
    </FilePickerProvider>
  )
}

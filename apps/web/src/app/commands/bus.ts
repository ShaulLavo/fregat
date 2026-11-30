import { notifyUndoBarrier } from '@/features/editor/state/edit/undo-barrier'
import { editorCommands } from '@/keymap/editor-commands'
import { environmentCommands } from '@/keymap/environment-commands'
import { nodeCommands } from '@/keymap/node-commands'
import {
  createCommandBus,
  type CommandDefinition,
  type CommandInvocation,
} from '@/keymap/state/command-bus'
import {
  dispatchEditor,
  resolveCommandTarget,
  type PlatformCommandTarget,
} from '@/keymap/state/targets'
import type { PlatformCommandId } from '@/keymap/types'
import { baseWorkspaceCommands, positionedWorkspaceCommands } from '@/keymap/workspace-commands'
import { captureCommandSnapshot } from './runtime'
import type {
  CommandHandlers,
  WorkspaceCommandRuntime,
  WorkspaceCommandSnapshot,
} from './runtime-types'
import { selectItemHandler, sidebarPanelHandler, workspaceHandlers } from './workspace-handlers'

type Definition = CommandDefinition<
  PlatformCommandId,
  WorkspaceCommandRuntime,
  WorkspaceCommandSnapshot,
  PlatformCommandTarget,
  CommandInvocation
>

export function createAppCommandBus(
  captureRuntime: () => WorkspaceCommandRuntime | null,
  captureSnapshot = captureCommandSnapshot,
) {
  return createCommandBus({
    captureRuntime,
    captureSnapshot,
    lookup: (id: PlatformCommandId) => definitions.get(id),
    now: () => performance.now(),
    resolveTarget: ({ entry, invocation, runtime, snapshot }) =>
      resolveCommandTarget(runtime.focus, entry.target, invocation, snapshot),
    targetIsAvailable: (target, runtime) =>
      target.kind === 'workspace' || runtime.focus.isRegistered(target.token),
    dispatchEditor: (entry, { target, invocation, runtime }) =>
      dispatchEditor(entry, target, invocation, (id) => notifyUndoBarrier(runtime, id)),
  })
}

const environmentHandlers = {
  'environment.switch': ({ runtime }) => {
    runtime.shell.showEnvironmentDialog('switch')
    return { status: 'handled' }
  },
  'environment.connect': ({ runtime }) => {
    runtime.shell.showEnvironmentDialog('connect')
    return { status: 'handled' }
  },
  'environment.disconnect': ({ runtime }) => {
    runtime.shell.showEnvironmentDialog('disconnect')
    return { status: 'handled' }
  },
  'environment.openMachines': ({ runtime }) => {
    runtime.shell.showMachines()
    return { status: 'handled' }
  },
} satisfies CommandHandlers<(typeof environmentCommands)[number]>

const definitions = createDefinitions()

function createDefinitions(): ReadonlyMap<PlatformCommandId, Definition> {
  const result = new Map<PlatformCommandId, Definition>()
  for (const entry of editorCommands) result.set(entry.id, entry)

  for (const entry of baseWorkspaceCommands) {
    const { target } = entry
    if (target === 'editor') continue
    const definition: Definition =
      entry.execution === 'sync'
        ? { ...entry, target, run: workspaceHandlers[entry.id] }
        : { ...entry, target, run: workspaceHandlers[entry.id] }
    result.set(entry.id, definition)
  }

  for (const { item, panel, position } of positionedWorkspaceCommands) {
    result.set(item.id, {
      ...item,
      target: 'workspace',
      run: (context) => selectItemHandler(position, context),
    })
    result.set(panel.id, {
      ...panel,
      target: 'workspace',
      run: (context) => sidebarPanelHandler(position, context),
    })
  }

  for (const entry of environmentCommands) {
    result.set(entry.id, { ...entry, target: 'workspace', run: environmentHandlers[entry.id] })
  }

  for (const entry of nodeCommands) {
    result.set(entry.id, {
      ...entry,
      target: 'workspace',
      run: ({ runtime, invocation }) =>
        runtime.keymap.dispatch(entry.id, invocation)
          ? { status: 'handled' }
          : { status: 'unhandled', reason: 'handler-declined' },
    })
  }
  return result
}

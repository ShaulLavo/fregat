import type {
  ModelSelection,
  OrchestrationMessage,
  OrchestrationSessionActivity,
  ProviderSnapshot,
} from '@workspace/contracts'
import { modelOptionDescriptors } from '@workspace/client-core/chat/providers/options'

import { providerModelDisplayLabel } from '@/features/chat/utils/markdown/formatters'
import { descriptorSummary } from '@/features/chat/utils/providers/model-options'

export type ModelSwitchKind = 'rerouted' | 'switched'

export type ModelSwitch = {
  /** The message or activity the marker sits above. */
  anchor: object
  anchorId: string
  kind: ModelSwitchKind
  selection: ModelSelection
  timestamp: string
}

const REROUTED_ACTIVITY_KIND = 'model.rerouted'

export function sameModelSelection(left: ModelSelection, right: ModelSelection) {
  if (left.providerInstanceId !== right.providerInstanceId) return false
  if (left.model !== right.model) return false

  const leftOptions = Object.entries(left.options ?? {})
  const rightOptions = right.options ?? {}
  if (leftOptions.length !== Object.keys(rightOptions).length) return false

  return leftOptions.every(([key, value]) => rightOptions[key] === value)
}

/**
 * A marker above every user turn whose selection differs from the turn before it, never
 * the first, and one where the provider rerouted a turn to another model.
 */
export function modelSwitches(
  messages: readonly OrchestrationMessage[],
  activities: readonly OrchestrationSessionActivity[],
  options: {
    readonly previousSelection?: ModelSelection | null
    readonly fallbackUnboundSelection?: ModelSelection | null
    readonly turnSelectionByTurnId?: ReadonlyMap<string, ModelSelection | null>
  } = {},
): ModelSwitch[] {
  const switches: ModelSwitch[] = []
  let previous: ModelSelection | null = options.previousSelection ?? null
  for (const message of messages) {
    if (message.role !== 'user' || !message.modelSelection) continue

    if (previous && !sameModelSelection(previous, message.modelSelection)) {
      switches.push({
        anchor: message,
        anchorId: message.id,
        kind: 'switched',
        selection: message.modelSelection,
        timestamp: message.createdAt,
      })
    }
    previous = message.modelSelection
  }

  return switches.concat(
    reroutes(messages, activities, options.fallbackUnboundSelection, options.turnSelectionByTurnId),
  )
}

function reroutes(
  messages: readonly OrchestrationMessage[],
  activities: readonly OrchestrationSessionActivity[],
  fallbackUnboundSelection: ModelSelection | null | undefined,
  turnSelectionByTurnId: ReadonlyMap<string, ModelSelection | null> | undefined,
): ModelSwitch[] {
  return activities.flatMap((activity) => {
    if (activity.kind !== REROUTED_ACTIVITY_KIND) return []
    const toModel = payloadString(activity.payload, 'toModel')
    const turnSelection = resolveRerouteSelection(
      messages,
      activity,
      fallbackUnboundSelection,
      turnSelectionByTurnId,
    )
    if (!toModel || !turnSelection) return []

    return [
      {
        anchor: activity,
        anchorId: activity.id,
        kind: 'rerouted' as const,
        selection: { providerInstanceId: turnSelection.providerInstanceId, model: toModel },
        timestamp: activity.createdAt,
      },
    ]
  })
}

function resolveRerouteSelection(
  messages: readonly OrchestrationMessage[],
  activity: OrchestrationSessionActivity,
  fallbackUnboundSelection: ModelSelection | null | undefined,
  turnSelectionByTurnId: ReadonlyMap<string, ModelSelection | null> | undefined,
): ModelSelection | null {
  if (activity.turnId === null) {
    if (fallbackUnboundSelection !== undefined) return fallbackUnboundSelection
    return (
      messages.find((message) => message.role === 'user' && message.turnId === null)
        ?.modelSelection ?? null
    )
  }
  if (turnSelectionByTurnId?.has(activity.turnId)) {
    return turnSelectionByTurnId.get(activity.turnId) ?? null
  }
  return (
    messages.find((message) => message.role === 'user' && message.turnId === activity.turnId)
      ?.modelSelection ?? null
  )
}

/** "Switched to GPT-5.2 · High", in the words the model picker uses. */
export function modelSwitchLabel(
  kind: ModelSwitchKind,
  provider: ProviderSnapshot | undefined,
  selection: ModelSelection,
) {
  const verb = kind === 'rerouted' ? 'Rerouted to' : 'Switched to'
  const model = providerModelDisplayLabel(provider, selection)
  const catalogModel = provider?.models.find((candidate) => candidate.slug === selection.model)
  if (kind === 'rerouted' || !catalogModel) return `${verb} ${model}`

  const options = descriptorSummary(modelOptionDescriptors(catalogModel), selection)
  if (options.label === 'Options') return `${verb} ${model}`

  return `${verb} ${model} · ${options.label}`
}

function payloadString(payload: unknown, key: string) {
  if (!payload || typeof payload !== 'object') return null
  const value = (payload as Record<string, unknown>)[key]

  return typeof value === 'string' && value.length > 0 ? value : null
}

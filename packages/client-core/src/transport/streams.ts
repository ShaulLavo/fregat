import type {
  OrchestrationSessionInterest,
  OrchestrationStreamFrame,
  SessionId,
} from '@workspace/contracts'

export type OrchestrationMultiplexedStreamInput = {
  readonly shellAfterSequence?: number
  readonly sessions?: readonly OrchestrationSessionInterest[]
  readonly signal?: AbortSignal
}

export type OrchestrationStreamInterestPatch = {
  readonly add?: readonly OrchestrationSessionInterest[]
  readonly remove?: readonly SessionId[]
}

export type OrchestrationMultiplexedStreamHandle = {
  readonly frames: AsyncIterable<OrchestrationStreamFrame>
  readonly updateInterest: (patch: OrchestrationStreamInterestPatch) => void
  readonly close: () => void
}

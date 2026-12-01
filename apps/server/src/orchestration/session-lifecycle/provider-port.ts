import type { ProviderService } from '../../provider/provider-service'

export type ProviderCommandPort = Pick<
  ProviderService,
  | 'bindingForSession'
  | 'closeRuntimeIngress'
  | 'drainRuntimeEvents'
  | 'ensureRuntime'
  | 'instanceDisplayLabel'
  | 'interruptTurn'
  | 'isShuttingDown'
  | 'listActiveRuntimes'
  | 'markRuntimeSeen'
  | 'prepareConversationRollback'
  | 'reusableRuntimeEpoch'
  | 'respondApproval'
  | 'respondUserInput'
  | 'runtimeEventsIdle'
  | 'sendTurn'
  | 'sessionWorkers'
  | 'steerTurn'
  | 'stopRuntime'
  | 'subscribeRuntimeEvents'
>

export type ProviderDiscoveryPort = Pick<
  ProviderService,
  | 'defaultModelForInstance'
  | 'discoveryInstances'
  | 'discoverSessions'
  | 'importSessionUsage'
  | 'readSessionHistory'
>

export type ProviderDeletionPort = Pick<
  ProviderService,
  'deleteBinding' | 'hasRuntime' | 'stopRuntime'
>

export type ProviderTerminalPort = Pick<
  ProviderService,
  | 'markTerminalHistoryPending'
  | 'readSessionHistory'
  | 'releaseTerminalOwnership'
  | 'reserveTerminalRuntime'
  | 'restoreTerminalOwnership'
>

export type ProviderTitlePort = Pick<ProviderService, 'generateText'>

export type ProviderWorktreePort = Pick<ProviderService, 'hasRuntime' | 'hasWorktreeLease'>

export type OrchestrationProvider = ProviderDeletionPort &
  ProviderDiscoveryPort &
  ProviderTerminalPort &
  ProviderWorktreePort &
  Pick<
    ProviderService,
    | 'backgroundLiveness'
    | 'importSources'
    | 'isLaunching'
    | 'keepsProcess'
    | 'prepareFork'
    | 'requireSdkOwnership'
    | 'requireSteeringAvailable'
    | 'requireTerminalOwnership'
    | 'setWorktreeExecution'
    | 'sleepingUntil'
  >

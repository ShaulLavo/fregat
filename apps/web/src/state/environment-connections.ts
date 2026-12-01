import { environmentQueryKeys } from '@/features/environments/utils/query-keys'
import { useChatProjectionStore } from '@/lib/chat-session/state/chat-projection-store'
import { createWideEventScope } from '@/lib/client-logging/wide-event-scope'
import { readSettingsMirror } from '@/lib/application/settings-boot-mirror'
import {
  forgetCachedEnvironment,
  readCachedEnvironmentBindings,
  recordEnvironmentCacheBinding,
} from '@/lib/environments/state/binding-cache'
import { createClientError } from '@workspace/client-core/errors'
import type {
  ConnectionError,
  EnvironmentId,
  HealthDescriptor,
  MachineDefinition,
  MachineConnectionState,
  MachineAuthPrompt,
  Machines,
} from '@workspace/contracts'
import type { EnvironmentPhase } from '@workspace/client-core/environments/utils/connection'
import { createEnvironmentIdentityDriftError } from '@workspace/client-core/environments/utils/structured-errors'
import { canonicalServerOrigin } from '@workspace/client-core/transport/client'
import {
  selectEnvironmentEntry,
  selectOriginForEnvironmentId,
  selectPrimaryEnvironment,
  selectServerConnection,
} from '@workspace/client-core/environments/state/store'
import { createStore } from 'zustand/vanilla'
import { createChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import type { ChatSessionRuntime } from '@/lib/chat-session/state/session-runtime'
import { registerChatTransport, transportFor } from '@/lib/chat-session/state/active-transports'
import {
  primaryServerOrigin,
  replaceEnvironmentEndpoint,
  serverEndpoint,
} from '@/lib/environments/client'
import { useEnvironmentsStore } from '@/lib/environments/store'
import { primaryQueryClient, queryClientFor } from '@/lib/environments/state/query-clients'
import { disposeSettingsOwner } from '@/lib/settings-owner/state/owner-registry'
import {
  environmentMutationKeys,
  serverUpdateScope,
  type MachineMutationAction,
} from '@/lib/environments/utils/mutation-keys'
import { runMutation } from '@/lib/requests/mutations/run'
import { environmentScopedStorage } from '@/lib/environments/state/scoped-storage'
import { readEnvironmentDescriptor } from '@/lib/environments/state/descriptor'
import { createClientInvariantError } from '@/lib/errors/structured-errors'
import { toConnectionError } from '@/lib/errors/client-error-taxonomy'
import { createEnvironmentRecovery } from '@/state/environment-recovery'
import { initializeEnvironmentPersistence } from '@/state/environment-persistence'
import { readConnectedMachines, writeConnectedMachines } from '@/state/connected-machines'
import {
  answerMachineAuth,
  connectSshMachine,
  disconnectSshMachine,
  updateSshServer,
} from '@/lib/environments/machine-client'
import { startMachineEvents } from '@/state/machine-events'
import { createConnectionNotices } from '@/state/connection-notices'
import { replacePrimaryIdentity } from '@/state/primary-identity'

export type ConnectedMachine = {
  readonly name: string
  readonly config: MachineDefinition
  readonly phase: EnvironmentPhase
  readonly lastError: ConnectionError | null
  readonly lastErrorAt: number | null
  readonly environmentId: EnvironmentId | null
  readonly origin: string | null
  readonly endpoint: string | null
}

type ConnectionResult = 'connected' | 'failed' | 'cancelled'

type MachineFailure = { readonly phase: EnvironmentPhase; readonly error: ConnectionError }

type ResolvedMachine = {
  readonly origin: string
  readonly descriptor: HealthDescriptor
  readonly localPort: number | null
}

type LiveConnection = {
  readonly origin: string
  readonly transport: ChatSessionRuntime
  readonly stop: () => void
}

export function createEnvironmentConnections({
  createTransport = createChatSessionRuntime,
}: {
  readonly createTransport?: (origin: string) => ChatSessionRuntime
} = {}) {
  const store = createStore<{ machines: readonly ConnectedMachine[] }>(() => ({ machines: [] }))
  const notices = createConnectionNotices()
  const authStore = createStore<{
    prompt: MachineAuthPrompt | null
    pending: boolean
    error: string | null
  }>(() => ({ prompt: null, pending: false, error: null }))
  const desired = new Set(readConnectedMachines())
  let cachedBindings = readCachedEnvironmentBindings(['local'].concat(Array.from(desired)))
  const connections = new Map<EnvironmentId, LiveConnection>()
  const attempts = new Map<string, AbortController>()
  const pendingConnections = new Map<string, Promise<ConnectionResult>>()
  const cancelledAuthentication = new Set<string>()
  let authResponse: AbortController | null = null
  let recovery: ReturnType<typeof createEnvironmentRecovery> | null = null
  let unsubscribeEvents: (() => void) | null = null
  let started = false

  function machineFor(name: string) {
    const machine = store.getState().machines.find((entry) => entry.name === name)
    if (machine) return machine
    throw createClientInvariantError(`Machine ${name} is no longer configured.`)
  }
  function update(name: string, change: Partial<Omit<ConnectedMachine, 'name' | 'config'>>) {
    if (change.phase === 'live' || change.phase === 'idle') notices.reset(`machine:${name}`)
    store.setState(({ machines }) => ({
      machines: machines.map((entry) => (entry.name === name ? { ...entry, ...change } : entry)),
    }))
  }
  function phase(name: string, next: EnvironmentPhase, error: ConnectionError | null = null) {
    const machine = store.getState().machines.find((entry) => entry.name === name)
    if (!machine) return
    update(name, {
      phase: next,
      lastError: error,
      lastErrorAt: error ? Date.now() : machine.lastErrorAt,
    })
    if (machine.origin && !hasAnotherOwner(machine))
      useEnvironmentsStore.getState().setPhase(machine.origin, next, error)
  }
  function stopConnection(environmentId: EnvironmentId) {
    const connection = connections.get(environmentId)
    if (!connection) return
    connections.delete(environmentId)
    connection.stop()
  }
  function observePhase(
    environmentId: EnvironmentId,
    origin: string,
    next: EnvironmentPhase,
    error: ConnectionError | null,
  ) {
    useEnvironmentsStore.getState().setPhase(origin, next, error)
    const actual = useEnvironmentsStore.getState().entries[origin]?.phase ?? next
    if (origin === primaryServerOrigin() && actual === 'live') notices.reset('primary')
    for (const machine of store.getState().machines) {
      if (machine.environmentId !== environmentId || !desired.has(machine.name)) continue
      if (
        attempts.has(machine.name) ||
        machine.phase === 'identity-drift' ||
        machine.phase === 'blocked'
      )
        continue
      update(machine.name, {
        phase: actual,
        lastError: error,
        lastErrorAt: error ? Date.now() : machine.lastErrorAt,
      })
      if (machine.config.kind !== 'ssh') continue
      if (actual === 'live') recovery?.forget(machine.name)
      if (actual === 'reconnecting' || actual === 'offline') recovery?.schedule(machine.name)
      if (actual === 'blocked' || actual === 'identity-drift')
        recovery?.schedule(machine.name, true)
    }
  }
  function retain(origin: string, descriptor: HealthDescriptor, replace = false) {
    const environmentId = descriptor.environmentId
    const owner =
      selectOriginForEnvironmentId(useEnvironmentsStore.getState(), environmentId) ?? origin
    useEnvironmentsStore.getState().recordDescriptor(owner, descriptor)
    if (connections.has(environmentId) && !replace) return owner
    stopConnection(environmentId)
    replaceEnvironmentEndpoint(owner, origin)
    queryClientFor(owner).setQueryData(environmentQueryKeys.descriptor, descriptor)
    initializeEnvironmentPersistence(environmentScopedStorage(environmentId))
    const transport = createTransport(owner)
    const unregister = registerChatTransport(transport)
    let lastPhase = transport.store.getState().phase
    let lastError = transport.store.getState().connectionError
    const unsubscribePhase = transport.store.subscribe((state) => {
      if (state.phase === lastPhase && state.connectionError === lastError) return
      lastPhase = state.phase
      lastError = state.connectionError
      if (state.phase === 'idle') return
      observePhase(environmentId, owner, state.phase, state.connectionError)
    })
    transport.start()
    connections.set(environmentId, {
      origin: owner,
      transport,
      stop: () => {
        unsubscribePhase()
        unregister()
      },
    })
    return owner
  }
  function serverHasPrimaryIdentity(environmentId: EnvironmentId) {
    return (
      selectPrimaryEnvironment(useEnvironmentsStore.getState())?.environmentId === environmentId
    )
  }
  async function resolveMachine(
    machine: ConnectedMachine,
    signal: AbortSignal,
  ): Promise<ResolvedMachine | { readonly failure: MachineFailure }> {
    if (machine.config.kind === 'origin') {
      const origin = canonicalServerOrigin(machine.config.url)
      const descriptor = await readEnvironmentDescriptor(
        origin,
        AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      )
      return { origin, descriptor, localPort: null }
    }
    const state = await connectSshMachine(machine.name, signal)
    signal.throwIfAborted()
    if (state.phase !== 'live') return { failure: sshFailure(state) }
    return state
  }
  function runMachineMutation<T>(
    action: MachineMutationAction,
    name: string,
    work: () => Promise<T>,
  ) {
    return runMutation(
      primaryQueryClient(),
      {
        mutationFn: work,
        mutationKey: environmentMutationKeys.machine(action, name),
      },
      undefined,
    )
  }

  function connectMachine(name: string): Promise<ConnectionResult> {
    if (!started) return Promise.resolve('cancelled')
    const pending = pendingConnections.get(name)
    if (pending) return pending
    cancelledAuthentication.delete(name)
    const abort = new AbortController()
    attempts.set(name, abort)
    let begun: ConnectedMachine | ConnectionResult
    try {
      begun = beginConnection(name, abort)
    } catch (error) {
      return Promise.reject(error)
    }
    if (typeof begun === 'string') return Promise.resolve(begun)
    const machine = begun
    return trackConnection(
      name,
      runMachineMutation('connect', name, () => performConnection(name, machine, abort)),
    )
  }

  function trackConnection(name: string, work: Promise<ConnectionResult>) {
    const pending = work.finally(() => {
      if (pendingConnections.get(name) === pending) pendingConnections.delete(name)
    })
    pendingConnections.set(name, pending)
    return pending
  }

  function beginConnection(
    name: string,
    abort: AbortController,
  ): ConnectedMachine | ConnectionResult {
    if (abort.signal.aborted) return 'cancelled'
    const machine = machineFor(name)
    desired.add(name)
    writeConnectedMachines(desired)
    restoreCachedConnections()
    if (machine.phase === 'live' && machine.environmentId && connections.has(machine.environmentId))
      return 'connected'
    phase(name, machine.config.kind === 'ssh' ? 'launching' : 'connecting')
    return machine
  }

  async function performConnection(
    name: string,
    machine: ConnectedMachine,
    abort: AbortController,
  ): Promise<ConnectionResult> {
    const event = createWideEventScope({
      action: 'environment.connect',
      area: 'environments',
      machine: name,
      environmentId: machine.environmentId,
    })
    try {
      const result = await resolveMachine(machine, abort.signal)
      abort.signal.throwIfAborted()
      if ('failure' in result) {
        const cause = createClientError({ ...result.failure.error, status: 502 })
        return failConnection(name, event, result.failure, cause)
      }
      if (machine.environmentId && machine.environmentId !== result.descriptor.environmentId)
        throw createEnvironmentIdentityDriftError(
          result.origin,
          machine.environmentId,
          result.descriptor.environmentId,
        )
      const existingOwner = selectOriginForEnvironmentId(
        useEnvironmentsStore.getState(),
        result.descriptor.environmentId,
      )
      if (!serverHasPrimaryIdentity(result.descriptor.environmentId))
        useEnvironmentsStore.getState().describeMachine(existingOwner ?? result.origin, {
          name,
          kind: machine.config.kind,
          label: machine.config.label ?? name,
          localPort: result.localPort,
        })
      useEnvironmentsStore.getState().recordDescriptor(result.origin, result.descriptor)
      event.set({ environmentId: result.descriptor.environmentId, outcome: 'connected' })
      const replaceEndpoint =
        machine.origin !== null &&
        machine.endpoint === serverEndpoint(machine.origin) &&
        result.origin !== machine.endpoint &&
        !serverHasPrimaryIdentity(result.descriptor.environmentId)
      const origin = retain(result.origin, result.descriptor, replaceEndpoint)
      const currentPhase =
        selectEnvironmentEntry(useEnvironmentsStore.getState(), origin)?.phase ?? 'connecting'
      update(name, {
        origin,
        endpoint: result.origin,
        environmentId: result.descriptor.environmentId,
        phase: currentPhase,
        lastError: null,
      })
      recordEnvironmentCacheBinding(environmentScopedStorage(result.descriptor.environmentId), {
        names: [name],
        origin: result.origin,
        descriptor: result.descriptor,
      })
      recovery?.forget(name)
      return 'connected'
    } catch (error) {
      if (abort.signal.aborted) return 'cancelled'
      const failure = {
        phase: failurePhaseOf(error),
        error: toConnectionError(error, `Cannot connect to ${name}.`),
      }
      return failConnection(name, event, failure, error)
    } finally {
      event.end({ cancelled: abort.signal.aborted })
      if (attempts.get(name) === abort) attempts.delete(name)
    }
  }
  function failConnection(
    name: string,
    event: ReturnType<typeof createWideEventScope>,
    failure: MachineFailure,
    cause: unknown,
  ): ConnectionResult {
    event.error(cause)
    event.set({ outcome: failure.phase, errorCode: failure.error.code })
    phase(name, failure.phase, failure.error)
    recovery?.schedule(name, failure.phase !== 'offline')
    return 'failed'
  }
  function releaseConnection(machine: ConnectedMachine) {
    if (!machine.environmentId) return
    if (!hasAnotherOwner(machine)) {
      stopConnection(machine.environmentId)
      return
    }
    if (serverHasPrimaryIdentity(machine.environmentId) || !machine.origin) return
    if (serverEndpoint(machine.origin) !== machine.endpoint) return
    const replacement = store
      .getState()
      .machines.find(
        (other) =>
          other.name !== machine.name &&
          desired.has(other.name) &&
          other.environmentId === machine.environmentId &&
          other.endpoint !== null,
      )
    if (!replacement?.endpoint) return
    const descriptor = useEnvironmentsStore.getState().entries[replacement.endpoint]?.descriptor
    if (descriptor) retain(replacement.endpoint, descriptor, true)
  }

  function replaceMachineConfiguration(machine: ConnectedMachine): Promise<ConnectionResult> {
    if (!started || !desired.has(machine.name)) return Promise.resolve('cancelled')
    attempts.get(machine.name)?.abort()
    const abort = new AbortController()
    attempts.set(machine.name, abort)
    recovery?.forget(machine.name)
    phase(machine.name, 'reconnecting')
    releaseConnection(machine)
    return trackConnection(
      machine.name,
      runMachineMutation('connect', machine.name, () => replaceConfiguration(machine, abort)),
    )
  }

  async function replaceConfiguration(
    machine: ConnectedMachine,
    abort: AbortController,
  ): Promise<ConnectionResult> {
    try {
      if (machine.config.kind === 'ssh') await disconnectSshMachine(machine.name)
      if (abort.signal.aborted || !started || !desired.has(machine.name)) return 'cancelled'
      const begun = beginConnection(machine.name, abort)
      if (typeof begun === 'string') return begun
      return await performConnection(machine.name, begun, abort)
    } catch (error) {
      if (abort.signal.aborted) return 'cancelled'
      phase(machine.name, 'offline', toConnectionError(error, `Cannot reconnect ${machine.name}.`))
      recovery?.schedule(machine.name)
      return 'failed'
    } finally {
      if (attempts.get(machine.name) === abort) attempts.delete(machine.name)
    }
  }

  async function disconnectMachine(name: string) {
    const machine = store.getState().machines.find((entry) => entry.name === name)
    desired.delete(name)
    writeConnectedMachines(desired)
    attempts.get(name)?.abort()
    attempts.delete(name)
    recovery?.forget(name)
    pendingConnections.delete(name)
    if (!machine) return
    releaseConnection(machine)
    if (machine.origin && !hasAnotherOwner(machine))
      useEnvironmentsStore.getState().setPhase(machine.origin, 'offline')
    update(name, { phase: 'idle', lastError: null })
    await runMachineMutation('disconnect', name, async () => {
      try {
        if (machine.config.kind === 'ssh') await disconnectSshMachine(name)
      } catch (error) {
        if (!desired.has(name))
          phase(name, 'offline', toConnectionError(error, `Could not stop ${name}.`))
        throw error
      }
    })
  }
  /** The server connects the machine once its release is installed; this client then attaches. */
  async function updateServer(name: string): Promise<boolean> {
    notices.reset(`machine:${name}`)
    let attached = false
    // Settlement reports the failure on the machine, where its fix and Fix with AI show.
    const settled = await runMutation(
      primaryQueryClient(),
      {
        mutationKey: environmentMutationKeys.machine('update', name),
        scope: serverUpdateScope(name),
        mutationFn: () => updateSshServer(name),
        onSettled: async (state, error) => {
          attached = (await settleServerUpdate(name, state, error)) === 'connected'
        },
      },
      undefined,
    ).then(
      () => true,
      () => false,
    )
    // The machine's phase turns live only once the shell stream delivers, after this resolves.
    return settled && attached
  }
  async function settleServerUpdate(
    name: string,
    state: MachineConnectionState | undefined,
    error: unknown,
  ) {
    if (state?.phase === 'live') return connectMachine(name)
    if (state) return phase(name, state.phase, 'lastError' in state ? state.lastError : null)
    phase(name, 'blocked', toConnectionError(error, `Could not update the server on ${name}.`))
  }
  function cancelMachine(name: string) {
    const prompt = authStore.getState().prompt
    if (prompt?.name === name) return cancelAuthentication(prompt)
    cancelledAuthentication.add(name)
    return disconnectMachine(name)
  }

  function hasAnotherOwner(machine: ConnectedMachine) {
    if (machine.environmentId && serverHasPrimaryIdentity(machine.environmentId)) return true
    return store
      .getState()
      .machines.some(
        (other) =>
          other.name !== machine.name &&
          desired.has(other.name) &&
          other.environmentId === machine.environmentId,
      )
  }
  function machineState(state: MachineConnectionState) {
    if (!desired.has(state.name)) return
    if (state.phase === 'live') return
    if (state.phase === 'launching' || state.phase === 'connecting') {
      if (attempts.has(state.name)) update(state.name, { phase: state.phase, lastError: null })
      return
    }
    phase(state.name, state.phase, 'lastError' in state ? state.lastError : null)
    if (state.phase !== 'offline' && state.phase !== 'blocked' && state.phase !== 'identity-drift')
      return
    const machine = machineFor(state.name)
    if (machine.environmentId && !hasAnotherOwner(machine)) stopConnection(machine.environmentId)
    recovery?.schedule(state.name, state.phase !== 'offline')
  }
  function configureMachines(config: Machines) {
    reconcileMachines(config, 'settings')
  }
  function reconcileMachines(config: Machines, authority: 'mirror' | 'settings') {
    const previous = store.getState().machines
    const removed = previous.filter((entry) => !config[entry.name])
    const changed = previous.filter((entry) => {
      const definition = config[entry.name]
      return definition && !sameConnectionConfiguration(entry.config, definition)
    })
    for (const machine of changed) notices.reset(`machine:${machine.name}`)
    const obsoleteNames =
      authority === 'settings' ? Array.from(desired).filter((name) => !config[name]) : []
    for (const name of obsoleteNames) {
      desired.delete(name)
      attempts.get(name)?.abort()
      attempts.delete(name)
      recovery?.forget(name)
    }
    if (obsoleteNames.length > 0) writeConnectedMachines(desired)
    for (const machine of removed) void disconnectMachine(machine.name)
    store.setState({
      machines: Object.entries(config).map(([name, definition]) => {
        const existing = previous.find((entry) => entry.name === name)
        if (existing) return { ...existing, config: definition }
        const cached = cachedBindings.find((binding) => binding.names.includes(name))
        return {
          name,
          config: definition,
          phase: cached ? 'offline' : 'idle',
          lastError: null,
          lastErrorAt: null,
          environmentId: cached?.descriptor.environmentId ?? null,
          origin: cached?.origin ?? null,
          endpoint: cached?.origin ?? null,
        }
      }),
    })
    const removedIdentities = new Set(
      removed
        .flatMap((machine) => machine.environmentId ?? [])
        .concat(
          cachedBindings
            .filter((binding) => binding.names.some((name) => obsoleteNames.includes(name)))
            .map((binding) => binding.descriptor.environmentId),
        ),
    )
    for (const environmentId of removedIdentities) {
      if (serverHasPrimaryIdentity(environmentId)) continue
      if (store.getState().machines.some((machine) => machine.environmentId === environmentId))
        continue
      stopConnection(environmentId)
      useChatProjectionStore.getState().dropEnvironment(environmentId)
    }
    restoreCachedConnections()
    for (const machine of changed) void replaceMachineConfiguration(machine)
    for (const machine of store.getState().machines) updateMachineLabel(machine)
    if (!started) return
    for (const name of desired) {
      if (config[name]) void connectMachine(name)
    }
  }
  function updateMachineLabel(machine: ConnectedMachine) {
    if (
      !machine.origin ||
      !machine.environmentId ||
      serverHasPrimaryIdentity(machine.environmentId)
    )
      return
    const entry = useEnvironmentsStore.getState().entries[machine.origin]
    if (!entry || entry.name !== machine.name) return
    useEnvironmentsStore.getState().describeMachine(machine.origin, {
      name: machine.name,
      kind: machine.config.kind,
      label: machine.config.label ?? machine.name,
      localPort: entry.localPort,
    })
  }
  /** The page's own server answers with a new identity: forget the old one and reload. */
  function trustPrimary() {
    const connection = selectServerConnection(
      useEnvironmentsStore.getState(),
      primaryServerOrigin(),
    )
    if (connection.phase !== 'identity-drift') return
    replacePrimaryIdentity(connection.expected, connection.received, { asked: true })
  }
  /** Accepts the identity a replaced machine now answers with and drops what was cached for the old one. */
  async function trustMachine(name: string): Promise<ConnectionResult> {
    const machine = machineFor(name)
    notices.reset(`machine:${name}`)
    // A machine that points at another owner's server shares that identity; only its own claim goes.
    if (machine.environmentId && machine.origin && !hasAnotherOwner(machine))
      forgetEnvironment(machine.environmentId, machine.origin)
    update(name, { environmentId: null, lastError: null })
    return connectMachine(name)
  }
  function forgetEnvironment(environmentId: EnvironmentId, origin: string) {
    stopConnection(environmentId)
    cachedBindings = cachedBindings.filter(
      (binding) => binding.descriptor.environmentId !== environmentId,
    )
    useChatProjectionStore.getState().dropEnvironment(environmentId)
    forgetCachedEnvironment(environmentId)
    const environments = useEnvironmentsStore.getState()
    for (const entry of Object.values(environments.entries)) {
      if (entry.origin === origin || entry.environmentId === environmentId)
        environments.forgetIdentity(entry.origin)
    }
    const queryClient = queryClientFor(origin)
    disposeSettingsOwner(queryClient)
    queryClient.removeQueries()
  }
  async function retryPrimary(): Promise<void> {
    if (!started || attempts.has('@primary')) return
    const origin = primaryServerOrigin()
    const abort = new AbortController()
    attempts.set('@primary', abort)
    useEnvironmentsStore.getState().setPhase(origin, 'connecting')
    try {
      const descriptor = await readEnvironmentDescriptor(
        origin,
        AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]),
      )
      abort.signal.throwIfAborted()
      retain(origin, descriptor, true)
      recordEnvironmentCacheBinding(environmentScopedStorage(descriptor.environmentId), {
        names: ['local'],
        origin,
        descriptor,
      })
      recovery?.forget('@primary')
    } catch (error) {
      if (abort.signal.aborted) return
      useEnvironmentsStore
        .getState()
        .setPhase(
          origin,
          'offline',
          toConnectionError(error, 'Cannot connect to the local machine.'),
        )
      const phase = useEnvironmentsStore.getState().entries[origin]?.phase
      recovery?.schedule('@primary', phase === 'blocked' || phase === 'identity-drift')
    } finally {
      if (attempts.get('@primary') === abort) attempts.delete('@primary')
    }
  }
  function restoreCachedConnections() {
    for (const binding of cachedBindings) {
      const configuredNames = binding.names.filter(
        (name) =>
          desired.has(name) && store.getState().machines.some((machine) => machine.name === name),
      )
      const isPrimary = binding.names.includes('local') && binding.origin === primaryServerOrigin()
      if (!isPrimary && configuredNames.length === 0) continue
      const environmentId = binding.descriptor.environmentId
      const restored = useEnvironmentsStore
        .getState()
        .restoreDescriptor(binding.origin, binding.descriptor)
      if (!restored) continue
      const storage = environmentScopedStorage(environmentId)
      initializeEnvironmentPersistence(storage)
      const existing = transportFor(environmentId)
      if (existing) continue
      if (binding.origin !== primaryServerOrigin())
        useEnvironmentsStore.getState().describeMachine(binding.origin, {
          name: configuredNames[0] ?? 'local',
          kind: 'origin',
          label: binding.descriptor.label,
          localPort: null,
        })
      useEnvironmentsStore.getState().setPhase(binding.origin, 'connecting')
      const transport = createTransport(binding.origin)
      transport.close()
      registerChatTransport(transport)
    }
  }
  reconcileMachines(readSettingsMirror()['environments.machines'], 'mirror')

  async function answerAuth(prompt: MachineAuthPrompt, response: string | null) {
    if (authStore.getState().prompt?.id !== prompt.id) return
    if (response === null) return cancelAuthentication(prompt)
    if (authStore.getState().pending) return
    const abort = new AbortController()
    authResponse = abort
    authStore.setState({ pending: true, error: null })
    try {
      await runMachineMutation('auth', prompt.name, () =>
        answerMachineAuth(prompt, response, abort.signal),
      )
      if (authStore.getState().prompt?.id !== prompt.id) return
      authStore.setState({ prompt: null, pending: false, error: null })
    } catch {
      if (authStore.getState().prompt?.id !== prompt.id) return
      authStore.setState({ pending: false, error: 'Could not submit the SSH response. Try again.' })
    } finally {
      if (authResponse === abort) authResponse = null
    }
  }

  async function cancelAuthentication(prompt: MachineAuthPrompt) {
    authResponse?.abort()
    authStore.setState({ prompt: null, pending: false, error: null })
    cancelledAuthentication.add(prompt.name)
    const event = createWideEventScope({
      action: 'machine.auth.cancel',
      area: 'environments',
      machine: prompt.name,
    })
    try {
      await disconnectMachine(prompt.name)
    } catch (error) {
      event.error(error)
    }
    await answerMachineAuth(prompt, null).catch(() => undefined)
    event.end()
  }

  async function rejectCancelledPrompt(prompt: MachineAuthPrompt) {
    const event = createWideEventScope({
      action: 'machine.auth.reject',
      area: 'environments',
      machine: prompt.name,
    })
    try {
      await disconnectMachine(prompt.name)
      await answerMachineAuth(prompt, null)
    } catch (error) {
      event.error(error)
    } finally {
      event.end()
    }
  }

  function start() {
    if (started) return
    started = true
    recovery = createEnvironmentRecovery(async (name) => {
      if (name === '@primary') return retryPrimary()
      if (desired.has(name)) await connectMachine(name)
    })
    unsubscribeEvents = startMachineEvents((event) => {
      if (event.kind === 'state') return machineState(event.state)
      if (event.prompt && cancelledAuthentication.has(event.prompt.name)) {
        void rejectCancelledPrompt(event.prompt)
        return
      }
      authStore.setState({ prompt: event.prompt, pending: false, error: null })
    })
    // Cached identities prepare the workbench; only fresh health may open its transport.
    void retryPrimary()
    for (const machine of store.getState().machines) {
      if (desired.has(machine.name)) void connectMachine(machine.name)
    }
  }
  function stop() {
    started = false
    unsubscribeEvents?.()
    unsubscribeEvents = null
    authResponse?.abort()
    authStore.setState({ prompt: null, pending: false, error: null })
    recovery?.dispose()
    recovery = null
    for (const attempt of attempts.values()) attempt.abort()
    attempts.clear()
    pendingConnections.clear()
    for (const environmentId of connections.keys()) stopConnection(environmentId)
  }
  return {
    store,
    notices,
    authStore,
    answerAuth,
    start,
    stop,
    configureMachines,
    connectMachine,
    disconnectMachine,
    updateServer,
    cancelMachine,
    retryPrimary,
    trustPrimary,
    trustMachine,
    retryMachine: async (name: string) => {
      notices.reset(`machine:${name}`)
      const machine = machineFor(name)
      if (machine.environmentId && !hasAnotherOwner(machine)) stopConnection(machine.environmentId)
      phase(name, 'reconnecting')
      await connectMachine(name)
    },
    originFor: (environmentId: EnvironmentId) =>
      selectOriginForEnvironmentId(useEnvironmentsStore.getState(), environmentId),
  }
}
export type EnvironmentConnections = ReturnType<typeof createEnvironmentConnections>

function sameConnectionConfiguration(left: MachineDefinition, right: MachineDefinition) {
  if (left.kind === 'origin' && right.kind === 'origin') {
    return canonicalServerOrigin(left.url) === canonicalServerOrigin(right.url)
  }
  if (left.kind !== 'ssh' || right.kind !== 'ssh') return false
  return left.target === right.target && left.remotePort === right.remotePort
}

/** The server already decided the phase; its catalog error is what the machine keeps. */
function sshFailure(state: Exclude<MachineConnectionState, { phase: 'live' }>): MachineFailure {
  if ('lastError' in state) return { phase: state.phase, error: state.lastError }
  return {
    phase: 'offline',
    error: { code: 'MACHINE_CONNECTION_FAILED', message: 'The SSH machine has not connected.' },
  }
}

function failurePhaseOf(error: unknown): EnvironmentPhase {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : null
  if (code === 'ENVIRONMENT_IDENTITY_DRIFT') return 'identity-drift'
  if (code === 'ENVIRONMENT_PROTOCOL_MISMATCH') return 'blocked'
  return 'offline'
}

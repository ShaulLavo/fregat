import { createStore } from 'zustand/vanilla'
import { readCachedEnvironmentBindings } from '@/lib/environments/state/binding-cache'
import { createBootRuntime } from '@/state/bootstrap-runtime'
import type { ApplicationRuntime } from '@/state/application-runtime'
import type { createNavigation } from '@/state/navigation'
import { createAgentErrorActions } from '@/lib/error-feedback/fix-with-agent'
import { bindErrorToastAction } from '@/lib/error-feedback/toast-error'
import { primaryServerOrigin } from '@/lib/environments/client'
import { useEnvironmentsStore } from '@/lib/environments/store'
import { readEnvironmentDescriptor } from '@/lib/environments/state/descriptor'
import { extractFsErrorCode, toConnectionError } from '@/lib/errors/client-error-taxonomy'
import { selectServerConnection } from '@workspace/client-core/environments/state/store'
import { replacePrimaryIdentity } from '@/state/primary-identity'

type BootstrapState = {
  readonly application: ApplicationRuntime | null
  readonly error: string | null
  /** The machine answered, and lets this device in once it is paired. */
  readonly unpaired: boolean
}

// Prepared before createRoot. React's effect replay must never destroy retained documents.
export function createBootstrap(
  navigation: ReturnType<typeof createNavigation>,
  {
    reload,
    initialSession = 'restore',
  }: {
    readonly reload?: () => void
    readonly initialSession?: 'restore' | 'list'
  } = {},
) {
  const unbindErrorToastAction = bindErrorToastAction(
    createAgentErrorActions(navigation).fixWithAgent,
  )
  const store = createStore<BootstrapState>(() => ({
    application: prepareCachedRuntime(navigation, initialSession),
    error: null,
    unpaired: false,
  }))
  let abort: AbortController | null = null
  let detach: (() => void) | undefined
  let disposed = false
  let generation = 0
  let replacingIdentity = false
  // Any path can meet the replacement first: boot health, the gate's query, or a socket handshake.
  const stopIdentityWatch = useEnvironmentsStore.subscribe((state) => {
    const connection = selectServerConnection(state, primaryServerOrigin())
    if (connection.phase !== 'identity-drift' || replacingIdentity) return
    replacingIdentity = replacePrimaryIdentity(connection.expected, connection.received, { reload })
  })

  function start() {
    if (abort || disposed) return
    generation += 1
    const controller = new AbortController()
    abort = controller
    const prepared = store.getState().application
    if (prepared) {
      detach = navigation.attach(prepared)
      prepared.start()
    }
    useEnvironmentsStore.getState().setPhase(primaryServerOrigin(), 'connecting')
    void readEnvironmentDescriptor(
      primaryServerOrigin(),
      AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    )
      .then((descriptor) => {
        if (controller.signal.aborted) return
        const application =
          store.getState().application ??
          createBootRuntime(descriptor, navigation.initial, { initialSession })
        if (!detach) detach = navigation.attach(application)
        application.start()
        store.setState({ application, error: null })
      })
      .catch((cause) => {
        if (controller.signal.aborted) return
        const failure = toConnectionError(cause, 'Cannot connect to the local machine.')
        if (replacingIdentity) return
        if (extractFsErrorCode(cause) === 'DEVICE_NOT_PAIRED') {
          detach?.()
          detach = undefined
          store.getState().application?.dispose()
          store.setState({ application: null, error: null, unpaired: true })
          return
        }
        const phase = useEnvironmentsStore.getState().entries[primaryServerOrigin()]?.phase
        if (phase === 'identity-drift' || phase === 'blocked') {
          detach?.()
          detach = undefined
          store.getState().application?.dispose()
          store.setState({ application: null, error: failure.message })
          return
        }
        useEnvironmentsStore.getState().setPhase(primaryServerOrigin(), 'offline', failure)
        if (!store.getState().application) store.setState({ error: failure.message })
      })
  }

  function stop() {
    abort?.abort()
    abort = null
    detach?.()
    detach = undefined
    const stopped = ++generation
    queueMicrotask(() => {
      if (generation === stopped) dispose()
    })
  }

  function dispose() {
    if (disposed) return
    disposed = true
    unbindErrorToastAction()
    stopIdentityWatch()
    abort?.abort()
    detach?.()
    store.getState().application?.dispose()
  }

  return {
    ...store,
    start,
    stop,
    dispose,
    retry() {
      abort?.abort()
      abort = null
      detach?.()
      detach = undefined
      store.setState({ error: null, unpaired: false })
      start()
    },
  }
}

function prepareCachedRuntime(
  navigation: ReturnType<typeof createNavigation>,
  initialSession: 'restore' | 'list',
) {
  const cached = readCachedEnvironmentBindings(['local']).find(
    (binding) => binding.origin === primaryServerOrigin(),
  )
  if (!cached) return null
  try {
    return createBootRuntime(cached.descriptor, navigation.initial, {
      cached: true,
      initialSession,
    })
  } catch {
    return null
  }
}

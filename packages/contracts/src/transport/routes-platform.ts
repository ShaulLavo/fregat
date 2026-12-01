import type * as v from 'valibot'
import type { EnvironmentId } from '../chat-ids'
import type { ServerInfo } from '../fs-info'
import type { HostResources } from '../host-resources'
import type { LogEventDetail, LogHistoryResult } from '../log-dashboard'
import type { MachineConnectionState, TailnetDiscovery } from '../machine-connections'
import type { PairedDevice, PairingLink, PairingStatus } from '../pairing'
import type { ServerCapabilities, ServerIdentity } from '../server-identity'
import type {
  BusySession,
  LiveCheckVerdict,
  ReleaseInfo,
  ServerRestartInput,
  ServerRestartResult,
  ServerUpdatePhase,
  StagedRelease,
} from '../server-update'
import type { TerminalHostHello } from '../terminal'
import type {
  logEventQuerySchema,
  logHistoryQuerySchema,
  logLiveQuerySchema,
  systemIdentityQuerySchema,
} from './domain-schemas'
import type { RouteEndpoint, ValidatedResponse, ValidationErrorResponse } from './schema'

export type PlatformOs =
  | 'aix'
  | 'android'
  | 'darwin'
  | 'freebsd'
  | 'haiku'
  | 'linux'
  | 'openbsd'
  | 'sunos'
  | 'win32'
  | 'cygwin'
  | 'netbsd'

export type PlatformArch =
  | 'arm'
  | 'arm64'
  | 'ia32'
  | 'loong64'
  | 'mips'
  | 'mipsel'
  | 'ppc64'
  | 'riscv64'
  | 's390x'
  | 'x64'

export type HealthResponse = ServerInfo & {
  ok: true
  environmentId: EnvironmentId
  label: string
  protocolVersion: number
  serverVersion: string
  release: string | null
  capabilities: {
    sessionSettlement: true
    sessionSnooze: true
    sessionPinning: true
    sessionPinReorder: true
    sessionActiveReorder: true
    sessionTitleRegeneration: true
  }
  platform: {
    os: PlatformOs
    arch: PlatformArch
  }
}

export type ReleaseDescriptor = ReleaseInfo & {
  server: ReleaseInfo
  liveCheckRequired: boolean
  terminalHost: TerminalHostHello | null
  phase: ServerUpdatePhase
  pending: StagedRelease | null
  liveCheck: LiveCheckVerdict | null
  busy: BusySession[]
}

export type SystemTransportRoutes = {
  health: {
    get: RouteEndpoint<{
      response: { 200: HealthResponse }
    }>
  }
  release: {
    get: RouteEndpoint<{
      response: { 200: ReleaseDescriptor }
    }>
  }
  server: {
    restart: {
      post: RouteEndpoint<{
        body: ServerRestartInput
        response: ValidatedResponse<ServerRestartResult>
      }>
    }
  }
  system: {
    identity: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof systemIdentityQuerySchema>
        response: ValidatedResponse<ServerIdentity>
      }>
    }
    capabilities: {
      get: RouteEndpoint<{
        response: { 200: ServerCapabilities }
      }>
    }
  }
}

export type MachinesTransportRoutes = {
  machines: {
    resources: {
      get: RouteEndpoint<{
        response: ValidatedResponse<HostResources>
      }>
    }
    'tailnet-hosts': {
      get: RouteEndpoint<{
        response: ValidatedResponse<TailnetDiscovery>
      }>
    }
    'ssh-hosts': {
      get: RouteEndpoint<{
        response: ValidatedResponse<{ hosts: string[] }>
      }>
    }
    events: {
      get: RouteEndpoint<{
        response: { 200: Response }
      }>
    }
    ':name': {
      connect: {
        post: RouteEndpoint<{
          params: { name: string }
          response: ValidatedResponse<MachineConnectionState>
        }>
      }
      update: {
        post: RouteEndpoint<{
          params: { name: string }
          response: ValidatedResponse<MachineConnectionState>
        }>
      }
      disconnect: {
        post: RouteEndpoint<{
          params: { name: string }
          response: ValidatedResponse<{ ok: boolean }>
        }>
      }
      auth: {
        post: RouteEndpoint<{
          params: { name: string }
          response: ValidatedResponse<{ ok: boolean }>
        }>
      }
    }
  }
}

export type DevicesTransportRoutes = {
  pairing: {
    status: {
      get: RouteEndpoint<{
        response: ValidatedResponse<PairingStatus>
      }>
    }
    claim: {
      post: RouteEndpoint<{
        response: ValidatedResponse<{ deviceId: string }>
      }>
    }
    links: {
      post: RouteEndpoint<{
        response: ValidatedResponse<PairingLink>
      }>
    }
    devices: {
      get: RouteEndpoint<{
        response: ValidatedResponse<{ devices: PairedDevice[] }>
      }>
      ':id': {
        delete: RouteEndpoint<{
          params: { id: string }
          response: ValidatedResponse<{ removed: boolean }>
        }>
      }
    }
  }
}

export type ObservabilityTransportRoutes = {
  _log: {
    ingest: {
      post: RouteEndpoint<{
        response: {
          204: undefined
          400: { error: { message: string } }
          422: ValidationErrorResponse
        }
      }>
    }
    dashboard: {
      history: {
        get: RouteEndpoint<{
          query: v.InferOutput<typeof logHistoryQuerySchema>
          response: ValidatedResponse<LogHistoryResult>
        }>
      }
      event: {
        get: RouteEndpoint<{
          query: v.InferOutput<typeof logEventQuerySchema>
          response: {
            200: LogEventDetail
            404: { error: { message: string } }
            422: ValidationErrorResponse
          }
        }>
      }
      live: {
        get: RouteEndpoint<{
          query: v.InferOutput<typeof logLiveQuerySchema>
          response: ValidatedResponse<Response>
        }>
      }
    }
  }
}

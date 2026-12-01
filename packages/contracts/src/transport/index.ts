export * from './domain-schemas'
export * from './fonts-schemas'
export * from './fs-schemas'
export * from './git-schemas'
export type {
  FontsTransportRoutes,
  PushTransportRoutes,
  SettingsTransportRoutes,
  ThemesTransportRoutes,
  WallpaperTransportRoutes,
} from './routes-appearance'
export type {
  AgentReviewTransportRoutes,
  AttachmentsTransportRoutes,
  OrchestrationTransportRoutes,
  ProviderTransportRoutes,
} from './routes-orchestration'
export type {
  DevicesTransportRoutes,
  HealthResponse,
  MachinesTransportRoutes,
  ObservabilityTransportRoutes,
  PlatformArch,
  PlatformOs,
  ReleaseDescriptor,
  SystemTransportRoutes,
} from './routes-platform'
export type {
  FsTransportRoutes,
  GitTransportRoutes,
  LspTransportRoutes,
  TerminalTransportRoutes,
} from './routes-workspace'
export type {
  RouteEndpoint,
  ValidatedResponse,
  ValidationErrorResponse,
  WsEndpoint,
} from './schema'

import type {
  FontsTransportRoutes,
  PushTransportRoutes,
  SettingsTransportRoutes,
  ThemesTransportRoutes,
  WallpaperTransportRoutes,
} from './routes-appearance'
import type {
  AgentReviewTransportRoutes,
  AttachmentsTransportRoutes,
  OrchestrationTransportRoutes,
  ProviderTransportRoutes,
} from './routes-orchestration'
import type {
  DevicesTransportRoutes,
  MachinesTransportRoutes,
  ObservabilityTransportRoutes,
  SystemTransportRoutes,
} from './routes-platform'
import type {
  FsTransportRoutes,
  GitTransportRoutes,
  LspTransportRoutes,
  TerminalTransportRoutes,
} from './routes-workspace'

/**
 * Complete HTTP and WebSocket route table published independently of `apps/server`.
 *
 * Clients build their Eden Treaty types from this contract, and `apps/server`
 * type-checks its registered Elysia handlers against it so neither side can drift.
 */
export type PlatformTransportRoutes = AgentReviewTransportRoutes &
  AttachmentsTransportRoutes &
  DevicesTransportRoutes &
  FontsTransportRoutes &
  FsTransportRoutes &
  GitTransportRoutes &
  LspTransportRoutes &
  MachinesTransportRoutes &
  ObservabilityTransportRoutes &
  OrchestrationTransportRoutes &
  ProviderTransportRoutes &
  PushTransportRoutes &
  SettingsTransportRoutes &
  SystemTransportRoutes &
  TerminalTransportRoutes &
  ThemesTransportRoutes &
  WallpaperTransportRoutes

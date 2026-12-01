import type * as v from 'valibot'
import type { AgentReviewRequest, AgentReviewResult } from '../agent-review'
import type { AttachmentUploadTicket, MachineFileAttachment } from '../attachment-upload'
import type { ProviderInstanceId, SessionId, WorktreeId } from '../chat-ids'
import type { ChatAttachment } from '../chat-model'
import type { GitFileDiff, GitStatusResult } from '../git'
import type { ClientOrchestrationCommand } from '../orchestration-commands'
import type { ProviderDriverKind } from '../orchestration-runtime'
import type {
  OrchestrationCheckpointHunk,
  OrchestrationRevertCheckpointHunkInput,
  OrchestrationRewindOutcomeResult,
  OrchestrationSessionCheckpointsResult,
  OrchestrationSessionDetailSnapshot,
  OrchestrationSessionTranscript,
  OrchestrationShellSnapshot,
} from '../orchestration-snapshots'
import type {
  OrchestrationDispatchResult,
  OrchestrationSearchSessionsResult,
  OrchestrationWsClientMessage,
  orchestrationSearchSessionsInputSchema,
} from '../orchestration-ws'
import type {
  ProviderAuthResult,
  ProviderBackgroundTasks,
  ProviderCommandCatalog,
  ProviderListResult,
  ProviderLoginAttempt,
  ProviderMcpSignIn,
  ProviderMcpSignInAttempt,
  ProviderSessionGoalState,
  ProviderSessionHooks,
  ProviderSessionMcp,
  ProviderSessionSchedules,
  ProviderUpdateAdvisory,
  ProviderUpdateResult,
  providerMcpSessionOffBodySchema,
  providerMcpSignInFinishBodySchema,
  providerSignInBodySchema,
} from '../provider'
import type {
  ProviderInstanceMcp,
  ProviderMcpAddBody,
  ProviderMcpCopyBody,
  ProviderMcpRemoveBody,
  providerInstanceMcpQuerySchema,
  providerMcpSignInBodySchema,
} from '../provider-mcp'
import type {
  ProviderResetCreditBody,
  ProviderResetCreditResult,
  ProviderUsageHistory,
  ProviderUsageHistoryQuery,
  ProviderUsageResult,
  ProviderUsageSessionTotal,
} from '../provider-usage'
import type { ProviderUsageFeed } from '../provider-usage-feed'
import type { DiscoveryScanResult } from '../session-discovery'
import type {
  orchestrationCheckpointHunksQuerySchema,
  orchestrationFullSessionDiffQuerySchema,
  orchestrationPullRequestSessionBodySchema,
  orchestrationRewindOutcomeQuerySchema,
  orchestrationSessionCheckpointsQuerySchema,
  orchestrationSessionDetailQuerySchema,
  orchestrationSessionImportBodySchema,
  orchestrationTurnDiffQuerySchema,
  orchestrationWorktreePreviewQuerySchema,
  providerAttemptParamsSchema,
  providerCommandCatalogQuerySchema,
  providerInstanceParamsSchema,
  providerMcpAttemptParamsSchema,
  providerMcpServerParamsSchema,
  providerSessionGoalBodySchema,
  providerSessionParamsSchema,
  providerSessionServerParamsSchema,
  providerSessionTaskParamsSchema,
} from './domain-schemas'
import type {
  RouteEndpoint,
  ValidatedResponse,
  ValidationErrorResponse,
  WsEndpoint,
} from './schema'

export type AgentReviewTransportRoutes = {
  'agent-review': {
    post: RouteEndpoint<{
      body: AgentReviewRequest
      response: ValidatedResponse<AgentReviewResult>
    }>
  }
}

export type AttachmentsTransportRoutes = {
  attachments: {
    capabilities: {
      get: RouteEndpoint<{
        response: {
          200: {
            files: boolean
            maxCount: number
            maxImageBytes: number
            maxFileBytes: number
          }
        }
      }>
    }
    uploads: {
      post: RouteEndpoint<{
        response: { 200: AttachmentUploadTicket }
      }>
      'from-machine': {
        post: RouteEndpoint<{
          response: { 200: MachineFileAttachment }
        }>
      }
      ':id': {
        get: RouteEndpoint<{
          params: { id: string }
          response: ValidatedResponse<{ attachment: ChatAttachment; ready: boolean }>
        }>
        put: RouteEndpoint<{
          params: { id: string }
          response: ValidatedResponse<ChatAttachment>
        }>
        delete: RouteEndpoint<{
          params: { id: string }
          response: ValidatedResponse<{ removed: boolean }>
        }>
      }
    }
    ':fileName': {
      get: RouteEndpoint<{
        params: { fileName: string }
        response: {
          200: Response
          404: { error: { message: string } }
          422: ValidationErrorResponse
        }
      }>
    }
  }
}

export type OrchestrationTransportRoutes = {
  orchestration: {
    rpc: {
      subscribe: WsEndpoint<{
        body: OrchestrationWsClientMessage
        response: { 422: ValidationErrorResponse }
      }>
    }
    'session-import': {
      get: RouteEndpoint<{
        response: ValidatedResponse<{
          sources: {
            providerInstanceId: ProviderInstanceId
            label: string | null | undefined
            driverKind: ProviderDriverKind
          }[]
        }>
      }>
      post: RouteEndpoint<{
        body: v.InferOutput<typeof orchestrationSessionImportBodySchema>
        response: ValidatedResponse<DiscoveryScanResult>
      }>
    }
    'pull-request-session': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof orchestrationPullRequestSessionBodySchema>
        response: ValidatedResponse<{
          checkout:
            | { state: 'ready' }
            | { state: 'creation-failed'; errorCode: string }
            | { state: 'cancelled' | 'timed-out' }
            | null
          sessionId: SessionId
          worktreeId: WorktreeId
        }>
      }>
    }
    commands: {
      post: RouteEndpoint<{
        body: ClientOrchestrationCommand
        response: ValidatedResponse<OrchestrationDispatchResult>
      }>
    }
    'worktree-cleanup-preview': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof orchestrationWorktreePreviewQuerySchema>
        response: ValidatedResponse<{
          worktreeId: WorktreeId
          changedFileCount: number
          authorization: {
            expectedHead: string
            expectedStatusFingerprint: string
          }
        }>
      }>
    }
    'worktree-missing-preview': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof orchestrationWorktreePreviewQuerySchema>
        response: ValidatedResponse<{
          worktreeId: WorktreeId
          authorization: {
            canonicalPath: string
            registrationGeneration: number
            pathAbsent: true
            adminAbsent: true
          }
        }>
      }>
    }
    'shell-snapshot': {
      get: RouteEndpoint<{
        response: ValidatedResponse<OrchestrationShellSnapshot>
      }>
    }
    'session-detail': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof orchestrationSessionDetailQuerySchema>
        response: ValidatedResponse<OrchestrationSessionDetailSnapshot>
      }>
    }
    'session-checkpoints': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof orchestrationSessionCheckpointsQuerySchema>
        response: ValidatedResponse<OrchestrationSessionCheckpointsResult>
      }>
    }
    'rewind-outcome': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof orchestrationRewindOutcomeQuerySchema>
        response: ValidatedResponse<OrchestrationRewindOutcomeResult>
      }>
    }
    'session-transcript': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof orchestrationSessionDetailQuerySchema>
        response: ValidatedResponse<OrchestrationSessionTranscript>
      }>
    }
    'session-search': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof orchestrationSearchSessionsInputSchema>
        response: ValidatedResponse<OrchestrationSearchSessionsResult>
      }>
    }
    'turn-diff': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof orchestrationTurnDiffQuerySchema>
        response: ValidatedResponse<GitFileDiff[]>
      }>
    }
    'checkpoint-hunks': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof orchestrationCheckpointHunksQuerySchema>
        response: ValidatedResponse<OrchestrationCheckpointHunk[]>
      }>
      revert: {
        post: RouteEndpoint<{
          body: OrchestrationRevertCheckpointHunkInput
          response: ValidatedResponse<GitStatusResult>
        }>
      }
    }
    'full-session-diff': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof orchestrationFullSessionDiffQuerySchema>
        response: ValidatedResponse<GitFileDiff[]>
      }>
    }
  }
}

export type ProviderTransportRoutes = {
  providers: {
    get: RouteEndpoint<{
      response: ValidatedResponse<ProviderListResult>
    }>
    usage: {
      get: RouteEndpoint<{
        response: ValidatedResponse<ProviderUsageResult>
      }>
      feed: {
        get: RouteEndpoint<{
          response: ValidatedResponse<ProviderUsageFeed>
        }>
      }
      history: {
        get: RouteEndpoint<{
          query: ProviderUsageHistoryQuery
          response: ValidatedResponse<ProviderUsageHistory>
        }>
      }
      sessions: {
        ':sessionId': {
          get: RouteEndpoint<{
            params: v.InferOutput<typeof providerSessionParamsSchema>
            response: ValidatedResponse<ProviderUsageSessionTotal>
          }>
        }
      }
    }
    'mcp-sign-in': {
      ':attemptId': {
        get: RouteEndpoint<{
          params: v.InferOutput<typeof providerMcpAttemptParamsSchema>
          response: ValidatedResponse<ProviderMcpSignInAttempt>
        }>
        post: RouteEndpoint<{
          params: v.InferOutput<typeof providerMcpAttemptParamsSchema>
          body: v.InferOutput<typeof providerMcpSignInFinishBodySchema>
          response: ValidatedResponse<ProviderMcpSignInAttempt>
        }>
      }
    }
    sessions: {
      ':sessionId': {
        'background-tasks': {
          get: RouteEndpoint<{
            params: v.InferOutput<typeof providerSessionParamsSchema>
            response: ValidatedResponse<ProviderBackgroundTasks>
          }>
          ':taskId': {
            stop: {
              post: RouteEndpoint<{
                params: v.InferOutput<typeof providerSessionTaskParamsSchema>
                response: ValidatedResponse<ProviderBackgroundTasks>
              }>
            }
          }
        }
        schedules: {
          get: RouteEndpoint<{
            params: v.InferOutput<typeof providerSessionParamsSchema>
            response: ValidatedResponse<ProviderSessionSchedules>
          }>
        }
        goal: {
          get: RouteEndpoint<{
            params: v.InferOutput<typeof providerSessionParamsSchema>
            response: ValidatedResponse<ProviderSessionGoalState>
          }>
          post: RouteEndpoint<{
            params: v.InferOutput<typeof providerSessionParamsSchema>
            body: v.InferOutput<typeof providerSessionGoalBodySchema>
            response: ValidatedResponse<ProviderSessionGoalState>
          }>
        }
        mcp: {
          get: RouteEndpoint<{
            params: v.InferOutput<typeof providerSessionParamsSchema>
            response: ValidatedResponse<ProviderSessionMcp>
          }>
          ':name': {
            reconnect: {
              post: RouteEndpoint<{
                params: v.InferOutput<typeof providerSessionServerParamsSchema>
                response: ValidatedResponse<ProviderSessionMcp>
              }>
            }
            approve: {
              post: RouteEndpoint<{
                params: v.InferOutput<typeof providerSessionServerParamsSchema>
                response: ValidatedResponse<ProviderSessionMcp>
              }>
            }
            'session-off': {
              post: RouteEndpoint<{
                params: v.InferOutput<typeof providerSessionServerParamsSchema>
                body: v.InferOutput<typeof providerMcpSessionOffBodySchema>
                response: ValidatedResponse<ProviderSessionMcp>
              }>
            }
            'sign-in': {
              post: RouteEndpoint<{
                params: v.InferOutput<typeof providerSessionServerParamsSchema>
                response: ValidatedResponse<ProviderMcpSignIn>
              }>
            }
          }
        }
        hooks: {
          get: RouteEndpoint<{
            params: v.InferOutput<typeof providerSessionParamsSchema>
            response: ValidatedResponse<ProviderSessionHooks>
          }>
        }
      }
    }
    ':providerInstanceId': {
      'reset-credit': {
        post: RouteEndpoint<{
          params: v.InferOutput<typeof providerInstanceParamsSchema>
          body: ProviderResetCreditBody
          response: ValidatedResponse<ProviderResetCreditResult>
        }>
      }
      commands: {
        get: RouteEndpoint<{
          params: v.InferOutput<typeof providerInstanceParamsSchema>
          query: v.InferOutput<typeof providerCommandCatalogQuerySchema>
          response: ValidatedResponse<ProviderCommandCatalog>
        }>
      }
      update: {
        get: RouteEndpoint<{
          params: v.InferOutput<typeof providerInstanceParamsSchema>
          response: ValidatedResponse<ProviderUpdateAdvisory>
        }>
        post: RouteEndpoint<{
          params: v.InferOutput<typeof providerInstanceParamsSchema>
          response: ValidatedResponse<ProviderUpdateResult>
        }>
      }
      auth: {
        get: RouteEndpoint<{
          params: v.InferOutput<typeof providerInstanceParamsSchema>
          response: ValidatedResponse<ProviderAuthResult>
        }>
        login: {
          post: RouteEndpoint<{
            params: v.InferOutput<typeof providerInstanceParamsSchema>
            body: v.InferOutput<typeof providerSignInBodySchema>
            response: ValidatedResponse<ProviderLoginAttempt>
          }>
          ':attemptId': {
            get: RouteEndpoint<{
              params: v.InferOutput<typeof providerAttemptParamsSchema>
              response: ValidatedResponse<ProviderLoginAttempt>
            }>
            cancel: {
              post: RouteEndpoint<{
                params: v.InferOutput<typeof providerAttemptParamsSchema>
                response: ValidatedResponse<ProviderLoginAttempt>
              }>
            }
          }
        }
        logout: {
          post: RouteEndpoint<{
            params: v.InferOutput<typeof providerInstanceParamsSchema>
            response: ValidatedResponse<ProviderAuthResult>
          }>
        }
      }
      mcp: {
        get: RouteEndpoint<{
          params: v.InferOutput<typeof providerInstanceParamsSchema>
          query: v.InferOutput<typeof providerInstanceMcpQuerySchema>
          response: ValidatedResponse<ProviderInstanceMcp>
        }>
        post: RouteEndpoint<{
          params: v.InferOutput<typeof providerInstanceParamsSchema>
          body: ProviderMcpAddBody
          response: { 422: ValidationErrorResponse }
        }>
        ':name': {
          delete: RouteEndpoint<{
            params: v.InferOutput<typeof providerMcpServerParamsSchema>
            body: ProviderMcpRemoveBody
            response: { 422: ValidationErrorResponse }
          }>
          'sign-in': {
            post: RouteEndpoint<{
              params: v.InferOutput<typeof providerMcpServerParamsSchema>
              body: v.InferOutput<typeof providerMcpSignInBodySchema>
              response: ValidatedResponse<ProviderMcpSignIn>
            }>
          }
          copy: {
            post: RouteEndpoint<{
              params: v.InferOutput<typeof providerMcpServerParamsSchema>
              body: ProviderMcpCopyBody
              response: { 422: ValidationErrorResponse }
            }>
          }
        }
      }
    }
  }
}

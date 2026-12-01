import { Elysia } from 'elysia'
import {
  providerBackgroundTasksSchema,
  providerMcpSessionOffBodySchema,
  providerMcpSignInSchema,
  providerSessionHooksSchema,
  providerSessionMcpSchema,
  providerSessionSchedulesSchema,
  providerSessionGoalStateSchema,
} from '@workspace/contracts'
import {
  providerSessionGoalBodySchema,
  providerSessionParamsSchema,
  providerSessionServerParamsSchema,
  providerSessionTaskParamsSchema,
} from '@workspace/contracts/transport'
import type { McpSignInAttempts } from './mcp-sign-in'
import type { ProviderService } from './provider-service'

/** A session's live provider controls: background tasks, schedules, goal, MCP servers and hooks. */
export function sessionControlRoutes(providerService: ProviderService, signIns: McpSignInAttempts) {
  return new Elysia({ name: 'session-control-routes' })
    .get(
      '/providers/sessions/:sessionId/background-tasks',
      ({ params }) => providerService.backgroundTaskRoster(params.sessionId),
      { params: providerSessionParamsSchema, response: providerBackgroundTasksSchema },
    )
    .post(
      '/providers/sessions/:sessionId/background-tasks/:taskId/stop',
      async ({ params }) => {
        await providerService.stopBackgroundTask(params)
        return providerService.backgroundTaskRoster(params.sessionId)
      },
      { params: providerSessionTaskParamsSchema, response: providerBackgroundTasksSchema },
    )
    .get(
      '/providers/sessions/:sessionId/schedules',
      ({ params }) => providerService.sessionSchedules(params.sessionId),
      { params: providerSessionParamsSchema, response: providerSessionSchedulesSchema },
    )
    .get(
      '/providers/sessions/:sessionId/goal',
      ({ params }) => providerService.sessionGoal(params.sessionId),
      { params: providerSessionParamsSchema, response: providerSessionGoalStateSchema },
    )
    .post(
      '/providers/sessions/:sessionId/goal',
      ({ body, params }) =>
        providerService.controlGoal({ action: body.action, sessionId: params.sessionId }),
      {
        body: providerSessionGoalBodySchema,
        params: providerSessionParamsSchema,
        response: providerSessionGoalStateSchema,
      },
    )
    .get(
      '/providers/sessions/:sessionId/mcp',
      ({ params }) => providerService.sessionMcp(params.sessionId),
      {
        params: providerSessionParamsSchema,
        response: providerSessionMcpSchema,
      },
    )
    .post(
      '/providers/sessions/:sessionId/mcp/:name/reconnect',
      ({ params }) => providerService.reconnectMcpServer(params),
      { params: providerSessionServerParamsSchema, response: providerSessionMcpSchema },
    )
    .post(
      '/providers/sessions/:sessionId/mcp/:name/approve',
      ({ params }) => providerService.approveMcpServer(params),
      { params: providerSessionServerParamsSchema, response: providerSessionMcpSchema },
    )
    .post(
      '/providers/sessions/:sessionId/mcp/:name/session-off',
      ({ body, params }) => providerService.setMcpSessionOff({ ...params, off: body.off }),
      {
        body: providerMcpSessionOffBodySchema,
        params: providerSessionServerParamsSchema,
        response: providerSessionMcpSchema,
      },
    )
    .post(
      '/providers/sessions/:sessionId/mcp/:name/sign-in',
      async ({ params }) =>
        signIns.start(params.name, await providerService.signInMcpServer(params)),
      { params: providerSessionServerParamsSchema, response: providerMcpSignInSchema },
    )
    .get(
      '/providers/sessions/:sessionId/hooks',
      ({ params }) => providerService.sessionHooks(params.sessionId),
      {
        params: providerSessionParamsSchema,
        response: providerSessionHooksSchema,
      },
    )
}

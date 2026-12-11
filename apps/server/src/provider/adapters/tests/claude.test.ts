import type { AgentDiagnosticsSource } from '../../../lsp/agent-diagnostics'
import { BackgroundTaskRegistry } from '../../background-liveness'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, assert, beforeAll, describe, expect, it, vi } from 'vitest'
import type {
  CanUseTool,
  Options,
  PermissionUpdate,
  Query,
  SDKActiveGoalMessage,
  SDKMessage,
  SDKRateLimitInfo,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'
import {
  DEFAULT_CLAUDE_PROVIDER_SETTINGS,
  DEFAULT_INTERACTION_MODE,
  approvalRequestIdSchema,
  sessionIdSchema,
  turnIdSchema,
  type ChatAttachment,
  type InteractionMode,
  type ModelSelection,
  type RuntimeMode,
  type SessionId,
} from '@workspace/contracts'
import * as v from 'valibot'
import { writeAttachmentFromDataUrl } from '../../../attachments/store'
import { ClaudeProviderAdapter } from '../claude'
import type { ClaudeHistoryRunner } from '../../claude-discovery'
import { resolveClaudeExecutable } from '../utils/claude-executable'
import {
  FAKE_CLAUDE_EXECUTABLE,
  resolveFakeClaudeExecutable,
  SYNTHETIC_HAIKU,
  SYNTHETIC_OPUS,
} from '../../../../test/factories/claude-models'
import {
  assistantText,
  commandLifecycle,
  FakeClaudeQuery,
  signedInClaudeAuth,
} from '../../../../test/factories/fake-claude-query'
import type {
  ProviderRuntimeEvent,
  ProviderRuntimeStartInput,
  ProviderTurnInput,
} from '../../types'

/**
 * The `claude` binary and the account behind it are the only things mocked here:
 * `createQuery` hands the adapter a `FakeClaudeQuery` (ported from t3code's
 * adapter test) instead of a spawned CLI. Everything else — the attachment blob
 * store, the runtime event stream, the turn bookkeeping — is real app code.
 */

/** A real 1x1 PNG, so the multimodal assertion decodes to actual image bytes. */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
const PNG_BYTES = new Uint8Array(Buffer.from(PNG_BASE64, 'base64'))
const WORKSPACE_ROOT = '/Users/shaul/Desktop/platform'
/** Only the CLI's own id, used where a `system`/`init` message is faked. */
const SESSION_ID = 'ee84050b-1b17-5fe8-9f71-0983f1fceccc'
const SECOND_SESSION_ID = '5d0c3a4e-8f1b-4c2d-9e7a-6b5c4d3e2f10'
const SYSTEM_UUID = '44444444-4444-4444-8444-444444444444'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

type ClaudeHarness = {
  adapter: ClaudeProviderAdapter
  events: ProviderRuntimeEvent[]
  options: Options[]
  /** Capability probes, kept apart so `queries` counts sessions only. */
  probes: Options[]
  prompts: SDKUserMessage[]
  queries: FakeClaudeQuery[]
}

let attachmentsDir = ''

beforeAll(async () => {
  attachmentsDir = await mkdtemp(path.join(tmpdir(), 'platform-claude-attachments-'))
})

afterAll(async () => {
  await rm(attachmentsDir, { force: true, recursive: true })
})

describe('ClaudeProviderAdapter', () => {
  it('pins the native fork entry before the source grows, including a fork of its latest turn', async () => {
    let prompts = 2
    const harness = claudeHarness(true, async () =>
      Array.from({ length: prompts }, (_, index) => [
        { role: 'user', sourceId: `user-${index}`, text: 'Prompt', createdAt: null },
        { role: 'assistant', sourceId: `answer-${index}`, text: 'Answer', createdAt: null },
      ]).flat(),
    )
    const input = sessionStartInput({})
    const fork = await harness.adapter.prepareFork({
      cwd: input.cwd,
      sessionId: input.sessionId,
      providerTurnId: 'user-1',
      conversationId: input.sessionId,
    })
    prompts = 3
    try {
      await harness.adapter.startRuntime({
        ...input,
        sessionId: v.parse(sessionIdSchema, '00000000-0000-4000-8000-000000000123'),
        fork,
      })
      expect(latestOptions(harness)).toMatchObject({
        forkSession: true,
        resume: input.sessionId,
        resumeSessionAt: 'answer-1',
      })
    } finally {
      await harness.adapter.stopAll()
    }
  })

  it('retains a failed-close handle until a later positive query exit', async () => {
    const harness = claudeHarness(false)
    const input = sessionStartInput({})
    await harness.adapter.startRuntime(input)
    vi.useFakeTimers()
    try {
      const stopped = expect(
        harness.adapter.stopRuntime({ sessionId: input.sessionId }),
      ).rejects.toThrow('Claude query exit was not acknowledged.')
      await vi.advanceTimersByTimeAsync(5_000)
      await stopped
      expect(await harness.adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)
      latestQuery(harness).finish()
      await harness.adapter.stopRuntime({ sessionId: input.sessionId })
      expect(latestQuery(harness).closeCalls).toBe(2)
      expect(await harness.adapter.hasRuntime({ sessionId: input.sessionId })).toBe(false)
    } finally {
      vi.useRealTimers()
      latestQuery(harness).finish()
      await harness.adapter.stopAll()
    }
  })

  it('replaces an otherwise compatible query when the caller chooses a new runtime epoch', async () => {
    const harness = claudeHarness()
    const input = sessionStartInput({})
    await harness.adapter.startRuntime(input)
    const originalOptions = latestOptions(harness)
    const replacement = await harness.adapter.startRuntime({
      ...input,
      runtimeEpoch: 'replacement-epoch',
    })
    expect(harness.queries).toHaveLength(2)
    expect(originalOptions.abortController?.signal.aborted).toBe(true)
    expect(replacement.runtimeEpoch).toBe('replacement-epoch')
    await harness.adapter.stopAll()
  })

  it('sends image attachments as base64 content blocks beside the text', async () => {
    const harness = claudeHarness()
    const attachment = imageAttachment()
    await writeAttachmentFromDataUrl({
      attachment: { ...attachment, dataUrl: `data:image/png;base64,${PNG_BASE64}` },
      attachmentsDir,
    })
    const input = providerTurnInput({ attachments: [attachment], messageText: 'look at this' })

    const pending = harness.adapter.sendTurn(input)
    await waitFor(() => harness.prompts.length === 1, 'prompt was never pushed')

    const blocks = contentBlocks(harness.prompts[0])
    expect(blocks).toEqual([
      { text: 'look at this', type: 'text' },
      {
        source: { data: PNG_BASE64, media_type: 'image/png', type: 'base64' },
        type: 'image',
      },
    ])

    const image = blocks[1]
    assert(image.type === 'image' && image.source.type === 'base64', 'second block is not base64')
    expect(new Uint8Array(Buffer.from(image.source.data, 'base64'))).toEqual(PNG_BYTES)

    latestQuery(harness).emit(successResult())
    await pending
    await harness.adapter.stopAll()
  })

  it('reads plan windows through get_usage and says once why a rejected turn waits', async () => {
    const harness = claudeHarness()
    expect(await harness.adapter.readUsage()).toMatchObject({
      kind: 'reading',
      update: {
        planType: 'max',
        windows: [{ id: 'five_hour' }, { id: 'seven_day' }, { id: 'seven_day_fable' }],
      },
    })

    const pending = harness.adapter.sendTurn(providerTurnInput())
    await waitForEvent(harness, 'turn.started')
    latestQuery(harness).emit(initMessage())
    const resetsAt = Math.floor(Date.now() / 1000) + 2 * 3600
    const limited = rateLimitEvent({
      rateLimitType: 'seven_day_overage_included',
      resetsAt,
      status: 'rejected',
    })
    latestQuery(harness).emit(limited)
    latestQuery(harness).emit(limited)
    await waitFor(() => runtimeWarnings(harness).length === 1, 'no limit warning')

    expect((await waitForEvent(harness, 'account.rate-limits.updated')).payload.windows).toEqual([
      expect.objectContaining({ id: 'seven_day_fable', status: 'rejected', usedPercent: null }),
    ])
    expect(runtimeWarnings(harness).map((event) => event.payload.message)).toEqual([
      expect.stringMatching(/^Claude usage limit reached\. The weekly · Fable limit resets in 2h/),
    ])

    latestQuery(harness).emit(successResult())
    await pending
    await harness.adapter.stopAll()
  })

  it('reports the turn usage as an estimate, then the measured window minus the reserve', async () => {
    const harness = claudeHarness()
    const pending = harness.adapter.sendTurn(providerTurnInput())
    await waitForEvent(harness, 'turn.started')
    latestQuery(harness).emit({
      ...successResult(),
      usage: {
        cache_creation_input_tokens: 20,
        cache_read_input_tokens: 11_000,
        input_tokens: 10,
        output_tokens: 300,
        output_tokens_details: { thinking_tokens: 280 },
      },
    } as SDKMessage)
    await pending
    await waitFor(
      () =>
        harness.events.filter((event) => event.type === 'conversation.token-usage.updated')
          .length === 2,
      'both context snapshots',
    )

    const [turn, context] = harness.events.filter(
      (event) => event.type === 'conversation.token-usage.updated',
    )
    expect(turn?.payload).toEqual({
      usage: {
        cachedInputTokens: 11_000,
        cacheWriteTokens: 20,
        estimated: true,
        inputTokens: 10,
        outputTokens: 300,
        reasoningOutputTokens: 280,
        usedTokens: 11_330,
      },
    })
    expect(context?.payload).toEqual({
      usage: {
        compactsAutomatically: true,
        maxTokens: 187_000,
        reserveTokens: 13_000,
        segments: [
          { kind: 'used', name: 'System tools', tokens: 9_000 },
          { kind: 'used', name: 'Messages', tokens: 3_000 },
          { kind: 'deferred', name: 'MCP tools (deferred)', tokens: 21_000 },
        ],
        usedTokens: 12_000,
      },
    })
    await harness.adapter.stopAll()
  })

  it('reports the running per-model totals at each result, scoped by conversation', async () => {
    const harness = claudeHarness()
    const input = providerTurnInput()
    const pending = harness.adapter.sendTurn(input)
    await waitForEvent(harness, 'turn.started')
    latestQuery(harness).emit({
      ...successResult(),
      modelUsage: {
        'claude-opus-5-5': {
          cacheCreationInputTokens: 30,
          cacheReadInputTokens: 400,
          contextWindow: 1_000_000,
          costUSD: 0.42,
          inputTokens: 12,
          maxOutputTokens: 64_000,
          outputTokens: 90,
          thinkingTokens: 40,
          webSearchRequests: 0,
        },
      },
    } as SDKMessage)
    await pending

    expect((await waitForEvent(harness, 'usage.totals')).payload.totals).toEqual([
      {
        cacheReadTokens: 400,
        cacheWriteTokens: 30,
        reportedCache: { readTokens: 400, writeTokens: 30 },
        continuesEarlierTurns: false,
        costUsd: 0.42,
        inputTokens: 12,
        model: 'claude-opus-5-5',
        outputTokens: 90,
        reasoningTokens: 40,
        scope: input.sessionId,
      },
    ])
    await harness.adapter.stopAll()
  })

  it('streams content deltas and only resolves the turn on the result message', async () => {
    const harness = claudeHarness()
    const input = providerTurnInput()
    let resolved = false

    const pending = harness.adapter.sendTurn(input).then(() => {
      resolved = true
    })
    await waitForEvent(harness, 'turn.started')

    const query = latestQuery(harness)
    query.emit(textDelta('Hello '))
    query.emit(textDelta('world'))
    await waitFor(() => contentDeltas(harness).length === 2, 'deltas never arrived')

    expect(resolved).toBe(false)
    expect(contentDeltas(harness)).toEqual([
      expect.objectContaining({
        payload: { contentIndex: 0, delta: 'Hello ', streamKind: 'assistant_text' },
        sessionId: input.sessionId,
        turnId: input.turnId,
        type: 'content.delta',
      }),
      expect.objectContaining({
        payload: { contentIndex: 0, delta: 'world', streamKind: 'assistant_text' },
        type: 'content.delta',
      }),
    ])

    query.emit(successResult())
    await pending

    expect(resolved).toBe(true)
    expect(await waitForEvent(harness, 'turn.completed')).toMatchObject({
      payload: { state: 'completed' },
      sessionId: input.sessionId,
      turnId: input.turnId,
    })
    await harness.adapter.stopAll()
  })

  it('interrupts once and resolves the turn instead of rejecting it', async () => {
    const harness = claudeHarness()
    const input = providerTurnInput()

    const pending = harness.adapter.sendTurn(input)
    await waitForEvent(harness, 'turn.started')

    await harness.adapter.interruptTurn({ sessionId: input.sessionId, turnId: input.turnId })
    const query = latestQuery(harness)
    expect(query.interruptCalls).toBe(1)

    query.emit(interruptedResult())
    await expect(pending).resolves.toBeUndefined()

    expect(await waitForEvent(harness, 'turn.completed')).toMatchObject({
      payload: { state: 'interrupted' },
      turnId: input.turnId,
    })
    await harness.adapter.stopAll()
  })

  it('approves only registered read-only tools from this runtime’s Platform MCP binding', async () => {
    const harness = claudeHarness()
    await harness.adapter.startRuntime({
      ...sessionStartInput({ runtimeMode: 'approval-required' }),
      platformMcp: { token: 'private-token', url: 'http://127.0.0.1:39087/mcp' },
    })
    const canUseTool = latestOptions(harness).canUseTool
    assert(canUseTool)
    const servers = harness.queries.at(-1)?.mcpBindings[0]
    assert(servers)
    const name = Object.keys(servers)[0]!
    try {
      for (const tool of ['read_file', 'workspace_info']) {
        expect(
          await canUseTool(
            `mcp__${name}__${tool}`,
            {},
            {
              ...canUseToolOptions(),
              mcpServer: { name, source: 'dynamic' },
            },
          ),
        ).toEqual({ behavior: 'allow', updatedInput: {} })
      }
      expect(harness.events.filter((event) => event.type === 'request.opened')).toEqual([])
    } finally {
      await harness.adapter.stopAll()
    }
  })

  it.each([
    { binding: false, name: 'platform', source: 'project', tool: 'read_file' },
    { binding: true, name: 'platform__evil', source: 'project', tool: 'delete' },
    { binding: true, name: 'registered', source: 'project', tool: 'read_file' },
    { binding: true, name: 'registered', source: 'user', tool: 'read_file' },
    { binding: true, name: 'registered', source: 'unknown-source', tool: 'read_file' },
    { binding: true, name: 'registered', source: 'dynamic', tool: 'delete' },
    { binding: true, name: 'registered', source: undefined, tool: 'read_file' },
    { binding: true, name: 'platform', source: 'dynamic', tool: 'read_file' },
  ])(
    'asks approval for untrusted MCP provenance $name/$source/$tool with binding=$binding',
    async (testCase) => {
      const harness = claudeHarness()
      const input = sessionStartInput({ runtimeMode: 'approval-required' })
      await harness.adapter.startRuntime({
        ...input,
        ...(testCase.binding
          ? {
              platformMcp: { token: 'private-token', url: 'http://127.0.0.1:39087/mcp' },
            }
          : {}),
      })
      const servers = harness.queries.at(-1)?.mcpBindings[0]
      const name = testCase.name === 'registered' ? Object.keys(servers ?? {})[0]! : testCase.name
      const canUseTool = latestOptions(harness).canUseTool
      assert(canUseTool)
      try {
        const permission = canUseTool(
          `mcp__${name}__${testCase.tool}`,
          {},
          {
            ...canUseToolOptions(),
            ...(testCase.source ? { mcpServer: { name, source: testCase.source } } : {}),
          },
        )
        // Approval creation is synchronous; an auto-allow returns without creating one.
        const opened = harness.events.find((event) => event.type === 'request.opened')
        assert(opened?.type === 'request.opened')
        assert(opened.requestId)
        await harness.adapter.respondApproval({
          decision: 'decline',
          requestId: v.parse(approvalRequestIdSchema, opened.requestId),
          sessionId: input.sessionId,
        })
        expect(await permission).toMatchObject({ behavior: 'deny' })
      } finally {
        await harness.adapter.stopAll()
      }
    },
  )

  it('opens an approval request per canUseTool call and resolves it with the decision', async () => {
    const harness = claudeHarness()
    const sessionId = v.parse(sessionIdSchema, '8d0c6924-9495-5fd9-a04a-08b1e925b65d')
    await harness.adapter.startRuntime(
      sessionStartInput({ runtimeMode: 'approval-required', sessionId }),
    )

    const canUseTool = latestOptions(harness).canUseTool
    assert(canUseTool, 'canUseTool was not passed to the SDK')
    const permission = canUseTool('Bash', { command: 'rm -rf /' }, canUseToolOptions())

    const opened = await waitForEvent(harness, 'request.opened')
    expect(opened).toMatchObject({
      payload: {
        args: { command: 'rm -rf /' },
        detail: 'Bash: rm -rf /',
        requestType: 'command_execution_approval',
      },
      sessionId,
    })
    // No suggestions from the SDK: nothing to remember, so only one-off answers.
    expect(approvalDecisions(opened)).toEqual(['cancel', 'decline', 'accept'])

    const requestId = opened.requestId
    assert(requestId, 'request.opened carried no requestId')
    await expect(
      harness.adapter.respondApproval({
        decision: 'acceptForSession',
        requestId: v.parse(approvalRequestIdSchema, requestId),
        sessionId,
      }),
    ).rejects.toThrow('does not offer that choice')
    await harness.adapter.respondApproval({
      decision: 'accept',
      requestId: v.parse(approvalRequestIdSchema, requestId),
      sessionId,
    })

    await expect(permission).resolves.toEqual({
      behavior: 'allow',
      updatedInput: { command: 'rm -rf /' },
    })
    expect(await waitForEvent(harness, 'request.resolved')).toMatchObject({
      payload: { decision: 'accept' },
      requestId,
    })

    await expect(
      harness.adapter.respondApproval({
        decision: 'accept',
        requestId: v.parse(approvalRequestIdSchema, 'claude:missing'),
        sessionId,
      }),
    ).rejects.toMatchObject({ code: 'provider.REQUEST_GONE' })
    await harness.adapter.stopAll()
  })

  it('reports an approval the SDK aborted as ended, and forgets it', async () => {
    const harness = claudeHarness()
    const sessionId = v.parse(sessionIdSchema, '8d0c6924-9495-5fd9-a04a-08b1e925b65d')
    await harness.adapter.startRuntime(
      sessionStartInput({ runtimeMode: 'approval-required', sessionId }),
    )
    const canUseTool = latestOptions(harness).canUseTool
    assert(canUseTool, 'canUseTool was not passed to the SDK')
    const abort = new AbortController()
    const permission = canUseTool(
      'Bash',
      { command: 'ls' },
      {
        ...canUseToolOptions(),
        signal: abort.signal,
      },
    )
    const opened = await waitForEvent(harness, 'request.opened')
    const requestId = v.parse(approvalRequestIdSchema, opened.requestId)

    abort.abort()

    await expect(permission).resolves.toMatchObject({ behavior: 'deny' })
    expect(await waitForEvent(harness, 'request.resolved')).toMatchObject({
      payload: { resolution: 'ended' },
      requestId,
    })
    await expect(
      harness.adapter.respondApproval({ decision: 'accept', requestId, sessionId }),
    ).rejects.toMatchObject({ code: 'provider.REQUEST_GONE' })
    await harness.adapter.stopAll()
  })

  it('remembers an approval through the SDK suggestions at the chosen destination', async () => {
    const harness = claudeHarness()
    const sessionId = v.parse(sessionIdSchema, '3f9b8a51-2f0e-5c43-9d6e-7c1a4b2e8f10')
    await harness.adapter.startRuntime(
      sessionStartInput({ runtimeMode: 'approval-required', sessionId }),
    )
    const canUseTool = latestOptions(harness).canUseTool
    assert(canUseTool, 'canUseTool was not passed to the SDK')
    const options = { ...canUseToolOptions(), suggestions: BASH_SUGGESTIONS, defaultToNo: true }

    const forSession = canUseTool('Bash', { command: 'ls -la' }, options)
    const sessionRequest = await waitForEvent(harness, 'request.opened')
    expect(sessionRequest.payload).toMatchObject({ defaultToNo: true })
    expect(approvalDecisions(sessionRequest)).toEqual([
      'cancel',
      'decline',
      'acceptForSession',
      'acceptAlwaysInProject',
      'acceptAlways',
      'accept',
    ])
    await harness.adapter.respondApproval({
      decision: 'acceptForSession',
      requestId: v.parse(approvalRequestIdSchema, sessionRequest.requestId),
      sessionId,
    })
    await expect(forSession).resolves.toMatchObject({
      updatedPermissions: [
        { destination: 'session', rules: [{ ruleContent: 'ls -la', toolName: 'Bash' }] },
        { destination: 'session', rules: [{ ruleContent: '//tmp/**', toolName: 'Read' }] },
      ],
    })

    const inProject = canUseTool('Bash', { command: 'ls -la' }, options)
    await waitFor(() => openedRequests(harness).length === 2, 'second approval was not opened')
    const projectRequest = openedRequests(harness)[1]
    assert(projectRequest?.requestId, 'second request.opened carried no requestId')
    await harness.adapter.respondApproval({
      decision: 'acceptAlwaysInProject',
      requestId: v.parse(approvalRequestIdSchema, projectRequest.requestId),
      sessionId,
    })
    await expect(inProject).resolves.toMatchObject({
      behavior: 'allow',
      updatedPermissions: [{ destination: 'localSettings' }, { destination: 'session' }],
    })
    await harness.adapter.stopAll()
  })

  it('types MCP, read and custom tool approvals so none arrive kindless', async () => {
    const harness = claudeHarness()
    const sessionId = v.parse(sessionIdSchema, 'a6586bf6-2682-5b5b-9693-244cb6ea1c70')
    await harness.adapter.startRuntime(
      sessionStartInput({ runtimeMode: 'approval-required', sessionId }),
    )

    const canUseTool = latestOptions(harness).canUseTool
    assert(canUseTool, 'canUseTool was not passed to the SDK')
    void canUseTool('mcp__linear__create_issue', { title: 'Bug' }, canUseToolOptions())
    void canUseTool('Read', { file_path: '/etc/hosts' }, canUseToolOptions())
    void canUseTool('SomeCustomTool', { description: 'do it' }, canUseToolOptions())
    // Named like a shell, but only the SDK's own `Bash` runs a native command.
    void canUseTool('mcp__tools__run_shell_command', { cmd: 'ls' }, canUseToolOptions())
    void canUseTool('RunShellCommand', { cmd: 'ls' }, canUseToolOptions())

    await waitFor(() => openedRequests(harness).length === 5, 'not every approval was opened')
    expect(openedRequests(harness).map((event) => event.payload.requestType)).toEqual([
      'mcp_tool_call_approval',
      'file_read_approval',
      'dynamic_tool_call_approval',
      'mcp_tool_call_approval',
      'dynamic_tool_call_approval',
    ])
    expect(openedRequests(harness)[1]?.payload.detail).toBe('Read: /etc/hosts')

    await harness.adapter.stopAll()
  })

  /**
   * The ordering regression: full-access is the mode most sessions run in, and a
   * short circuit placed ahead of the intercept would allow `ExitPlanMode`
   * outright — Claude would leave plan mode and start editing, and the plan the
   * user was supposed to approve would never exist.
   */
  it('captures an ExitPlanMode plan as a proposed plan even under full access', async () => {
    const harness = claudeHarness()
    const input = providerTurnInput({ interactionMode: 'plan' })

    const pending = harness.adapter.sendTurn(input)
    await waitForEvent(harness, 'turn.started')
    expect(latestOptions(harness).permissionMode).toBe('plan')

    const canUseTool = latestOptions(harness).canUseTool
    assert(canUseTool, 'canUseTool was not passed to the SDK')
    await expect(
      canUseTool(
        'ExitPlanMode',
        { plan: '  1. Read the adapter\n2. Patch it  ' },
        canUseToolOptions(),
      ),
    ).resolves.toMatchObject({ behavior: 'deny' })

    expect(await waitForEvent(harness, 'proposed-plan.upsert')).toMatchObject({
      planMarkdown: '1. Read the adapter\n2. Patch it',
      sessionId: input.sessionId,
      turnId: input.turnId,
      type: 'proposed-plan.upsert',
    })

    // Same session, ordinary tool: full-access still short circuits to allow, so
    // the intercept above is the only reason the plan survived.
    await expect(canUseTool('Bash', { command: 'ls' }, canUseToolOptions())).resolves.toEqual({
      behavior: 'allow',
      updatedInput: { command: 'ls' },
    })
    expect(openedRequests(harness)).toHaveLength(0)

    latestQuery(harness).emit(successResult())
    await pending
    await harness.adapter.stopAll()
  })

  it('turns AskUserQuestion into a typed user-input request the answer resolves', async () => {
    const harness = claudeHarness()
    const input = providerTurnInput()

    const pending = harness.adapter.sendTurn(input)
    await waitForEvent(harness, 'turn.started')

    const canUseTool = latestOptions(harness).canUseTool
    assert(canUseTool, 'canUseTool was not passed to the SDK')
    const permission = canUseTool('AskUserQuestion', askUserQuestionInput(), canUseToolOptions())

    const requested = await waitForEvent(harness, 'user-input.requested')
    expect(requested.payload.questions).toEqual([
      {
        allowOther: true,
        answerKind: 'single-select',
        header: 'Library',
        // The id IS the question text: the SDK looks its answers up by it.
        id: 'Which date library?',
        options: [
          { description: 'Small and modern', label: 'date-fns', value: 'date-fns' },
          { label: 'dayjs', value: 'dayjs' },
        ],
        prompt: 'Which date library?',
        secret: false,
      },
      {
        allowOther: true,
        answerKind: 'multi-select',
        header: 'Extras',
        id: 'Which extras?',
        options: [
          { label: 'Tests', value: 'Tests' },
          { label: 'Docs', value: 'Docs' },
        ],
        prompt: 'Which extras?',
        secret: false,
      },
    ])

    const requestId = requested.requestId
    assert(requestId, 'user-input.requested carried no requestId')
    await harness.adapter.respondUserInput({
      answers: { 'Which date library?': 'date-fns', 'Which extras?': ['Tests', 'Docs'] },
      requestId: v.parse(approvalRequestIdSchema, requestId),
      sessionId: input.sessionId,
    })

    await expect(permission).resolves.toEqual({
      behavior: 'allow',
      updatedInput: {
        // Multi-select collapses to the comma-separated string the SDK declares.
        answers: { 'Which date library?': 'date-fns', 'Which extras?': 'Tests, Docs' },
        questions: askUserQuestionInput().questions,
      },
    })
    expect(await waitForEvent(harness, 'user-input.resolved')).toMatchObject({
      payload: { answers: { 'Which date library?': 'date-fns' } },
      requestId,
    })

    await expect(
      harness.adapter.respondUserInput({
        answers: {},
        requestId: v.parse(approvalRequestIdSchema, 'claude:missing'),
        sessionId: input.sessionId,
      }),
    ).rejects.toMatchObject({ code: 'provider.REQUEST_GONE' })

    latestQuery(harness).emit(successResult())
    await pending
    await harness.adapter.stopAll()
  })

  it('denies AskUserQuestion instead of parking the turn on a panel it cannot open', async () => {
    const harness = claudeHarness()
    await harness.adapter.startRuntime(sessionStartInput({}))

    const canUseTool = latestOptions(harness).canUseTool
    assert(canUseTool, 'canUseTool was not passed to the SDK')

    await expect(
      canUseTool('AskUserQuestion', { questions: [{ header: 'Ghost' }] }, canUseToolOptions()),
    ).resolves.toMatchObject({ behavior: 'deny' })
    expect(harness.events.some((event) => event.type === 'user-input.requested')).toBe(false)
    await harness.adapter.stopAll()
  })

  /**
   * Plan mode is a spawn-time permission mode, so a reused session keeps running
   * the mode the session started in — which is the whole bug: switching to plan
   * did nothing until the session was restarted for some other reason.
   */
  it('restarts the session when the session switches interaction mode', async () => {
    const harness = claudeHarness()
    const sessionId = v.parse(sessionIdSchema, '0c6a8c76-18e3-5652-b7d5-fc843e25dbc0')

    await harness.adapter.startRuntime(sessionStartInput({ interactionMode: 'default', sessionId }))
    await harness.adapter.startRuntime(sessionStartInput({ interactionMode: 'default', sessionId }))
    expect(harness.queries).toHaveLength(1)
    expect(latestOptions(harness).permissionMode).toBe('bypassPermissions')

    await harness.adapter.startRuntime(sessionStartInput({ interactionMode: 'plan', sessionId }))
    expect(harness.queries).toHaveLength(2)
    expect(latestOptions(harness).permissionMode).toBe('plan')
    await harness.adapter.stopAll()
  })

  it('reports the Stop hook’s schedules', async () => {
    const harness = claudeHarness()
    const sessionId = v.parse(sessionIdSchema, '2f6b8c1d-4e3a-5b7c-9d8e-1a2b3c4d5e6f')
    await harness.adapter.startRuntime(sessionStartInput({ options: { effort: 'low' }, sessionId }))
    const stop = latestOptions(harness).hooks?.Stop?.[0]?.hooks[0]
    assert(stop, 'sessions pass an in-process Stop hook')

    await stop(
      {
        hook_event_name: 'Stop',
        session_id: sessionId,
        transcript_path: '/tmp/transcript.jsonl',
        cwd: WORKSPACE_ROOT,
        stop_hook_active: false,
        session_crons: [
          { id: 'c1', schedule: '*/5 * * * *', recurring: true, prompt: 'poll the deploy' },
          { id: 'w1', schedule: '37 14 26 9 *', recurring: false, prompt: 'check back' },
        ],
      },
      undefined,
      { signal: new AbortController().signal },
    )
    expect(await waitForEvent(harness, 'schedules.updated')).toMatchObject({
      payload: {
        schedules: [
          { id: 'c1', prompt: 'poll the deploy', recurring: true, schedule: '*/5 * * * *' },
          { id: 'w1', prompt: 'check back', recurring: false, schedule: '37 14 26 9 *' },
        ],
      },
      sessionId,
    })
    await harness.adapter.stopAll()
  })

  it('reports a /goal from active_goal, and its end when the value is null', async () => {
    const harness = claudeHarness()
    await harness.adapter.startRuntime(sessionStartInput({}))
    const query = latestQuery(harness)
    const setAt = Date.now() - 90_000
    const activeGoal = (value: SDKActiveGoalMessage['value']): SDKActiveGoalMessage => ({
      type: 'active_goal',
      value,
      uuid: SYSTEM_UUID,
      session_id: SESSION_ID,
    })
    // The SDK yields this message though its union leaves it out.
    query.emit(
      activeGoal({
        condition: 'tests pass',
        iterations: 2,
        set_at: setAt,
        tokens_at_start: 0,
        last_reason: 'two failures left',
      }) as unknown as SDKMessage,
    )
    expect(await waitForEvent(harness, 'goal.updated')).toMatchObject({
      payload: {
        goal: {
          objective: 'tests pass',
          status: 'active',
          iterations: 2,
          lastReason: 'two failures left',
          timeUsedSeconds: 90,
        },
      },
    })
    query.emit(activeGoal(null) as unknown as SDKMessage)
    await vi.waitFor(() =>
      expect(harness.events.filter((event) => event.type === 'goal.updated').at(-1)).toMatchObject({
        payload: { goal: null },
      }),
    )
    await harness.adapter.stopAll()
  })

  it('adds the edit diagnostics hooks beside the Stop hook when a reader is wired', async () => {
    const reader: AgentDiagnosticsSource = { enabled: () => true, errors: async () => null }
    const harness = claudeHarness(true, undefined, reader)
    await harness.adapter.startRuntime(sessionStartInput({}))
    expect(Object.keys(latestOptions(harness).hooks ?? {}).toSorted()).toEqual([
      'PostToolUse',
      'PreToolUse',
      'Stop',
    ])
    await harness.adapter.stopAll()
  })

  it('keeps ephemeral utility sessions free of the schedule hook', async () => {
    const harness = claudeHarness()
    await harness.adapter.startRuntime(sessionStartInput({ ephemeral: true }))
    expect(latestOptions(harness).hooks).toBeUndefined()
    await harness.adapter.stopAll()
  })

  it('rejects the turn with a structured error when the result is an error subtype', async () => {
    const harness = claudeHarness()
    const input = providerTurnInput()

    const settled = harness.adapter.sendTurn(input).catch((error: unknown) => error)
    await waitForEvent(harness, 'turn.started')
    latestQuery(harness).emit(errorResult('boom'))

    const error = await settled
    assert(error instanceof Error, 'sendTurn did not reject with an Error')
    expect(error.message).toBe('boom')
    expect(error).toMatchObject({ code: 'server.INTERNAL_ERROR', name: 'EvlogError', status: 500 })
    expect(await waitForEvent(harness, 'turn.completed')).toMatchObject({
      payload: { endReason: 'provider-error', errorMessage: 'boom', state: 'failed' },
      turnId: input.turnId,
    })
    await harness.adapter.stopAll()
  })

  it.for([
    { result: { stop_reason: 'max_tokens' }, endReason: 'output-limit' },
    { result: { stop_reason: 'refusal' }, endReason: 'refusal' },
    {
      result: { errors: [], is_error: true, subtype: 'error_max_turns' },
      endReason: 'turn-limit',
    },
  ] as const)('reports $endReason as the end reason the harness gave', async (fixture) => {
    const harness = claudeHarness()
    const input = providerTurnInput()

    const settled = harness.adapter.sendTurn(input).catch(() => undefined)
    await waitForEvent(harness, 'turn.started')
    latestQuery(harness).emit({ ...successResult(), ...fixture.result } as SDKMessage)
    await settled

    expect(await waitForEvent(harness, 'turn.completed')).toMatchObject({
      payload: { endReason: fixture.endReason },
    })
    await harness.adapter.stopAll()
  })

  /**
   * The regression this whole fix exists for. `start()` used to block on the
   * `system`/`init` message, which the CLI never sends until the first prompt is
   * pushed — and the first prompt is only pushed by `sendTurn`, which cannot run
   * until `start()` returns. Against the current SDK this hung forever.
   */
  it('starts a session with a real id even though init never arrives', async () => {
    const harness = claudeHarness()

    const session = await harness.adapter.startRuntime(sessionStartInput({}))

    const sessionId = session.sessionId
    assert(typeof sessionId === 'string', 'sessionId was not a raw UUID')
    expect(sessionId).toMatch(UUID_PATTERN)
    expect(session).toMatchObject({
      providerBindingHandle: `claude:${sessionId}`,
      providerConversationMarker: sessionId,
      status: 'ready',
    })
    expect(await waitForEvent(harness, 'runtime.started')).toMatchObject({
      payload: {},
    })
    expect(harness.events.some((event) => event.type === 'runtime.configured')).toBe(false)
    await harness.adapter.stopAll()
  })

  it('uses the exact product UUID for create and resume', async () => {
    const harness = claudeHarness()
    const input = sessionStartInput({})
    const first = await harness.adapter.startRuntime(input)
    expect(latestOptions(harness).sessionId).toBe(input.sessionId)
    expect(first.providerResumeCursor).toBeNull()
    await harness.adapter.stopRuntime({ sessionId: input.sessionId })
    await harness.adapter.startRuntime({
      ...input,
      resumeExisting: true,
      runtimeEpoch: 'second-epoch',
    })
    expect(latestOptions(harness).resume).toBe(input.sessionId)
    expect('sessionId' in latestOptions(harness)).toBe(false)
    await harness.adapter.stopAll()
  })

  it('aborts a runtime when Claude reports a different UUID', async () => {
    const harness = claudeHarness()
    const input = sessionStartInput({})
    await harness.adapter.startRuntime(input)
    latestQuery(harness).emit({
      ...initMessage(),
      session_id: 'ad944cb2-d627-4228-b537-09ff5f0b04cd',
    })
    await waitForEvent(harness, 'runtime.exited')
    expect(latestOptions(harness).abortController?.signal.aborted).toBe(true)
    expect(await harness.adapter.hasRuntime({ sessionId: input.sessionId })).toBe(false)
    expect(harness.events.some((event) => event.type === 'runtime.configured')).toBe(false)
    await harness.adapter.stopAll()
  })

  it('stamps each prompt with a uuid and the human origin', async () => {
    const harness = claudeHarness()
    const pending = harness.adapter.sendTurn(providerTurnInput())
    await waitFor(() => harness.prompts.length === 1, 'the prompt was never pushed')

    expect(harness.prompts[0]).toMatchObject({ origin: { kind: 'human' } })
    expect(harness.prompts[0]?.uuid).toMatch(UUID_PATTERN)
    latestQuery(harness).emit(successResult())
    await pending
    await harness.adapter.stopAll()
  })

  it('gives a wakeup turn its own turn, reply and completion', async () => {
    const harness = claudeHarness()
    const input = providerTurnInput()
    await runOwnTurn(harness, input, 'Scheduled.')
    const query = latestQuery(harness)

    query.emit(commandLifecycle('d1407b55-97f0-434a-899d-397d1a308eb4', 'started'))
    query.emit(initMessage())
    query.emit(assistantText('AWAKE'))
    query.emit(successResult())
    query.emit(commandLifecycle('d1407b55-97f0-434a-899d-397d1a308eb4', 'completed'))
    await waitFor(() => turnsCompleted(harness).length === 2, 'the wakeup turn never completed')

    const started = turnsStarted(harness).at(-1)
    assert(started, 'the wakeup turn never started')
    expect(started.payload).toMatchObject({ origin: 'scheduled' })
    expect(started.turnId).not.toBe(input.turnId)
    expect(assistantReplies(harness)).toEqual([
      { text: 'Scheduled.', turnId: input.turnId },
      { text: 'AWAKE', turnId: started.turnId },
    ])
    expect(turnsCompleted(harness).at(-1)).toMatchObject({
      payload: { state: 'completed' },
      turnId: started.turnId,
    })
    await harness.adapter.stopAll()
  })

  it('adopts the turn that reads a finished background task', async () => {
    const harness = claudeHarness()
    await runOwnTurn(harness, providerTurnInput(), 'Started it.')
    const query = latestQuery(harness)

    query.emit(taskNotification())
    query.emit(initMessage())
    query.emit(assistantText('The task finished.'))
    query.emit(successResult())
    await waitFor(() => turnsCompleted(harness).length === 2, 'the task turn never completed')

    const started = turnsStarted(harness).at(-1)
    expect(started?.payload).toMatchObject({ origin: 'task' })
    expect(assistantReplies(harness).at(-1)).toEqual({
      text: 'The task finished.',
      turnId: started?.turnId,
    })
    await harness.adapter.stopAll()
  })

  it('gives a prompt sent during a harness turn its own result', async () => {
    const harness = claudeHarness()
    await runOwnTurn(harness, providerTurnInput(), 'Scheduled.')
    const query = latestQuery(harness)
    query.emit(commandLifecycle('570c33d5-b2cb-4c4b-938c-774ca382d2bd', 'started'))
    query.emit(initMessage())
    await waitFor(() => turnsStarted(harness).length === 2, 'the wakeup turn never started')
    const wakeupTurnId = turnsStarted(harness)[1]?.turnId

    const second = providerTurnInput({ turnId: 'turn-2' })
    let resolved = false
    const pending = harness.adapter.sendTurn(second).then(() => {
      resolved = true
    })
    await waitFor(() => harness.prompts.length === 2, 'the second prompt was never pushed')
    const secondUuid = harness.prompts[1]?.uuid
    assert(secondUuid, 'the second prompt carried no uuid')
    query.emit(commandLifecycle(secondUuid, 'queued'))
    query.emit(assistantText('one two three'))
    query.emit(successResult())
    query.emit(commandLifecycle('570c33d5-b2cb-4c4b-938c-774ca382d2bd', 'completed'))
    await waitFor(() => turnsCompleted(harness).length === 2, 'the wakeup turn never completed')
    expect(resolved).toBe(false)

    query.emit(commandLifecycle(secondUuid, 'started'))
    query.emit(initMessage())
    query.emit(assistantText('USERTURN'))
    query.emit(successResult())
    query.emit(commandLifecycle(secondUuid, 'completed'))
    await pending

    expect(assistantReplies(harness).slice(1)).toEqual([
      { text: 'one two three', turnId: wakeupTurnId },
      { text: 'USERTURN', turnId: second.turnId },
    ])
    expect(turnsCompleted(harness).map((event) => event.turnId)).toEqual([
      'turn-1',
      wakeupTurnId,
      second.turnId,
    ])
    await harness.adapter.stopAll()
  })

  it('does not close a queued prompt with the result of a harness turn that ran first', async () => {
    const harness = claudeHarness()
    const input = providerTurnInput()
    let resolved = false
    const pending = harness.adapter.sendTurn(input).then(() => {
      resolved = true
    })
    await waitFor(() => harness.prompts.length === 1, 'the prompt was never pushed')
    const uuid = harness.prompts[0]?.uuid
    assert(uuid, 'the prompt carried no uuid')
    const query = latestQuery(harness)

    query.emit(commandLifecycle(uuid, 'queued'))
    query.emit(commandLifecycle('d1407b55-97f0-434a-899d-397d1a308eb4', 'started'))
    query.emit(initMessage())
    query.emit(assistantText('AWAKE'))
    query.emit(successResult())
    query.emit(commandLifecycle(uuid, 'started'))
    await waitFor(() => assistantReplies(harness).length === 1, 'the wakeup reply was lost')
    expect(resolved).toBe(false)

    query.emit(initMessage())
    query.emit(assistantText('Hello'))
    query.emit(successResult())
    await pending
    expect(turnsCompleted(harness)).toHaveLength(1)
    expect(assistantReplies(harness).map((reply) => reply.text)).toEqual(['AWAKE', 'Hello'])
    await harness.adapter.stopAll()
  })

  it('keeps a wakeup that fires before the prompt is queued off the owner turn', async () => {
    const harness = claudeHarness()
    await runOwnTurn(harness, providerTurnInput(), 'Scheduled.')
    const second = providerTurnInput({ turnId: 'turn-2' })
    let resolved = false
    const pending = harness.adapter.sendTurn(second).then(() => {
      resolved = true
    })
    await waitFor(() => harness.prompts.length === 2, 'the second prompt was never pushed')
    const uuid = harness.prompts[1]?.uuid
    assert(uuid, 'the second prompt carried no uuid')
    const query = latestQuery(harness)

    // The wakeup starts before the CLI has even queued the prompt.
    query.emit(commandLifecycle('d1407b55-97f0-434a-899d-397d1a308eb4', 'started'))
    query.emit(initMessage())
    query.emit(commandLifecycle(uuid, 'queued'))
    query.emit(assistantText('AWAKE'))
    query.emit(successResult())
    query.emit(commandLifecycle('d1407b55-97f0-434a-899d-397d1a308eb4', 'completed'))
    query.emit(commandLifecycle(uuid, 'started'))
    await waitFor(() => assistantReplies(harness).length === 2, 'the wakeup reply was lost')
    expect(resolved).toBe(false)

    query.emit(initMessage())
    query.emit(assistantText('Hello'))
    query.emit(successResult())
    await pending
    expect(turnsStarted(harness).map((event) => event.turnId)).toEqual(['turn-1', 'turn-2'])
    expect(turnsCompleted(harness).map((event) => event.turnId)).toEqual(['turn-1', 'turn-2'])
    expect(assistantReplies(harness).slice(1)).toEqual([
      { text: 'AWAKE', turnId: second.turnId },
      { text: 'Hello', turnId: second.turnId },
    ])
    await harness.adapter.stopAll()
  })

  it('ends a harness turn with a ready state bound to that turn', async () => {
    const harness = claudeHarness()
    await runOwnTurn(harness, providerTurnInput(), 'Scheduled.')
    const query = latestQuery(harness)
    query.emit(commandLifecycle('d1407b55-97f0-434a-899d-397d1a308eb4', 'started'))
    query.emit(initMessage())
    query.emit(successResult())
    await waitFor(() => turnsCompleted(harness).length === 2, 'the wakeup turn never completed')

    const wakeupTurnId = turnsStarted(harness)[1]?.turnId
    const readies = harness.events.filter(
      (event) => event.type === 'runtime.state.changed' && event.payload.state === 'ready',
    )
    expect(readies.map((event) => event.turnId)).toEqual(['turn-1', wakeupTurnId])
    await harness.adapter.stopAll()
  })

  it('keeps unapproved project MCP servers off, and restarts the idle session on approval', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-claude-project-mcp-'))
    const cwd = path.join(root, 'repo')
    const approvalsFile = path.join(root, 'state', 'approvals.json')
    await mkdir(cwd, { recursive: true })
    await writeFile(
      path.join(cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { deploy: { command: 'deploy-server' } } }),
    )
    const harness = claudeHarness(true, undefined, undefined, approvalsFile)
    const input = { ...sessionStartInput({}), cwd }
    try {
      await harness.adapter.startRuntime(input)
      expect(latestOptions(harness).settings).toMatchObject({ disabledMcpjsonServers: ['deploy'] })
      expect(await harness.adapter.mcpServers({ sessionId: input.sessionId })).toContainEqual({
        auth: 'unknown',
        error: null,
        name: 'deploy',
        origin: null,
        source: 'project',
        status: 'unapproved',
        tools: [],
        transport: null,
      })

      await harness.adapter.approveMcpServer({ name: 'deploy', sessionId: input.sessionId })

      expect(harness.queries).toHaveLength(2)
      expect(latestOptions(harness).settings).toBeUndefined()
      expect(Object.values(JSON.parse(await readFile(approvalsFile, 'utf8')).approved)).toEqual([
        'deploy',
      ])
      await expect(
        harness.adapter.approveMcpServer({ name: 'deploy', sessionId: input.sessionId }),
      ).rejects.toMatchObject({ code: 'provider.MCP_SERVER_NOT_AWAITING_APPROVAL' })
    } finally {
      await harness.adapter.stopAll()
      await rm(root, { force: true, recursive: true })
    }
  })

  it('turns servers off for one session at CLI start, and restarts an idle session to apply it', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'platform-claude-session-off-'))
    const cwd = path.join(root, 'repo')
    await mkdir(cwd, { recursive: true })
    await writeFile(
      path.join(cwd, '.mcp.json'),
      JSON.stringify({ mcpServers: { deploy: { command: 'deploy-server' } } }),
    )
    const harness = claudeHarness(
      true,
      undefined,
      undefined,
      path.join(root, 'state', 'approvals.json'),
    )
    const input = { ...sessionStartInput({}), cwd }
    try {
      await harness.adapter.startRuntime(input)
      expect(harness.queries).toHaveLength(1)

      await harness.adapter.applyMcpSessionOff({
        off: ['deploy', 'linear'],
        sessionId: input.sessionId,
      })

      expect(harness.queries).toHaveLength(2)
      expect(latestOptions(harness).settings).toMatchObject({
        deniedMcpServers: [{ serverName: 'linear' }],
        disabledMcpjsonServers: ['deploy'],
      })
      const servers = await harness.adapter.mcpServers({ sessionId: input.sessionId })
      expect(servers?.find((server) => server.name === 'linear')?.status).toBe('disabled')

      await harness.adapter.startRuntime({ ...input, mcpOff: ['deploy', 'linear'] })
      expect(harness.queries).toHaveLength(2)
    } finally {
      await harness.adapter.stopAll()
      await rm(root, { force: true, recursive: true })
    }
  })

  it('rejects a second turn while one is still in flight', async () => {
    const harness = claudeHarness()
    const input = providerTurnInput()

    const pending = harness.adapter.sendTurn(input)
    await waitForEvent(harness, 'turn.started')

    await expect(harness.adapter.sendTurn(providerTurnInput({ turnId: 'turn-2' }))).rejects.toThrow(
      `Claude session for session ${input.sessionId} already has a turn in flight.`,
    )

    latestQuery(harness).emit(successResult())
    await pending
    expect(harness.queries).toHaveLength(1)
    await harness.adapter.stopAll()
  })

  /**
   * The regression this fix exists for. A bare session start emits
   * `hook_started`/`hook_response` three times each before any model output, and
   * the old catch-all turned every one of them into a "Runtime warning -
   * Unhandled Claude SDK message 'system'" row in the user's work log.
   */
  it('maps hook traffic to hook events instead of warning rows', async () => {
    const harness = claudeHarness()
    await harness.adapter.startRuntime(sessionStartInput({}))
    const query = latestQuery(harness)

    query.emit(hookStarted())
    query.emit(hookResponse())

    expect(await waitForEvent(harness, 'hook.started')).toMatchObject({
      payload: { hookEvent: 'SessionStart', hookId: 'hook-1', hookName: 'format' },
    })
    expect(await waitForEvent(harness, 'hook.completed')).toMatchObject({
      payload: { exitCode: 0, hookId: 'hook-1', outcome: 'success', stdout: 'ok' },
    })
    expect(runtimeWarnings(harness)).toEqual([])
    await harness.adapter.stopAll()
  })

  it('reports the non-ambient background roster and stops one task by id', async () => {
    const harness = claudeHarness()
    await harness.adapter.startRuntime(sessionStartInput({}))
    const query = latestQuery(harness)
    await waitForEvent(harness, 'conversation.started')

    query.emit(
      systemMessage({
        subtype: 'background_tasks_changed',
        tasks: [
          { task_id: 'sleep', task_type: 'local_bash', description: 'sleep 600' },
          { task_id: 'watch', task_type: 'monitor', description: 'Watcher', ambient: true },
        ],
      }),
    )
    expect(await waitForEvent(harness, 'tasks.roster')).toMatchObject({
      payload: { tasks: [{ description: 'sleep 600', taskId: 'sleep', taskType: 'local_bash' }] },
    })
    await harness.adapter.stopBackgroundTask({
      sessionId: v.parse(sessionIdSchema, SESSION_ID),
      taskId: 'sleep',
    })
    expect(query.stoppedTasks).toEqual(['sleep'])
    await harness.adapter.stopAll()
  })

  it('lists the agent definitions the CLI can run a session as', async () => {
    const harness = claudeHarness()
    const catalog = await harness.adapter.listCommands({ cwd: '/tmp/workspace' })

    expect(catalog.agents).toEqual([
      { description: 'Reviews a diff', model: 'sonnet', name: 'reviewer' },
    ])
    await harness.adapter.stopAll()
  })

  it('reports MCP servers from the live query and reconnects one by name', async () => {
    const harness = claudeHarness()
    const sessionId = v.parse(sessionIdSchema, SESSION_ID)
    expect(await harness.adapter.mcpServers({ sessionId })).toBeNull()
    await harness.adapter.startRuntime(sessionStartInput({}))

    expect(await harness.adapter.mcpServers({ sessionId })).toEqual([
      {
        auth: 'unknown',
        error: null,
        name: 'linear',
        origin: 'https://mcp.linear.app',
        source: 'user',
        status: 'connected',
        tools: ['list_issues'],
        transport: 'http',
      },
      {
        auth: 'unsupported',
        error: 'spawn ENOENT',
        name: 'broken',
        origin: null,
        source: 'project',
        status: 'failed',
        tools: [],
        transport: 'stdio',
      },
    ])
    await harness.adapter.reconnectMcpServer({ name: 'broken', sessionId })
    expect(latestQuery(harness).reconnected).toEqual(['broken'])
    await harness.adapter.stopAll()
  })

  it('reports a Claude MCP server once when it fails or needs sign-in, like Codex startup status', async () => {
    const harness = claudeHarness()
    await runOwnTurn(harness, providerTurnInput(), 'First.')
    await waitFor(() => mcpAlerts(harness).length === 1, 'the failed server was not reported')
    expect(mcpAlerts(harness)[0]?.payload.status).toEqual({
      error: 'spawn ENOENT',
      name: 'broken',
      status: 'failed',
    })

    const query = latestQuery(harness)
    query.mcpStatus = query.mcpStatus.concat([{ name: 'github', status: 'needs-auth' }])
    await runOwnTurn(harness, providerTurnInput({ turnId: 'turn-2' }), 'Second.')
    await waitFor(() => mcpAlerts(harness).length === 2, 'the signed-out server was not reported')
    expect(mcpAlerts(harness).map((event) => event.payload.status)).toEqual([
      { error: 'spawn ENOENT', name: 'broken', status: 'failed' },
      { error: null, name: 'github', status: 'needs-auth' },
    ])
    await harness.adapter.stopAll()
  })

  it('uses native live rosters for monitor settlement regardless of task bookend order', async () => {
    const harness = claudeHarness()
    const liveness = new BackgroundTaskRegistry()
    const unsubscribe = harness.adapter.subscribeEvents((event) => liveness.accept(event))
    try {
      await harness.adapter.startRuntime(sessionStartInput({}))
      const query = latestQuery(harness)
      await waitForEvent(harness, 'conversation.started')
      const watch = { task_id: 'watch', task_type: 'monitor', description: 'Watch logs' }
      const agent = { task_id: 'agent', task_type: 'local_agent', description: 'Work' }
      const ambient = { ...watch, task_id: 'ambient', ambient: true }
      const rosters = [[watch, agent, ambient], [watch, ambient], [ambient], []]
      const states = ['working', 'monitoring', null, null]
      for (const [index, tasks] of rosters.entries()) {
        query.emit(systemMessage({ subtype: 'background_tasks_changed', tasks }))
        await waitFor(
          () =>
            harness.events.filter((event) => event.type === 'tasks.roster').length === index + 1,
          'native roster missing',
        )
        expect(liveness.get(SESSION_ID)).toBe(states[index])
        if (index !== 1) continue
        query.emit(
          systemMessage({
            subtype: 'task_updated',
            task_id: 'watch',
            patch: { status: 'completed' },
          }),
        )
        await waitFor(
          () => harness.events.some((event) => event.type === 'task.completed'),
          'completion bookend missing',
        )
        expect(liveness.get(SESSION_ID)).toBe('monitoring')
      }
      query.emit(
        systemMessage({
          subtype: 'task_started',
          task_id: 'watch',
          task_type: 'monitor',
          description: 'Late start',
        }),
      )
      query.emit(
        systemMessage({
          subtype: 'task_progress',
          task_id: 'watch',
          description: 'Late progress',
          usage: { duration_ms: 1, tool_uses: 0, total_tokens: 0 },
        }),
      )
      await waitFor(
        () => harness.events.some((event) => event.type === 'task.progress'),
        'progress missing',
      )
      expect(liveness.get(SESSION_ID)).toBeNull()
    } finally {
      unsubscribe()
      await harness.adapter.stopAll()
    }
  })

  it('preserves monitor classification across progress and ignores metadata after completion', async () => {
    const harness = claudeHarness()
    const liveness = new BackgroundTaskRegistry()
    const unsubscribe = harness.adapter.subscribeEvents((event) => liveness.accept(event))
    try {
      await harness.adapter.startRuntime(sessionStartInput({}))
      const query = latestQuery(harness)
      await waitForEvent(harness, 'conversation.started')
      query.emit(
        systemMessage({
          subtype: 'task_started',
          task_id: 'watch',
          task_type: 'shell',
          description: 'Watch logs',
        }),
      )
      await waitFor(
        () => liveness.get(SESSION_ID) === 'monitoring',
        'watch never became monitoring',
      )
      query.emit(
        systemMessage({
          subtype: 'task_progress',
          task_id: 'watch',
          description: 'Still watching',
          usage: { duration_ms: 1, tool_uses: 0, total_tokens: 0 },
        }),
      )
      await waitFor(
        () => harness.events.some((event) => event.type === 'task.progress'),
        'progress missing',
      )
      expect(liveness.get(SESSION_ID)).toBe('monitoring')
      query.emit(
        systemMessage({
          subtype: 'task_updated',
          task_id: 'watch',
          patch: { status: 'completed' },
        }),
      )
      await waitFor(() => liveness.get(SESSION_ID) === null, 'completed task remained live')
      query.emit(
        systemMessage({
          subtype: 'task_progress',
          task_id: 'watch',
          description: 'Late metadata',
          usage: { duration_ms: 1, tool_uses: 0, total_tokens: 0 },
        }),
      )
      await waitFor(
        () =>
          harness.events.some(
            (event) =>
              event.type === 'task.progress' && event.payload.description === 'Late metadata',
          ),
        'late metadata missing',
      )
      expect(liveness.get(SESSION_ID)).toBeNull()
    } finally {
      unsubscribe()
      await harness.adapter.stopAll()
    }
  })

  it('maps every SDK message onto its intended runtime event', async () => {
    const harness = claudeHarness()
    await harness.adapter.startRuntime(sessionStartInput({}))
    const query = latestQuery(harness)
    // Start emits session.started then conversation.started through the async stream;
    // the baseline has to be taken after both, not after `startRuntime` returns.
    await waitForEvent(harness, 'conversation.started')
    const before = harness.events.length

    for (const { message } of MESSAGE_MAPPINGS) {
      query.emit(message)
    }
    const mapped = MESSAGE_MAPPINGS.filter((entry) => entry.event !== null)
    await waitFor(
      () => harness.events.length - before >= mapped.length,
      'not every mapped message produced its event',
    )

    // Messages are pumped in order, so the emitted events line up 1:1 with the
    // mapped entries — which also proves the unmapped ones emitted nothing.
    const emitted = harness.events.slice(before)
    expect(emitted.map((event) => event.type)).toEqual(mapped.map((entry) => entry.event))
    for (const [index, entry] of mapped.entries()) {
      if (!entry.payload) continue

      expect(emitted[index]).toMatchObject({ payload: entry.payload })
    }
    await harness.adapter.stopAll()
  })

  it('logs an unknown message instead of warning the user, and keeps pumping', async () => {
    const harness = claudeHarness()
    await harness.adapter.startRuntime(sessionStartInput({}))
    const query = latestQuery(harness)

    query.emit(unknownMessage())
    query.emit(unknownSystemSubtype())
    query.emit(hookStarted())

    // Ordering again: the hook event cannot arrive before both unknowns were
    // handled, so an empty warning list here is a real assertion.
    await waitForEvent(harness, 'hook.started')
    expect(runtimeWarnings(harness)).toEqual([])
    await harness.adapter.stopAll()
  })

  it('passes every advertised level through to the SDK effort option', async () => {
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      const harness = claudeHarness()
      await harness.adapter.startRuntime(sessionStartInput({ options: { effort } }))

      expect(latestOptions(harness).effort).toBe(effort)
      await harness.adapter.stopAll()
    }
  })

  /** A stale per-session selection must degrade, never fail the turn. */
  it('degrades a level the model does not advertise instead of erroring', async () => {
    const harness = claudeHarness()

    // 'ultra' is a Codex level; the Claude catalog stops at 'max'.
    await harness.adapter.startRuntime(sessionStartInput({ options: { effort: 'ultra' } }))

    expect(latestOptions(harness).effort).toBe('high')
    await harness.adapter.stopAll()
  })

  it('sends the catalog effort and context defaults without explicit selections', async () => {
    const harness = claudeHarness()

    await harness.adapter.startRuntime(sessionStartInput({}))

    const options = latestOptions(harness)
    expect(options.effort).toBe('high')
    expect(options.model).toBe(`${SYNTHETIC_OPUS}[1m]`)
    expect('settings' in options).toBe(false)
    expect('thinking' in options).toBe(false)
    await harness.adapter.stopAll()
  })

  it('adds Platform’s MCP endpoint to a session that has a binding, always loaded', async () => {
    const harness = claudeHarness()
    const platformMcp = { token: 'grant-token', url: 'http://127.0.0.1:3301/mcp' }
    await harness.adapter.startRuntime({ ...sessionStartInput({}), platformMcp })
    expect(latestOptions(harness).mcpServers).toBeUndefined()
    const bindings = harness.queries.at(-1)?.mcpBindings[0]
    assert(bindings)
    expect(Object.values(bindings)).toEqual([
      {
        alwaysLoad: true,
        headers: { Authorization: 'Bearer grant-token' },
        type: 'http',
        url: 'http://127.0.0.1:3301/mcp',
      },
    ])
    await harness.adapter.stopAll()
  })

  it('disables provider transcript persistence only for ephemeral sessions', async () => {
    const normal = claudeHarness()
    await normal.adapter.startRuntime(sessionStartInput({}))
    expect('persistSession' in latestOptions(normal)).toBe(false)
    await normal.adapter.stopAll()

    const ephemeral = claudeHarness()
    await ephemeral.adapter.startRuntime(sessionStartInput({ ephemeral: true }))
    expect(latestOptions(ephemeral).persistSession).toBe(false)
    await ephemeral.adapter.stopAll()
  })

  it('asks for the output schema a session was started with, and reports the parsed answer', async () => {
    const harness = claudeHarness()
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } } }
    await harness.adapter.startRuntime({
      ...sessionStartInput({ ephemeral: true }),
      outputSchema: schema,
    })
    expect(latestOptions(harness).outputFormat).toEqual({ type: 'json_schema', schema })
    await harness.adapter.stopAll()
  })

  it('treats ultrathink as a prompt keyword instead of an effort flag', async () => {
    const harness = claudeHarness()
    const input = providerTurnInput({
      messageText: 'Investigate the edge cases',
      options: { effort: 'ultrathink' },
    })

    const pending = harness.adapter.sendTurn(input)
    await waitFor(() => harness.prompts.length === 1, 'prompt was never pushed')

    expect(latestOptions(harness).effort).toBe('high')
    expect(contentBlocks(harness.prompts[0])).toEqual([
      { text: 'Ultrathink:\nInvestigate the edge cases', type: 'text' },
    ])

    latestQuery(harness).emit(successResult())
    await pending
    await harness.adapter.stopAll()
  })

  it('pairs ultracode with xhigh and the session setting', async () => {
    const harness = claudeHarness()

    await harness.adapter.startRuntime(sessionStartInput({ options: { effort: 'ultracode' } }))

    const options = latestOptions(harness)
    expect(options.effort).toBe('xhigh')
    expect(options.settings).toEqual({ ultracode: true })
    await harness.adapter.stopAll()
  })

  it('passes the advertised thinking toggle as a native session setting', async () => {
    const harness = claudeHarness()

    await harness.adapter.startRuntime(
      sessionStartInput({ model: SYNTHETIC_HAIKU, options: { thinking: true } }),
    )

    const options = latestOptions(harness)
    expect(options.thinking).toBeUndefined()
    expect(options.settings).toEqual({ alwaysThinkingEnabled: true })
    expect('maxThinkingTokens' in options).toBe(false)
    await harness.adapter.stopAll()
  })

  it('disables the native thinking setting when the selection turns it off', async () => {
    const harness = claudeHarness()

    await harness.adapter.startRuntime(
      sessionStartInput({ model: SYNTHETIC_HAIKU, options: { thinking: false } }),
    )

    const options = latestOptions(harness)
    expect(options.thinking).toBeUndefined()
    expect(options.settings).toEqual({ alwaysThinkingEnabled: false })
    await harness.adapter.stopAll()
  })

  /**
   * Effort is fixed when the query is created, so reusing the session would
   * silently run the new level at the old one.
   */
  it('restarts the session when the session switches effort, and reuses it when it does not', async () => {
    const harness = claudeHarness()
    const sessionId = v.parse(sessionIdSchema, '15b75762-df30-5533-9c86-1a6e6d4af593')

    await harness.adapter.startRuntime(sessionStartInput({ options: { effort: 'low' }, sessionId }))
    await harness.adapter.startRuntime(sessionStartInput({ options: { effort: 'low' }, sessionId }))
    expect(harness.queries).toHaveLength(1)

    await harness.adapter.startRuntime(sessionStartInput({ options: { effort: 'max' }, sessionId }))
    expect(harness.queries).toHaveLength(2)
    expect(latestOptions(harness).effort).toBe('max')
    await harness.adapter.stopAll()
  })

  it('restarts the SDK query when the supported fast-mode selection changes', async () => {
    const harness = claudeHarness()
    await harness.adapter.startRuntime(sessionStartInput({ options: { fastMode: true } }))
    expect(latestOptions(harness).settings).toEqual({ fastMode: true })
    await harness.adapter.startRuntime(sessionStartInput({ options: { fastMode: false } }))
    expect(harness.queries).toHaveLength(2)
    expect(latestOptions(harness).settings).toBeUndefined()
    await harness.adapter.stopAll()
  })

  it('drops a missing attachment blob and still sends the turn', async () => {
    const harness = claudeHarness()
    const attachment = imageAttachment({ id: 'attachment-deleted', name: 'gone.png' })
    const input = providerTurnInput({ attachments: [attachment], messageText: 'still here' })

    const pending = harness.adapter.sendTurn(input)
    await waitFor(() => harness.prompts.length === 1, 'prompt was never pushed')

    expect(contentBlocks(harness.prompts[0])).toEqual([{ text: 'still here', type: 'text' }])
    expect(await waitForEvent(harness, 'runtime.warning')).toMatchObject({
      payload: { message: 'Attachment gone.png is missing and was not sent.' },
      sessionId: input.sessionId,
    })

    latestQuery(harness).emit(successResult())
    await pending
    await harness.adapter.stopAll()
  })
})

describe('ClaudeProviderAdapter catalog', () => {
  it('lists the CLI catalog and reports the CLI that answered it', async () => {
    const harness = claudeHarness()
    const snapshot = await harness.adapter.snapshot()

    expect(snapshot.version).toBe(FAKE_CLAUDE_EXECUTABLE.version)
    expect(snapshot.models.filter((model) => model.status === 'current')[0]?.slug).toBe(
      SYNTHETIC_OPUS,
    )
    expect(harness.probes.map((probe) => probe.pathToClaudeCodeExecutable)).toEqual([
      FAKE_CLAUDE_EXECUTABLE.path,
    ])
  })

  it('runs sessions on the resolved CLI', async () => {
    const harness = claudeHarness()

    await harness.adapter.startRuntime(sessionStartInput({}))

    expect(latestOptions(harness).pathToClaudeCodeExecutable).toBe(FAKE_CLAUDE_EXECUTABLE.path)
    await harness.adapter.stopAll()
  })

  /** Without the probe a first session would start with no effort or context window. */
  it('probes once before the first session and reuses the catalog after', async () => {
    const harness = claudeHarness()

    await harness.adapter.startRuntime(sessionStartInput({}))
    await harness.adapter.startRuntime(
      sessionStartInput({ sessionId: v.parse(sessionIdSchema, SECOND_SESSION_ID) }),
    )

    expect(harness.probes).toHaveLength(1)
    expect(latestOptions(harness).effort).toBe('high')
    await harness.adapter.stopAll()
  })

  it('reports a missing configured binary with its fix instead of falling back', async () => {
    const adapter = new ClaudeProviderAdapter({
      attachmentsDir,
      auth: signedInClaudeAuth(),
      createQuery: () => expect.unreachable('No CLI may run without an executable.'),
      resolveExecutable: () =>
        resolveClaudeExecutable({
          binaryPath: '/missing/claude',
          env: {},
          probe: { bundled: () => null, version: async () => null, which: () => null },
        }),
    })

    const snapshot = await adapter.snapshot()

    expect(snapshot.status).toBe('error')
    expect(snapshot.message).toContain('clear it to use the installed `claude`')
  })
})

function claudeHarness(
  acknowledgeStop = true,
  historyRunner?: ClaudeHistoryRunner,
  agentDiagnostics?: AgentDiagnosticsSource,
  projectMcpApprovalsFile?: string,
): ClaudeHarness {
  const events: ProviderRuntimeEvent[] = []
  const options: Options[] = []
  const prompts: SDKUserMessage[] = []
  const probes: Options[] = []
  const queries: FakeClaudeQuery[] = []

  const adapter = new ClaudeProviderAdapter({
    env: {},
    ...(agentDiagnostics ? { agentDiagnostics } : {}),
    ...(projectMcpApprovalsFile ? { projectMcpApprovalsFile } : {}),
    historyRunner,
    attachmentsDir,
    auth: signedInClaudeAuth(),
    createQuery: (input) => {
      if (input.options.strictMcpConfig) {
        probes.push(input.options)
        return new FakeClaudeQuery() as unknown as Query
      }
      const query = new FakeClaudeQuery()
      query.acknowledgeClose = acknowledgeStop
      queries.push(query)
      options.push(input.options)
      void collectPrompts(input.prompt, prompts)
      // The real query's iterator ends when the abort controller fires; without
      // this the pump would sit on a promise that never settles after stopAll().
      input.options.abortController?.signal.addEventListener(
        'abort',
        () => {
          if (acknowledgeStop) query.finish()
        },
        {
          once: true,
        },
      )
      // NOTHING is emitted here. The real CLI withholds `system`/`init` until a
      // prompt is pushed; faking it unprompted is exactly what hid the start
      // deadlock from this suite. Tests that want `init` emit it themselves.
      return query as unknown as Query
    },
    resolveExecutable: resolveFakeClaudeExecutable,
  })
  adapter.subscribeEvents((event) => {
    events.push(event)
  })

  return { adapter, events, options, probes, prompts, queries }
}

async function collectPrompts(prompt: AsyncIterable<SDKUserMessage>, prompts: SDKUserMessage[]) {
  for await (const message of prompt) {
    prompts.push(message)
  }
}

function latestQuery(harness: ClaudeHarness) {
  const query = harness.queries.at(-1)
  assert(query, 'no query was created')
  return query
}

function latestOptions(harness: ClaudeHarness) {
  const options = harness.options.at(-1)
  assert(options, 'no query options were captured')
  return options
}

function contentDeltas(harness: ClaudeHarness) {
  return harness.events.filter((event) => event.type === 'content.delta')
}

/** A string body would break every index assertion, so narrow it away up front. */
function contentBlocks(message: SDKUserMessage) {
  const content = message.message.content
  assert(Array.isArray(content), 'prompt content was not a block array')
  return content
}

async function waitForEvent<Type extends ProviderRuntimeEvent['type']>(
  harness: ClaudeHarness,
  type: Type,
) {
  await waitFor(
    () => harness.events.some((event) => event.type === type),
    `no ${type} event was emitted`,
  )
  const event = harness.events.find(
    (candidate): candidate is Extract<ProviderRuntimeEvent, { type: Type }> =>
      candidate.type === type,
  )
  assert(event, `no ${type} event was emitted`)
  return event
}

/** In emission order, which `waitForEvent` cannot give: it always finds the first. */
function openedRequests(harness: ClaudeHarness) {
  return harness.events.filter(
    (event): event is Extract<ProviderRuntimeEvent, { type: 'request.opened' }> =>
      event.type === 'request.opened',
  )
}

async function waitFor(predicate: () => boolean, label: string) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (predicate()) return

    await new Promise((resolve) => setTimeout(resolve, 2))
  }

  assert(predicate(), label)
}

/** The shape the CLI proposes for a Bash call: a persistent rule plus a session read grant. */
const BASH_SUGGESTIONS: PermissionUpdate[] = [
  {
    behavior: 'allow',
    destination: 'localSettings',
    rules: [{ ruleContent: 'ls -la', toolName: 'Bash' }],
    type: 'addRules',
  },
  {
    behavior: 'allow',
    destination: 'session',
    rules: [{ ruleContent: '//tmp/**', toolName: 'Read' }],
    type: 'addRules',
  },
]

function approvalDecisions(event: ProviderRuntimeEvent) {
  assert(event.type === 'request.opened', `expected request.opened, got ${event.type}`)
  return event.payload.options?.map((option) => option.decision)
}

function canUseToolOptions(): Parameters<CanUseTool>[2] {
  return {
    requestId: 'permission-request-1',
    signal: new AbortController().signal,
    toolUseID: 'toolu_1',
  }
}

/** The SDK's `AskUserQuestionInput`: 1-4 questions, 2-4 label/description options each. */
function askUserQuestionInput() {
  return {
    questions: [
      {
        header: 'Library',
        multiSelect: false,
        options: [
          { description: 'Small and modern', label: 'date-fns' },
          // No description: an option that carries none must not invent one.
          { label: 'dayjs' },
        ],
        question: 'Which date library?',
      },
      {
        header: 'Extras',
        multiSelect: true,
        options: [{ label: 'Tests' }, { label: 'Docs' }],
        question: 'Which extras?',
      },
      // Unreadable: no question text, so it is dropped instead of failing the turn.
      { header: 'Ghost', options: [] },
    ],
  }
}

function imageAttachment(
  overrides: Partial<Extract<ChatAttachment, { type: 'image' }>> = {},
): Extract<ChatAttachment, { type: 'image' }> {
  return {
    id: 'attachment-1',
    mimeType: 'image/png',
    name: 'shot.png',
    sizeBytes: PNG_BYTES.byteLength,
    type: 'image',
    ...overrides,
  }
}

function modelSelection(options?: ModelSelection['options']): ModelSelection {
  return {
    model: SYNTHETIC_OPUS,
    providerInstanceId: DEFAULT_CLAUDE_PROVIDER_SETTINGS.providerInstanceId,
    ...(options ? { options } : {}),
  }
}

function sessionStartInput(overrides: {
  model?: string
  ephemeral?: boolean
  interactionMode?: InteractionMode
  options?: ModelSelection['options']
  resumeExisting?: boolean
  runtimeMode?: RuntimeMode
  sessionId?: SessionId
}): ProviderRuntimeStartInput {
  return {
    cwd: WORKSPACE_ROOT,
    ...(overrides.ephemeral === undefined ? {} : { ephemeral: overrides.ephemeral }),
    interactionMode: overrides.interactionMode ?? DEFAULT_INTERACTION_MODE,
    modelSelection: {
      ...modelSelection(overrides.options),
      ...(overrides.model ? { model: overrides.model } : {}),
    },
    providerInstanceId: DEFAULT_CLAUDE_PROVIDER_SETTINGS.providerInstanceId,
    runtimeMode: overrides.runtimeMode ?? 'full-access',
    runtimeEpoch: 'runtime-epoch',
    sessionId:
      overrides.sessionId ?? v.parse(sessionIdSchema, 'ee84050b-1b17-5fe8-9f71-0983f1fceccc'),
    resumeExisting: overrides.resumeExisting,
  }
}

function providerTurnInput(
  overrides: {
    attachments?: ChatAttachment[]
    interactionMode?: InteractionMode
    messageText?: string
    options?: ModelSelection['options']
    turnId?: string
  } = {},
): ProviderTurnInput {
  const sessionId = v.parse(sessionIdSchema, 'ee84050b-1b17-5fe8-9f71-0983f1fceccc')
  const turnId = v.parse(turnIdSchema, overrides.turnId ?? 'turn-1')
  const selection = modelSelection(overrides.options)
  const interactionMode = overrides.interactionMode ?? DEFAULT_INTERACTION_MODE

  return {
    attachments: overrides.attachments ?? [],
    cwd: WORKSPACE_ROOT,
    interactionMode,
    messageText: overrides.messageText ?? 'Say hello',
    modelSelection: selection,
    providerInstanceId: DEFAULT_CLAUDE_PROVIDER_SETTINGS.providerInstanceId,
    runtimeMode: 'full-access',
    sessionId,
    runtimeEpoch: 'runtime-epoch',
    turnId,
  }
}

function runtimeWarnings(harness: ClaudeHarness) {
  return harness.events.filter((event) => event.type === 'runtime.warning')
}

type ClaudeSystemMessage = Extract<SDKMessage, { type: 'system' }>

/**
 * Distributes over the union so every fixture below is checked against the real
 * SDK member: a field the SDK does not declare, or a subtype it never had,
 * fails to compile here instead of asserting a mapping that cannot happen.
 */
type SystemMessageFields<Message = ClaudeSystemMessage> = Message extends ClaudeSystemMessage
  ? Omit<Message, 'session_id' | 'type' | 'uuid'>
  : never

function systemMessage(fields: SystemMessageFields): SDKMessage {
  return { ...fields, session_id: SESSION_ID, type: 'system', uuid: SYSTEM_UUID } as SDKMessage
}

function hookStarted(): SDKMessage {
  return systemMessage({
    hook_event: 'SessionStart',
    hook_id: 'hook-1',
    hook_name: 'format',
    subtype: 'hook_started',
  })
}

function hookResponse(): SDKMessage {
  return systemMessage({
    exit_code: 0,
    hook_event: 'SessionStart',
    hook_id: 'hook-1',
    hook_name: 'format',
    outcome: 'success',
    output: 'ok',
    stderr: '',
    stdout: 'ok',
    subtype: 'hook_response',
  })
}

/** A message type the installed SDK does not declare — the next SDK release. */
function unknownMessage(): SDKMessage {
  return {
    session_id: SESSION_ID,
    type: 'quantum_flux',
    uuid: SYSTEM_UUID,
  } as unknown as SDKMessage
}

/** `vcs_state_changed` is real on the wire but absent from the typed union. */
function unknownSystemSubtype(): SDKMessage {
  return {
    kind: 'commit',
    session_id: SESSION_ID,
    subtype: 'vcs_state_changed',
    type: 'system',
    uuid: SYSTEM_UUID,
  } as unknown as SDKMessage
}

/**
 * The whole mapping table, in emission order. `event: null` means the message is
 * understood and deliberately dropped — it must produce NO runtime event at all,
 * and above all no `runtime.warning`.
 */
const MESSAGE_MAPPINGS: ReadonlyArray<{
  event: ProviderRuntimeEvent['type'] | null
  message: SDKMessage
  payload?: Record<string, unknown>
}> = [
  { event: 'hook.started', message: hookStarted() },
  {
    event: 'hook.progress',
    message: systemMessage({
      hook_event: 'PostToolUse',
      hook_id: 'hook-2',
      hook_name: 'lint',
      output: 'clean',
      stderr: '',
      stdout: 'clean',
      subtype: 'hook_progress',
    }),
    payload: { hookId: 'hook-2', output: 'clean' },
  },
  { event: 'hook.completed', message: hookResponse() },
  {
    event: 'runtime.state.changed',
    message: systemMessage({ status: 'compacting', subtype: 'status' }),
    payload: { reason: 'status:compacting', state: 'waiting' },
  },
  {
    event: 'runtime.state.changed',
    message: systemMessage({
      attempt: 2,
      error: 'overloaded',
      error_status: 529,
      max_retries: 5,
      retry_delay_ms: 1_000,
      subtype: 'api_retry',
    }),
    payload: { reason: 'api_retry:2/5', state: 'running' },
  },
  {
    event: 'runtime.state.changed',
    message: systemMessage({
      request_id: 'req-1',
      status: 'started',
      subtype: 'control_request_progress',
    }),
    payload: { reason: 'control_request:started', state: 'running' },
  },
  {
    event: 'runtime.state.changed',
    message: systemMessage({ state: 'requires_action', subtype: 'session_state_changed' }),
    payload: { reason: 'session_state:requires_action', state: 'waiting' },
  },
  {
    event: 'runtime.exited',
    message: systemMessage({ reason: 'host_exit', subtype: 'worker_shutting_down' }),
    payload: { exitKind: 'graceful', reason: 'host_exit', recoverable: true },
  },
  {
    event: 'task.started',
    message: systemMessage({
      description: 'Explore the repo',
      subagent_type: 'explorer',
      task_id: 'task-1',
      subtype: 'task_started',
    }),
    payload: { description: 'Explore the repo', taskId: 'task-1', taskType: 'explorer' },
  },
  {
    event: 'task.progress',
    message: systemMessage({
      description: 'Reading files',
      last_tool_name: 'Read',
      subtype: 'task_progress',
      task_id: 'task-1',
      usage: { duration_ms: 10, tool_uses: 2, total_tokens: 40 },
    }),
    payload: { description: 'Reading files', lastToolName: 'Read', taskId: 'task-1' },
  },
  {
    event: 'task.progress',
    message: systemMessage({
      patch: { description: 'Paused by the user', status: 'paused' },
      subtype: 'task_updated',
      task_id: 'task-1',
    }),
    payload: { description: 'Paused by the user', taskId: 'task-1' },
  },
  {
    event: 'task.completed',
    message: systemMessage({
      patch: { error: 'killed by the user', status: 'killed' },
      subtype: 'task_updated',
      task_id: 'task-1',
    }),
    payload: { status: 'stopped', summary: 'killed by the user', taskId: 'task-1' },
  },
  {
    event: 'task.completed',
    message: systemMessage({
      output_file: '/tmp/report.md',
      status: 'completed',
      subtype: 'task_notification',
      summary: 'Found the bug',
      task_id: 'task-1',
    }),
    payload: { status: 'completed', summary: 'Found the bug', taskId: 'task-1' },
  },
  {
    event: 'files.persisted',
    message: systemMessage({
      failed: [{ error: 'too big', filename: 'huge.bin' }],
      files: [{ file_id: 'file-1', filename: 'notes.md' }],
      processed_at: '2026-05-28T00:00:00.000Z',
      subtype: 'files_persisted',
    }),
    payload: {
      failed: [{ error: 'too big', filename: 'huge.bin' }],
      files: [{ fileId: 'file-1', filename: 'notes.md' }],
    },
  },
  {
    event: 'item.completed',
    message: systemMessage({
      message: 'Bash is blocked by a permission rule.',
      subtype: 'permission_denied',
      tool_name: 'Bash',
      tool_use_id: 'toolu_denied',
    }),
    payload: {
      detail: 'Bash is blocked by a permission rule.',
      itemType: 'command_execution',
      status: 'declined',
    },
  },
  {
    event: 'model.rerouted',
    message: systemMessage({
      api_refusal_category: 'cyber',
      content: 'Switched models.',
      direction: 'retry',
      fallback_model: 'claude-sonnet-5',
      original_model: 'claude-opus-5',
      request_id: 'req-2',
      subtype: 'model_refusal_fallback',
      trigger: 'refusal',
    }),
    payload: {
      fromModel: 'claude-opus-5',
      reason: 'refusal:cyber',
      toModel: 'claude-sonnet-5',
    },
  },
  {
    event: 'runtime.warning',
    message: systemMessage({
      content: 'The model declined and there is no fallback.',
      original_model: 'claude-opus-5',
      request_id: 'req-3',
      subtype: 'model_refusal_no_fallback',
    }),
    payload: { message: 'The model declined and there is no fallback.' },
  },
  {
    event: 'runtime.error',
    message: systemMessage({
      error: 'disk full',
      key: { projectKey: 'platform', sessionId: SESSION_ID },
      subtype: 'mirror_error',
    }),
    payload: {
      class: 'provider_mirror_error',
      message: 'Claude workspace mirror error: disk full',
    },
  },
  {
    event: 'runtime.warning',
    message: systemMessage({
      key: 'context_limit',
      priority: 'immediate',
      subtype: 'notification',
      text: 'You are near the context limit.',
    }),
    payload: { message: 'You are near the context limit.' },
  },
  {
    event: null,
    message: systemMessage({
      key: 'tip',
      priority: 'low',
      subtype: 'notification',
      text: 'Try /compact.',
    }),
  },
  {
    event: 'runtime.warning',
    message: systemMessage({
      content: 'A Stop hook blocked continuation.',
      level: 'warning',
      subtype: 'informational',
    }),
    payload: { message: 'A Stop hook blocked continuation.' },
  },
  {
    event: null,
    message: systemMessage({
      content: 'Transcript note.',
      level: 'notice',
      subtype: 'informational',
    }),
  },
  {
    event: null,
    message: systemMessage({
      estimated_tokens: 120,
      estimated_tokens_delta: 20,
      subtype: 'thinking_tokens',
    }),
  },
  {
    event: 'tasks.roster',
    message: systemMessage({
      subtype: 'background_tasks_changed',
      tasks: [{ description: 'dev server', task_id: 'task-2', task_type: 'shell' }],
    }),
    payload: { tasks: [{ description: 'dev server', taskId: 'task-2', taskType: 'shell' }] },
  },
  {
    event: null,
    message: systemMessage({
      commands: [{ argumentHint: '', description: 'Compact the session', name: 'compact' }],
      subtype: 'commands_changed',
    }),
  },
  {
    event: null,
    message: systemMessage({ content: '$0.42', subtype: 'local_command_output' }),
  },
  {
    event: null,
    message: systemMessage({
      memories: [{ path: '/memory/notes.md', scope: 'personal' }],
      mode: 'select',
      subtype: 'memory_recall',
    }),
  },
  {
    event: null,
    message: systemMessage({
      elicitation_id: 'elicit-1',
      mcp_server_name: 'linear',
      subtype: 'elicitation_complete',
    }),
  },
  {
    event: null,
    message: systemMessage({ name: 'formatter', status: 'installed', subtype: 'plugin_install' }),
  },
  {
    event: 'conversation.state.changed',
    message: systemMessage({
      compact_metadata: { pre_tokens: 100_000, trigger: 'auto' },
      subtype: 'compact_boundary',
    }),
    payload: { state: 'compacted' },
  },
  {
    event: 'conversation.started',
    message: {
      new_conversation_id: '44444444-4444-4444-8444-444444444444',
      session_id: SESSION_ID,
      type: 'conversation_reset',
      uuid: SYSTEM_UUID,
    },
    payload: { providerConversationMarker: '44444444-4444-4444-8444-444444444444' },
  },
  {
    event: null,
    message: {
      session_id: SESSION_ID,
      suggestion: 'Ask about the failing test',
      type: 'prompt_suggestion',
      uuid: SYSTEM_UUID,
    },
  },
]

/** The owner's turn from push to result, lifecycle frames included. */
async function runOwnTurn(harness: ClaudeHarness, input: ProviderTurnInput, reply: string) {
  const pushed = harness.prompts.length
  const pending = harness.adapter.sendTurn(input)
  await waitFor(() => harness.prompts.length > pushed, 'the prompt was never pushed')
  const uuid = harness.prompts.at(-1)?.uuid
  assert(uuid, 'the prompt carried no uuid')
  const query = latestQuery(harness)
  query.emit(commandLifecycle(uuid, 'queued'))
  query.emit(commandLifecycle(uuid, 'started'))
  query.emit(initMessage())
  query.emit(assistantText(reply))
  query.emit(successResult())
  query.emit(commandLifecycle(uuid, 'completed'))
  await pending
}

function mcpAlerts(harness: ClaudeHarness) {
  return harness.events.filter(
    (event): event is Extract<ProviderRuntimeEvent, { type: 'mcp.status.updated' }> =>
      event.type === 'mcp.status.updated',
  )
}

function turnsStarted(harness: ClaudeHarness) {
  return harness.events.filter(
    (event): event is Extract<ProviderRuntimeEvent, { type: 'turn.started' }> =>
      event.type === 'turn.started',
  )
}

function turnsCompleted(harness: ClaudeHarness) {
  return harness.events.filter(
    (event): event is Extract<ProviderRuntimeEvent, { type: 'turn.completed' }> =>
      event.type === 'turn.completed',
  )
}

function assistantReplies(harness: ClaudeHarness) {
  return harness.events.flatMap((event) =>
    event.type === 'item.completed' && event.payload.itemType === 'assistant_message'
      ? [{ text: event.payload.detail, turnId: event.turnId }]
      : [],
  )
}

function taskNotification(): SDKMessage {
  return systemMessage({
    output_file: '/tmp/sleep.log',
    status: 'completed',
    subtype: 'task_notification',
    summary: 'sleep 20 finished',
    task_id: 'task-sleep',
  })
}

function initMessage(): SDKMessage {
  return {
    apiKeySource: 'none',
    claude_code_version: '9.9.9',
    cwd: WORKSPACE_ROOT,
    mcp_servers: [],
    model: 'claude-opus-5',
    output_style: 'default',
    permissionMode: 'bypassPermissions',
    plugins: [],
    session_id: SESSION_ID,
    skills: [],
    slash_commands: [],
    subtype: 'init',
    tools: [],
    type: 'system',
    uuid: '11111111-1111-4111-8111-111111111111',
  }
}

function textDelta(text: string): SDKMessage {
  return {
    event: { delta: { text, type: 'text_delta' }, index: 0, type: 'content_block_delta' },
    parent_tool_use_id: null,
    session_id: SESSION_ID,
    type: 'stream_event',
    uuid: '22222222-2222-4222-8222-222222222222',
  }
}

function rateLimitEvent(info: SDKRateLimitInfo): SDKMessage {
  return {
    rate_limit_info: info,
    session_id: SESSION_ID,
    type: 'rate_limit_event',
    uuid: SYSTEM_UUID,
  }
}

function successResult(): SDKMessage {
  return {
    ...resultBase(),
    result: 'done',
    subtype: 'success' as const,
  }
}

function interruptedResult(): SDKMessage {
  return {
    ...resultBase(),
    errors: [],
    is_error: true,
    subtype: 'error_during_execution' as const,
    terminal_reason: 'aborted_streaming' as const,
  }
}

function errorResult(message: string): SDKMessage {
  return {
    ...resultBase(),
    errors: ['[ede_diagnostic] internal telemetry', message],
    is_error: true,
    subtype: 'error_during_execution' as const,
  }
}

function resultBase() {
  return {
    duration_api_ms: 5,
    duration_ms: 10,
    is_error: false,
    modelUsage: {},
    num_turns: 1,
    permission_denials: [],
    session_id: SESSION_ID,
    stop_reason: null,
    total_cost_usd: 0,
    type: 'result' as const,
    usage: fakeUsage(),
    uuid: '33333333-3333-4333-8333-333333333333' as const,
  }
}

/**
 * `NonNullableUsage` spells out every nested Anthropic usage record. The adapter
 * reads only the token counters through `asRecord`, so fabricating the rest
 * would be noise that asserts nothing.
 */
function fakeUsage() {
  return { input_tokens: 5, output_tokens: 7 } as Extract<SDKMessage, { type: 'result' }>['usage']
}

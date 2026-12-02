import {
  createOrchestrationFixture,
  FIXTURE_SESSION_ID,
} from '../../../../test/factories/orchestration'
import { ProviderSessionReaper } from '../../provider-session-reaper'
import { Database } from 'bun:sqlite'
import { drizzle } from 'drizzle-orm/bun-sqlite'
import { Elysia } from 'elysia'
import { initializePlatformDatabase } from '../../../db/initialize'
import * as schema from '../../../db/schema'
import { McpGrantRegistry } from '../../../mcp/grants'
import { mcpRoutes } from '../../../mcp/routes'
import { ProviderService } from '../../provider-service'
import { ProviderAdapterRegistry } from '../../provider-adapter-registry'
import { ProviderSessionDirectory } from '../../provider-session-directory'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { assert, describe, expect, it } from 'vitest'
import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_PROVIDER_INSTANCE_ID,
  DEFAULT_RUNTIME_MODE,
  sessionIdSchema,
  approvalRequestIdSchema,
  chatAgentSchema,
  chatAgentToolSchema,
  turnIdSchema,
  type ProviderInstanceId,
} from '@workspace/contracts'
import * as v from 'valibot'
import { readFsLogs } from 'evlog/fs'
import { CodexProviderAdapter } from '../codex'
import { McpSignInAttempts } from '../../mcp-sign-in'
import { createNativeSessionProjection } from '../../../orchestration/tests/factories/native-session'
import { SESSION_ID } from '../../../orchestration/tests/factories/projection'
import { runtimeInterruptedByRestart } from '../../../orchestration/utils/restart-interruption'
import { codexHistoryResponseSchema } from '../utils/codex-history'
import type { ProviderRuntimeEvent, ProviderTurnInput } from '../../types'
import {
  flushObservability,
  initializeObservability,
  resetObservabilityForTests,
} from '../../../observability/runtime'

const fakeCodexScript = `#!/usr/bin/env node
const readline = require('node:readline');

if (process.argv[2] === '--version') {
  console.error('snapshot should use app-server initialize for version');
  process.exit(72);
}

if (process.argv[2] !== 'app-server') {
  console.error('unsupported fake codex command');
  process.exit(1);
}

if (process.env.PLATFORM_FAKE_CODEX_MODE === 'delayed-exit') process.on('SIGTERM', () => setTimeout(() => process.exit(0), 100));

let threadStartCount = 0;
let turnStartCount = 0;
let lastSessionStartParams = null;

// One JSON line per app-server event a test needs to see from the outside: the
// working directory each process was spawned in, and the params of every
// request whose payload is the thing under test.
const spawnLogPath = process.env.PLATFORM_FAKE_CODEX_SPAWN_LOG;
function record(entry) {
  if (!spawnLogPath) return;
  require('node:fs').appendFileSync(spawnLogPath, JSON.stringify(entry) + '\\n');
}
record({ cwd: process.cwd(), event: 'spawn', pid: process.pid });

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\\n');
}

function fail(id, message) {
  send({ id, error: { message } });
}

function fakeSession(turns = []) {
  return {
    cliVersion: '9.9.9',
    createdAt: 0,
    cwd: '/Users/shaul/Desktop/platform',
    ephemeral: false,
    id: 'provider-thread-1',
    modelProvider: 'openai',
    path: process.env.PLATFORM_FAKE_CODEX_MODE === 'resumed-token-usage' ? require('node:path').join(process.env.PLATFORM_FAKE_CODEX_PROJECT, 'rollout.jsonl') : null,
    preview: 'Say hello',
    projectId: null,
    sessionId: 'provider-session-1',
    source: 'appServer',
    status: { type: 'idle' },
    turns,
    updatedAt: 0,
  };
}

function fakeTurn(status = 'completed', items = []) {
  return {
    id: 'provider-turn-' + Math.max(turnStartCount, 1),
    items,
    status,
  };
}

function fakeModel() {
  return {
    defaultReasoningEffort: 'medium',
    description: 'Fake Codex model',
    displayName: 'GPT-5.5',
    hidden: false,
    id: 'gpt-5.5',
    isDefault: true,
    model: 'gpt-5.5',
    supportedReasoningEfforts: [
      { description: 'Fastest responses', reasoningEffort: 'low' },
      { description: 'Balanced', reasoningEffort: 'medium' },
      { description: 'Deeper reasoning', reasoningEffort: 'high' },
      { description: 'Even deeper reasoning', reasoningEffort: 'xhigh' },
      { description: 'Maximum reasoning depth', reasoningEffort: 'max' },
      { description: 'Maximum reasoning with delegation', reasoningEffort: 'ultra' },
      { description: 'An effort level this schema predates', reasoningEffort: 'hyperdrive' },
    ],
  };
}

function fakeModelWithoutReasoningEfforts() {
  return { ...fakeModel(), supportedReasoningEfforts: [] };
}

function sendReasoningEvents() {
  const long = process.env.PLATFORM_FAKE_CODEX_MODE?.startsWith('reasoning-long');
  const parts = long ? ['A'.repeat(640), 'B'.repeat(640)] : ['Inspecting the repo.'];
  const params = { threadId: 'provider-thread-1', turnId: fakeTurn().id, itemId: 'reasoning-1' };
  if (!process.env.PLATFORM_FAKE_CODEX_MODE?.endsWith('final-only')) {
    for (const [index, delta] of parts.entries()) {
      const raw = process.env.PLATFORM_FAKE_CODEX_MODE === 'reasoning-long-mixed' && index === 1;
      send({ method: raw ? 'item/reasoning/textDelta' : 'item/reasoning/summaryTextDelta', params: { ...params, ...(raw ? { contentIndex: index } : { summaryIndex: index }), delta } });
    }
  }
  const contentOnly = process.env.PLATFORM_FAKE_CODEX_MODE === 'reasoning-long-content-final-only';
  const item = { id: 'reasoning-1', type: 'reasoning', summary: contentOnly ? [] : parts, content: contentOnly ? parts : ['unused full reasoning'] };
  send({ method: 'item/completed', params: { ...params, item } });
  send({ method: 'item/completed', params: { ...params, item } });
}

function sendAgentMessageItemCompleted(itemId, text) {
  send({
    method: 'item/completed',
    params: {
      threadId: 'provider-thread-1',
      turnId: fakeTurn().id,
      completedAtMs: process.env.PLATFORM_FAKE_CODEX_MODE?.startsWith('native-projection') ? Date.now() : 1770000002000,
      item: {
        id: itemId,
        type: 'agentMessage',
        text,
      },
    },
  });
}

function assertStartParams(message) {
  if (message.params.cwd !== process.env.PLATFORM_FAKE_CODEX_PROJECT) {
    fail(message.id, 'cwd was not normalized');
    return false;
  }
  if (message.params.model !== 'codex') {
    fail(message.id, 'model mismatch');
    return false;
  }
  if (message.params.approvalPolicy !== 'never') {
    fail(message.id, 'approval policy mismatch');
    return false;
  }
  if (message.params.sandbox !== 'danger-full-access') {
    fail(message.id, 'sandbox mismatch');
    return false;
  }
  if (message.params.serviceTier !== undefined && typeof message.params.serviceTier !== 'string') {
    fail(message.id, 'thread service tier mismatch');
    return false;
  }
  return true;
}

function assertTurnParams(message) {
  if (process.env.PLATFORM_FAKE_CODEX_MODE === 'local-image') {
    const image = message.params.input.find((item) => item.type === 'localImage');
    if (!image || require('node:fs').readFileSync(image.path, 'utf8') !== 'synthetic-image') {
      fail(message.id, 'Stored image was not passed by native localImage path');
      return false;
    }
  }
  if (message.params.model !== 'codex') {
    fail(message.id, 'turn model mismatch');
    return false;
  }
  if (message.params.approvalPolicy !== 'never') {
    fail(message.id, 'turn approval policy mismatch');
    return false;
  }
  if (message.params.sandboxPolicy?.type !== 'dangerFullAccess') {
    fail(message.id, 'turn sandbox policy mismatch');
    return false;
  }
  if (message.params.serviceTier !== undefined && typeof message.params.serviceTier !== 'string') {
    fail(message.id, 'turn service tier mismatch');
    return false;
  }

  const input = Array.isArray(message.params.input) ? message.params.input : [];
  const image = input.find((item) => item.type === 'image');
  if (!image) return true;

  if (image.url !== 'data:image/png;base64,abc') {
    fail(message.id, 'image data URL was not passed to Codex');
    return false;
  }
  if (message.params.effort !== 'high') {
    fail(message.id, 'reasoning effort mismatch');
    return false;
  }
  if (message.params.serviceTier !== 'fast') {
    fail(message.id, 'fast mode mismatch');
    return false;
  }
  return true;
}

function sendMcpRequests(mode) {
  const parent = { threadId: 'provider-thread-1', turnId: fakeTurn().id };
  const child = { threadId: 'mcp-child', turnId: 'mcp-child-turn' };
  send({ method: 'item/started', params: { ...parent, item: { id: 'mcp-spawn', type: 'subAgentActivity', agentThreadId: child.threadId, agentPath: '/root/mcp', kind: 'started' } } });
  send({ method: 'thread/started', params: { thread: { ...fakeSession(), id: child.threadId, source: { subAgent: { thread_spawn: { parent_thread_id: parent.threadId, agent_nickname: 'MCP', agent_role: 'explorer' } } } } } });
  send({ method: 'turn/started', params: { threadId: child.threadId, turn: { id: child.turnId, status: 'inProgress', items: [] } } });
  const fields = mode === 'mcp-once-only' ? ['once'] : ['once', 'session', 'always'];
  let requestedSchema = { properties: { approval: { enum: fields } }, required: ['approval'] };
  if (mode === 'mcp-required') requestedSchema = { properties: { email: { type: 'string' } }, required: ['email'] };
  if (mode === 'mcp-unknown') requestedSchema = { properties: 123 };
  const params = { mode: 'form', serverName: 'computer-use', message: 'Allow ChatGPT to use Safari?', _meta: { persist: ['session', 'always'] }, requestedSchema };
  if (mode === 'mcp-url') params.mode = 'url';
  send({ id: 911, method: 'mcpServer/elicitation/request', params: { ...params, ...parent } });
  send({ id: 'child-mcp', method: 'mcpServer/elicitation/request', params: { ...params, ...child } });
}

function sendChildEvents() {
  const child = { threadId: 'child-thread-1', turnId: 'child-turn-1' };
  const command = { id: 'child-command-1', type: 'commandExecution', command: 'rg absent missing', status: 'inProgress' };
  send({ method: 'item/started', params: { ...child, item: command } });
  send({ method: 'thread/status/changed', params: { ...child, status: { type: 'active', activeFlags: ['waitingOnApproval'] } } });
  send({ method: 'item/started', params: { threadId: 'provider-thread-1', turnId: fakeTurn().id, item: { id: 'spawn-1', type: 'subAgentActivity', agentThreadId: 'child-thread-1', agentPath: '/root/review', kind: 'started' } } });
  send({ method: 'thread/started', params: { thread: { ...fakeSession(), id: child.threadId, source: { subAgent: { thread_spawn: { parent_thread_id: 'provider-thread-1', agent_nickname: 'Reviewer', agent_role: 'explorer' } } } } } });
  send({ method: 'item/completed', params: { ...child, item: { ...command, status: 'failed', exitCode: 2, aggregatedOutput: 'rg: missing: No such file or directory' } } });
  send({ method: 'thread/tokenUsage/updated', params: { ...child, tokenUsage: { total: { totalTokens: 123, inputTokens: 100, outputTokens: 23 } } } });
  send({ method: 'thread/settings/updated', params: { ...child, threadSettings: { model: 'gpt-5.5', effort: 'high' } } });
  send({ method: 'thread/compacted', params: child });
  send({ method: 'item/agentMessage/delta', params: { ...child, itemId: 'child-message-1', delta: 'CHILD PRIVATE DELTA' } });
  send({ method: 'item/reasoning/summaryTextDelta', params: { ...child, itemId: 'child-reasoning-1', delta: 'Child thinking', summaryIndex: 0 } });
  send({ method: 'warning', params: { ...child, message: 'Child diagnostic remains observable' } });
  send({ id: 801, method: 'item/commandExecution/requestApproval', params: { ...child, itemId: command.id, command: command.command } });
  if (process.env.PLATFORM_FAKE_CODEX_MODE !== 'child-input-response') send({ method: 'serverRequest/resolved', params: { ...child, requestId: 801, decision: 'accept' } });
  send({ id: 802, method: 'item/tool/requestUserInput', params: { ...child, itemId: 'question-1', questions: [{ id: 'choice', header: 'Choice', question: 'Pick one', options: [{ label: 'One', description: 'First' }] }] } });
  if (process.env.PLATFORM_FAKE_CODEX_MODE !== 'child-input-response') send({ method: 'serverRequest/resolved', params: { ...child, requestId: 802 } });
  send({ method: 'error', params: { ...child, willRetry: true, error: { message: 'Retrying child' } } });
  send({ method: 'turn/completed', params: { threadId: child.threadId, turn: { id: child.turnId, status: 'completed', items: [] } } });
  send({ method: 'item/completed', params: { ...child, item: { id: 'late-child-command', type: 'commandExecution', command: 'pwd', status: 'completed', exitCode: 0 } } });
  send({ method: 'item/completed', params: { threadId: 'provider-thread-1', turnId: fakeTurn().id, item: { id: 'self-activity', type: 'subAgentActivity', agentThreadId: 'provider-thread-1', agentPath: '/root', kind: 'interacted' } } });
}

function sendOldTurnCompletion() {
  send({ method: 'turn/completed', params: { threadId: 'provider-thread-1', turn: { ...fakeTurn('completed'), id: 'provider-turn-1' } } });
}

function handleSteerStopSequence(message) {
  if (message.method === 'turn/start') {
    record({ event: 'turn/start', params: message.params });
    turnStartCount += 1;
    const turn = fakeTurn('inProgress');
    if (turnStartCount === 1) {
      send({ method: 'turn/started', params: { threadId: 'child-thread-1', turn: { id: 'child-turn-1', status: 'inProgress', items: [] } } });
    }
    if (turnStartCount > 1) sendOldTurnCompletion();
    send({ method: 'turn/started', params: { threadId: 'provider-thread-1', turn } });
    if (turnStartCount > 1) sendOldTurnCompletion();
    send({ id: message.id, result: { turn } });
    return true;
  }
  if (message.method === 'turn/steer') {
    record({ event: 'turn/steer', params: message.params });
    send({ id: message.id, result: { turnId: fakeTurn().id } });
    return true;
  }
  if (message.method === 'turn/interrupt') {
    record({ event: 'turn/interrupt', params: message.params });
    send({ id: message.id, result: {} });
    send({ method: 'turn/completed', params: {
      threadId: message.params.threadId,
      turn: { id: message.params.turnId, status: 'interrupted', items: [] },
    } });
    return true;
  }
  return false;
}

function handle(message) {
  const mode = process.env.PLATFORM_FAKE_CODEX_MODE;
  const nativeProjection = mode === 'native-projection' || mode === 'native-projection-final-only';
  if (mode === 'steer-stop-late-completion' && handleSteerStopSequence(message)) return;
  if (!message.method && message.id !== undefined) {
    record({ event: 'server-response', ...message });
    return;
  }
  if (message.method === 'initialize') {
    if (mode === 'startup-exit') process.exit(23);
    send({
      id: message.id,
      result: {
        codexHome: '/Users/shaul/.codex',
        platformFamily: 'unix',
        platformOs: 'macos',
        userAgent: 'Codex Desktop/9.9.9 fake-test',
      },
    });
    return;
  }
  if (message.method === 'thread/backgroundTerminals/list') {
    record({ event: 'thread/backgroundTerminals/list', params: message.params });
    if (mode === 'background-unsupported') { fail(message.id, 'unknown method'); return; }
    if (mode === 'background-malformed') { send({ id: message.id, result: { data: [{}] } }); return; }
    const cursor = message.params.cursor;
    const live = mode === 'background-live' || (mode === 'background-paged' && cursor === 'next') || (mode === 'background-lifecycle' && require('node:fs').existsSync(require('node:path').join(process.env.PLATFORM_FAKE_CODEX_PROJECT, 'background-live')));
    send({ id: message.id, result: {
      data: live ? [{ itemId: 'shell-item', processId: '42', command: 'sleep 60', cwd: process.cwd(), osPid: null, cpuPercent: null, rssKb: null }] : [],
      nextCursor: mode === 'background-paged' && !cursor ? 'next' : null,
    } });
    return;
  }
  if (message.method === 'initialized') {
    return;
  }
  if (message.method === 'account/read') {
    const account = mode?.startsWith('reset-credit') ? { type: 'chatgpt', email: 'fixture@example.test', planType: 'pro' } : { type: 'apiKey' };
    send({ id: message.id, result: { account, requiresOpenaiAuth: false } });
    return;
  }
  if (message.method === 'account/rateLimits/read') {
    send({ id: message.id, result: {
      accountId: mode === 'reset-credit-other-account' ? 'fixture-account-b' : 'fixture-account-a',
      rateLimits: { planType: 'pro' },
      rateLimitResetCredits: { availableCount: 1, credits: [{ id: 'fixture-credit', resetType: 'codexRateLimits', status: 'available', grantedAt: 0 }] },
    } });
    return;
  }
  if (message.method === 'account/rateLimitResetCredit/consume') {
    record({ event: message.method, params: message.params });
    send({ id: message.id, result: { outcome: 'alreadyRedeemed' } });
    return;
  }
  if (message.method === 'model/list') {
    const model = mode === 'no-reasoning-efforts' ? fakeModelWithoutReasoningEfforts() : fakeModel();
    send({
      id: message.id,
      result: { data: [model], nextCursor: null },
    });
    return;
  }
  if (message.method === 'mcpServerStatus/list') {
    record({ event: message.method, params: message.params });
    const base = { resourceTemplates: [], resources: [], tools: {} };
    send({ id: message.id, result: { data: [
      { ...base, name: 'linear', authStatus: 'oAuth', runtimeStatus: 'connected', httpOrigin: 'https://mcp.linear.app', tools: { list_issues: { name: 'list_issues', inputSchema: {} } } },
      { ...base, name: 'github', authStatus: 'notLoggedIn', runtimeStatus: 'authenticationRequired' },
      { ...base, name: 'broken', authStatus: 'unsupported', runtimeStatus: 'failed', toolsError: 'spawn ENOENT' },
    ], nextCursor: null } });
    return;
  }
  if (message.method === 'config/read') {
    record({ event: message.method, params: message.params });
    const user = { name: { type: 'user', file: '/home/dev/.codex/config.toml', profile: null }, version: 'v1' };
    const project = { name: { type: 'project', dotCodexFolder: '/repo/.codex' }, version: 'v2' };
    send({ id: message.id, result: {
      config: { mcp_servers: {
        linear: { url: 'https://mcp.linear.app/mcp' },
        github: { url: 'https://api.github.test/mcp' },
        broken: { command: 'broken-server', env: { TOKEN: 'secret' } },
      } },
      origins: { 'mcp_servers.linear.url': user, 'mcp_servers.github.url': user, 'mcp_servers.broken.command': project, ...(process.env.PLATFORM_FAKE_CODEX_MODE === 'platform-mcp-configured' ? { 'mcp_servers.platform.url': user } : {}) },
      layers: message.params.includeLayers ? [
        { ...user, disabledReason: null, config: { mcp_servers: {
          linear: { url: 'https://mcp.linear.app/mcp', http_headers: { Authorization: 'Bearer lin' } },
          github: { url: 'https://api.github.test/mcp' },
        } } },
        { ...project, disabledReason: null, config: { mcp_servers: { broken: { command: 'broken-server' } } } },
      ] : null,
    } });
    return;
  }
  if (message.method === 'config/batchWrite') {
    record({ event: message.method, params: message.params });
    if (message.params.expectedVersion !== 'v1') {
      send({ id: message.id, error: { code: -32600, message: 'Configuration was modified since last read. Fetch latest version and retry.' } });
      return;
    }
    send({ id: message.id, result: { status: 'ok', version: 'v2', filePath: '/home/dev/.codex/config.toml', overriddenMetadata: null } });
    return;
  }
  if (message.method === 'config/mcpServer/reload') {
    record({ event: message.method, params: message.params });
    send({ id: message.id, result: {} });
    return;
  }
  if (message.method === 'mcpServer/oauth/login') {
    record({ event: message.method, params: message.params });
    if (message.params.threadId) {
      send({ id: message.id, result: { authorizationUrl: 'https://auth.example.test/login' } });
      return;
    }
    // Outside a session: listen on loopback the way Codex does, and report the callback.
    const listener = require('node:http').createServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      const success = url.searchParams.get('state') === 'fake-state' && url.searchParams.has('code');
      send({ method: 'mcpServer/oauthLogin/completed', params: { name: message.params.name, success } });
      response.end('done', () => setTimeout(() => listener.close(), 50));
    });
    listener.listen(0, '127.0.0.1', () => {
      const redirect = encodeURIComponent('http://127.0.0.1:' + listener.address().port + '/callback');
      send({ id: message.id, result: { authorizationUrl: 'https://auth.example.test/login?redirect_uri=' + redirect + '&state=fake-state' } });
    });
    return;
  }
  if (message.method === 'hooks/list') {
    record({ event: message.method, params: message.params });
    const hook = { currentHash: 'h', displayOrder: 0, enabled: true, eventName: 'preToolUse', isManaged: false, key: 'k', source: 'project', sourcePath: '/repo/.codex/hooks.toml', timeoutSec: 30, trustStatus: 'trusted' };
    send({ id: message.id, result: { data: [{ cwd: message.params.cwds[0], errors: [], warnings: ['one hook skipped'], hooks: [
      { ...hook, handlerType: 'command', command: 'guard.sh', matcher: 'shell' },
      { ...hook, key: 'k2', handlerType: 'mcpTool', server: 'linear', tool: 'check' },
    ] }] } });
    return;
  }
  if (message.method === 'thread/goal/set') {
    record({ event: message.method, params: message.params });
    const goal = { threadId: message.params.threadId, objective: (globalThis.goalObjective = message.params.objective ?? globalThis.goalObjective ?? 'Ship it'), status: message.params.status ?? 'active', tokenBudget: 1000, tokensUsed: 10, timeUsedSeconds: 3, createdAt: 1, updatedAt: 2 };
    send({ id: message.id, result: { goal } });
    send({ method: 'thread/goal/updated', params: { threadId: message.params.threadId, turnId: null, goal } });
    if (goal.status !== 'active') return;
    const turn = { id: 'goal-turn-1', status: 'inProgress', items: [] };
    send({ method: 'turn/started', params: { threadId: message.params.threadId, turn } });
    send({ method: 'turn/completed', params: { threadId: message.params.threadId, turn: { ...turn, status: 'completed' } } });
    return;
  }
  if (message.method === 'thread/goal/clear') {
    record({ event: message.method, params: message.params });
    send({ id: message.id, result: { cleared: true } });
    send({ method: 'thread/goal/cleared', params: { threadId: message.params.threadId } });
    return;
  }
  if (message.method === 'thread/compact/start') {
    record({ event: message.method, params: message.params });
    send({ id: message.id, result: {} });
    const turn = { id: 'compact-turn-1', status: 'inProgress', items: [] };
    send({ method: 'turn/started', params: { threadId: message.params.threadId, turn } });
    send({ method: 'item/started', params: { threadId: message.params.threadId, turnId: turn.id, item: { id: 'compaction-1', type: 'contextCompaction' } } });
    send({ method: 'item/completed', params: { threadId: message.params.threadId, turnId: turn.id, item: { id: 'compaction-1', type: 'contextCompaction' } } });
    send({ method: 'turn/completed', params: { threadId: message.params.threadId, turn: { ...turn, status: 'completed' } } });
    return;
  }
  if ((mode === 'fork' || mode === 'fork-advanced') && message.method === 'thread/turns/list') {
    record({ event: 'thread/turns/list', params: message.params });
    const turns = ['source-turn-3', 'source-turn-2', 'source-turn-1'].map((id) => ({ id }));
    if (mode === 'fork-advanced') turns.unshift({ id: 'source-turn-4' });
    if (message.params.sortDirection === 'asc') turns.reverse();
    send({ id: message.id, result: { data: turns.slice(0, message.params.limit), nextCursor: null } });
    return;
  }
  if (message.method === 'thread/fork') {
    record({ event: 'thread/fork', params: message.params });
    send({ id: message.id, result: {
      cwd: '/Users/shaul/Desktop/platform', model: 'gpt-5.5',
      approvalPolicy: 'never', approvalsReviewer: 'user',
      modelProvider: 'openai', sandbox: { type: 'dangerFullAccess' },
      thread: { ...fakeSession(), id: 'forked-thread' },
    } });
    return;
  }
  if (message.method === 'thread/resume') {
    record({ event: 'thread/resume', params: message.params });
    send({ id: message.id, result: {
      cwd: '/Users/shaul/Desktop/platform', model: 'gpt-5.5',
      approvalPolicy: 'never', approvalsReviewer: 'user',
      modelProvider: 'openai', sandbox: { type: 'dangerFullAccess' },
      thread: mode === 'malformed-thread-resume' ? {} : fakeSession([
        fakeTurn('completed', [{ id: 'historical-item', type: 'unfamiliarHistoricalItem' }]),
      ]),
    } });
    return;
  }
  if (message.method === 'thread/start') {
    record({ event: message.method, params: message.params });
    threadStartCount += 1;
    lastSessionStartParams = message.params;
    if (mode !== 'echo-mode-params' && !assertStartParams(message)) return;
    if (mode === 'stderr-diagnostics') {
      process.stderr.write('2026-09-07T05:01:30.819533Z ERROR codex_models_manager::manager: failed to refresh available models: timeout waiting for child process to exit\\n');
    }
    if (mode === 'malformed-thread-start') {
      send({ id: message.id, result: { thread: {} } });
      return;
    }
    send({
      method: 'thread/started',
      params: { thread: fakeSession() },
    });
    send({
      id: message.id,
      result: {
        approvalPolicy: 'never',
        approvalsReviewer: 'user',
        cwd: '/Users/shaul/Desktop/platform',
        model: 'gpt-5.5',
        modelProvider: 'openai',
        sandbox: { type: 'dangerFullAccess' },
        thread: fakeSession(),
      },
    });
    return;
  }
  if (message.method === 'turn/start') {
    turnStartCount += 1;
    record({ event: 'turn/start', params: message.params });
    if (mode !== 'echo-mode-params' && !assertTurnParams(message)) return;
    if (mode === 'hold-turn-start') return;
    if (mode === 'historical-usage-before-start') {
      const usage = { totalTokens: 123, inputTokens: 100, outputTokens: 23, cachedInputTokens: 0, reasoningOutputTokens: 0 };
      send({ method: 'thread/tokenUsage/updated', params: {
        threadId: 'provider-thread-1', turnId: 'historical-turn',
        tokenUsage: { last: usage, total: usage },
      } });
    }
    process.stderr.write('2026-05-28T00:00:00Z INFO codex: harmless diagnostic\\n');
    if (mode === 'hook-blocked') {
      const run = { id: 'hook-run-1', displayOrder: 0, entries: [], eventName: 'preToolUse', executionMode: 'sync', handlerType: 'command', scope: 'turn', sourcePath: '/repo/.codex/hooks/guard.sh', startedAt: 1, status: 'running' };
      send({ method: 'hook/started', params: { threadId: 'provider-thread-1', turnId: fakeTurn().id, run } });
      send({ method: 'hook/completed', params: { threadId: 'provider-thread-1', turnId: fakeTurn().id, run: { ...run, status: 'blocked', entries: [{ kind: 'feedback', text: 'rm is not allowed here' }] } } });
    }
    if (mode === 'stderr-diagnostics') {
      process.stderr.write('2026-09-07T05:01:31Z ERROR codex_api::transport: failed to connect to websocket\\n');
      process.stderr.write('Authentication required: sign in again\\n');
    }
    if (mode === 'child-agents' || nativeProjection || mode === 'hold-native-turn') {
      send({ method: 'turn/started', params: { threadId: 'child-thread-1', turn: { id: 'child-turn-1', status: 'inProgress', items: [] } } });
    }
    send({
      method: 'turn/started',
      params: { threadId: 'provider-thread-1', turn: fakeTurn('inProgress') },
    });
    if (mode === 'historical-usage-before-start') {
      send({ id: message.id, result: { turn: fakeTurn('inProgress') } });
    }
    if (mode === 'child-agents' || mode === 'child-input-response' || nativeProjection) sendChildEvents();
    if (mode === 'permission-invalid') {
      send({ id: 901, method: 'item/permissions/requestApproval', params: { threadId: 'provider-thread-1', turnId: fakeTurn().id, itemId: 'permission-invalid', permissions: null } });
    }
    if (mode?.startsWith('mcp-')) sendMcpRequests(mode);
    if (mode === 'command-amendment') {
      const owner = { threadId: 'provider-thread-1', turnId: fakeTurn().id };
      send({ id: 951, method: 'item/commandExecution/requestApproval', params: { ...owner, itemId: 'amended', command: 'bun test apps', proposedExecpolicyAmendment: ['bun', 'test'] } });
      send({ id: 952, method: 'item/commandExecution/requestApproval', params: { ...owner, itemId: 'plain', command: 'rm -rf build' } });
      const network = { applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.com', action: 'allow' } } };
      send({ id: 953, method: 'item/commandExecution/requestApproval', params: { ...owner, itemId: 'network', command: 'curl example.com', availableDecisions: ['accept', 'acceptForSession', network, 'cancel'] } });
    }
    if (mode === 'async-questions') {
      const parent = { threadId: 'provider-thread-1', turnId: fakeTurn().id };
      const child = { threadId: 'async-child', turnId: 'async-child-turn' };
      send({ method: 'item/started', params: { ...parent, item: { id: 'async-spawn', type: 'subAgentActivity', agentThreadId: child.threadId, agentPath: '/root/async', kind: 'started' } } });
      send({ method: 'thread/started', params: { thread: { ...fakeSession(), id: child.threadId, source: { subAgent: { thread_spawn: { parent_thread_id: parent.threadId } } } } } });
      send({ method: 'turn/started', params: { threadId: child.threadId, turn: { id: child.turnId, status: 'inProgress', items: [] } } });
      for (const owner of [parent, child]) {
        const notification = { method: 'item/completed', params: { ...owner, item: { id: 'question-' + owner.threadId, type: 'agentMessage', delivery: 'async', text: '', questions: [{ title: 'Pick a language', options: ['Rust', 'Go'] }] } } };
        send(notification);
        send(notification);
      }
    }
    if (mode === 'permission-response') {
      send({ method: 'item/started', params: { threadId: 'provider-thread-1', turnId: fakeTurn().id, item: { id: 'permission-spawn', type: 'subAgentActivity', agentThreadId: 'permission-child', agentPath: '/root/permissions', kind: 'started' } } });
      send({ method: 'thread/started', params: { thread: { ...fakeSession(), id: 'permission-child', source: { subAgent: { thread_spawn: { parent_thread_id: 'provider-thread-1', agent_nickname: 'Permissions', agent_role: 'explorer' } } } } } });
      send({ method: 'turn/started', params: { threadId: 'permission-child', turn: { id: 'permission-child-turn', status: 'inProgress', items: [] } } });
      send({ id: 901, method: 'item/permissions/requestApproval', params: { threadId: 'provider-thread-1', turnId: fakeTurn().id, itemId: 'permission-parent', permissions: { network: { enabled: true } } } });
      send({ id: 'child-permission', method: 'item/permissions/requestApproval', params: { threadId: 'permission-child', turnId: 'permission-child-turn', itemId: 'permission-child-item', permissions: { fileSystem: { read: ['/work/example'], write: [] } } } });
    }

    if (nativeProjection) {
      send({ method: 'turn/completed', params: { threadId: 'child-thread-1', turn: { id: 'child-turn-1', status: 'completed', items: [] } } });
    }
    if (mode === 'hold-native-turn') {
      send({ id: message.id, result: { turn: fakeTurn('inProgress') } });
      return;
    }
    if (mode === 'usage-limit') {
      send({ id: message.id, result: { turn: fakeTurn('inProgress') } });
      const resetsAt = Math.floor(Date.now() / 1000) + 2 * 3600;
      send({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt } } } });
      send({ method: 'turn/completed', params: { threadId: 'provider-thread-1', turn: { ...fakeTurn('failed'), error: { message: "You've hit your usage limit. Buy more credits.", codexErrorInfo: 'usageLimitExceeded' } } } });
      return;
    }
    if (mode === 'echo-mode-params') {
      const collaborationMode = message.params.collaborationMode ?? null;
      sendAgentMessageItemCompleted(
        'item-1',
        JSON.stringify({
          approvalsReviewer: message.params.approvalsReviewer ?? null,
          developerInstructions: collaborationMode?.settings?.developer_instructions ?? null,
          mode: collaborationMode?.mode ?? null,
          reasoningEffort: collaborationMode?.settings?.reasoning_effort ?? null,
          settingsModel: collaborationMode?.settings?.model ?? null,
          threadApprovalsReviewer: lastSessionStartParams?.approvalsReviewer ?? null,
          threadEphemeral: lastSessionStartParams?.ephemeral ?? null,
          threadPersistsExtendedHistory:
            lastSessionStartParams?.persistExtendedHistory ?? null,
          threadStarts: threadStartCount,
          turnDeveloperInstructions: message.params.developerInstructions ?? null,
        })
      );
      send({
        method: 'turn/completed',
        params: { threadId: 'provider-thread-1', turn: fakeTurn('completed') },
      });
      send({ id: message.id, result: { turn: fakeTurn('completed') } });
      return;
    }
    if (mode === 'goal-continuation') {
      sendAgentMessageItemCompleted('item-1', 'Goal set.');
      send({ method: 'turn/completed', params: { threadId: 'provider-thread-1', turn: fakeTurn('completed') } });
      send({ id: message.id, result: { turn: fakeTurn('completed') } });
      const goalTurn = { id: 'goal-turn-1', status: 'inProgress', items: [] };
      send({ method: 'turn/started', params: { threadId: 'provider-thread-1', turn: goalTurn } });
      send({ method: 'item/completed', params: { threadId: 'provider-thread-1', turnId: goalTurn.id, completedAtMs: 1770000003000, item: { id: 'goal-item', type: 'agentMessage', text: 'Goal met.' } } });
      send({ method: 'turn/completed', params: { threadId: 'provider-thread-1', turn: { ...goalTurn, status: 'completed' } } });
      return;
    }
    if (mode === 'echo-turn-params') {
      sendAgentMessageItemCompleted(
        'item-1',
        JSON.stringify({
          effort: message.params.effort ?? null,
          serviceTier: message.params.serviceTier ?? null,
        })
      );
      send({
        method: 'turn/completed',
        params: { threadId: 'provider-thread-1', turn: fakeTurn('completed') },
      });
      send({ id: message.id, result: { turn: fakeTurn('completed') } });
      return;
    }
    if (mode === 'root-status-and-failure') {
      send({ method: 'thread/status/changed', params: { threadId: 'provider-thread-1', status: { type: 'idle' } } });
      send({ method: 'item/completed', params: { threadId: 'provider-thread-1', turnId: fakeTurn().id, item: { id: 'root-failed-command', type: 'commandExecution', command: 'rg missing', status: 'failed', exitCode: 2 } } });
    }
    if (mode === 'reasoning-events' || mode?.startsWith('reasoning-long')) {
      sendReasoningEvents();
    }
    if (mode === 'retryable-error') {
      send({
        method: 'error',
        params: {
          threadId: 'provider-thread-1',
          turnId: fakeTurn().id,
          willRetry: true,
          error: { message: 'Connection interrupted. Retrying the request.' },
        },
      });
    }
    if (mode === 'token-usage' || mode === 'resumed-token-usage') {
      send({
        method: 'thread/tokenUsage/updated',
        params: {
          threadId: 'provider-thread-1',
          turnId: fakeTurn().id,
          tokenUsage: {
            last: {
              cachedInputTokens: 400,
              inputTokens: 1200,
              outputTokens: 300,
              reasoningOutputTokens: 100,
              totalTokens: 1600,
            },
            modelContextWindow: 272000,
            total: {
              cachedInputTokens: 800,
              inputTokens: 2400,
              outputTokens: 600,
              reasoningOutputTokens: 200,
              totalTokens: 3200,
            },
          },
        },
      });
    }
    if (mode === 'unknown-raw-item') {
      send({
        method: 'rawResponseItem/completed',
        params: {
          threadId: 'provider-thread-1',
          turnId: fakeTurn().id,
          item: { type: 'future_tool_call', id: 'raw-item-1' },
        },
      });
    }
    if (mode === 'malformed-delta') {
      send({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'provider-thread-1',
          turnId: fakeTurn().id,
          itemId: 'item-1',
          delta: 123,
        },
      });
      send({ id: message.id, result: { turn: fakeTurn('inProgress') } });
      return;
    }
    if (mode === 'multi-agent-items') {
      send({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'provider-thread-1',
          turnId: fakeTurn().id,
          itemId: 'item-1',
          delta: 'First item',
        },
      });
      sendAgentMessageItemCompleted('item-1', 'First item');
      send({
        method: 'item/agentMessage/delta',
        params: {
          threadId: 'provider-thread-1',
          turnId: fakeTurn().id,
          itemId: 'item-2',
          delta: 'Second item',
        },
      });
      sendAgentMessageItemCompleted('item-2', 'Second item');
      send({
        method: 'turn/completed',
        params: { threadId: 'provider-thread-1', turn: fakeTurn('completed') },
      });
      send({ id: message.id, result: { turn: fakeTurn('completed') } });
      return;
    }
    if (mode !== 'native-projection-final-only') {
    send({
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'provider-thread-1',
        turnId: fakeTurn().id,
        itemId: 'item-1',
        delta: 'Hello from app-server',
      },
    });
    }
    sendAgentMessageItemCompleted('item-1', 'Hello from app-server');
    send({
      method: 'turn/completed',
      params: { threadId: 'provider-thread-1', turn: fakeTurn('completed') },
    });
    if (mode !== 'historical-usage-before-start') send({ id: message.id, result: { turn: fakeTurn('completed') } });
    return;
  }
  if (message.method === 'turn/steer') {
    record({ event: 'turn/steer', params: message.params });
    send({ id: message.id, result: { turnId: fakeTurn().id } });
    sendAgentMessageItemCompleted('steered-message', 'Corrected reply');
    send({ method: 'turn/completed', params: { threadId: 'provider-thread-1', turn: fakeTurn('completed') } });
    return;
  }
  if (message.method === 'turn/interrupt') {
    record({ event: 'turn/interrupt', params: message.params });
    if (mode === 'hold-native-turn' && message.params.threadId === 'child-thread-1') {
      fail(message.id, 'Child already ended');
      return;
    }
    send({ id: message.id, result: {} });
    if (mode === 'hold-native-turn') {
      send({ method: 'turn/completed', params: { threadId: 'provider-thread-1', turn: fakeTurn('interrupted') } });
    }
    return;
  }
  if (message.method === 'skills/list') {
    record({ cwds: message.params && message.params.cwds, event: 'skills/list' });
    if (mode === 'skills-unavailable') {
      fail(message.id, 'unsupported method: skills/list');
      return;
    }
    // Real Codex answers one entry per requested cwd and falls back to its own
    // process directory when the list is empty.
    const listed = (message.params && message.params.cwds) || [process.cwd()];
    const parseFailure = {
      message: 'invalid YAML: name: invalid type: sequence, expected a string',
      path: listed[0] + '/.codex/skills/broken/SKILL.md',
    };
    if (mode === 'skills-all-broken') {
      send({
        id: message.id,
        result: { data: [{ cwd: listed[0], errors: [parseFailure], skills: [] }] },
      });
      return;
    }
    send({
      id: message.id,
      result: {
        data: [
          {
            cwd: listed[0],
            errors: mode === 'skills-partly-broken' ? [parseFailure] : [],
            skills: [
              {
                description: 'Project scoped skill',
                enabled: true,
                name: 'proj-skill',
                path: listed[0] + '/.codex/skills/proj-skill/SKILL.md',
                scope: 'repo',
              },
              {
                description: 'Turned off in the skills config',
                enabled: false,
                name: 'retired',
                path: '/home/skills/retired/SKILL.md',
                scope: 'user',
              },
              {
                description: 'No usable name',
                enabled: true,
                name: '   ',
                path: listed[0] + '/.codex/skills/nameless/SKILL.md',
                scope: 'repo',
              },
            ],
          },
          {
            cwd: '/another/project',
            errors: [],
            skills: [
              {
                description: 'Same skill, second directory',
                enabled: true,
                name: 'proj-skill',
                path: '/another/project/.codex/skills/proj-skill/SKILL.md',
                scope: 'repo',
              },
            ],
          },
        ],
      },
    });
    return;
  }
  if (message.method === 'thread/read') {
    if (process.env.PLATFORM_FAKE_CODEX_MODE === 'history') {
      record({ event: 'thread/read', ...message.params });
      send({ id: message.id, result: { thread: {
        ...fakeSession(),
        id: message.params.threadId,
        cwd: process.env.PLATFORM_FAKE_CODEX_PROJECT,
        turns: [{ ...fakeTurn('completed', [
          { id: 'user-1', type: 'userMessage', content: [{ type: 'text', text: 'First paragraph' }, { type: 'text', text: 'Second paragraph' }, { type: 'image', url: 'image-url' }] },
          { id: 'reasoning-1', type: 'reasoning', summary: ['private reasoning'], content: [] },
          { id: 'new-tool-1', type: 'futureTool', unknownPayload: {} },
          { id: 'answer-1', type: 'agentMessage', text: 'The answer' },
        ]), startedAt: 1770000000, completedAt: 1770000001 }],
      } } });
      return;
    }
    send({
      id: message.id,
      result: {
        thread: fakeSession([
          fakeTurn('completed', [{ id: 'item-1', type: 'agentMessage', text: 'hello' }]),
        ]),
      },
    });
    return;
  }
  if (message.method === 'thread/list') {
    record({ event: 'thread/list', ...message.params });
    const offset = Number(message.params.cursor ?? 0);
    const all = [0, 1, 2].map((index) => ({
      ...fakeSession(),
      id: 'a6035591-a607-4a70-bc57-9b59f595b66' + index,
      cwd: message.params.cwd,
      name: 'Imported ' + index,
      updatedAt: 1770000000 - index,
    }));
    const data = all.slice(offset, offset + message.params.limit);
    const next = offset + data.length;
    send({ id: message.id, result: { data, nextCursor: next < all.length ? String(next) : null } });
    return;
  }
  if (message.method === 'thread/turns/list') {
    record({ event: 'thread/turns/list', params: message.params });
    const older = message.params.cursor === 'older';
    const ids = older ? ['rollback-turn-2', 'rollback-turn-1'] : ['rollback-turn-3'];
    send({ id: message.id, result: { data: ids.map((id) => ({ ...fakeTurn('completed'), id })), nextCursor: older ? null : 'older' } });
    return;
  }
  if (message.method === 'thread/revert') {
    record({ event: 'thread/revert', params: message.params });
    send({ id: message.id, result: { thread: fakeSession() } });
    return;
  }
  fail(message.id, 'unsupported method: ' + message.method);
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  handle(JSON.parse(line));
});

setInterval(() => {}, 1000);
`

let fakeCodexLock: Promise<void> = Promise.resolve()

const RUNTIME_MODES = ['approval-required', 'auto-accept-edits', 'full-access'] as const

type FakeCodexContext = { readonly projectPath: string; readonly spawnLogPath: string }

type FakeCodexLogEntry = {
  readonly pid?: number
  readonly cwd?: string
  readonly params?: Record<string, unknown>
  readonly cwds?: readonly string[] | null
  readonly event:
    | 'account/rateLimitResetCredit/consume'
    | 'skills/list'
    | 'spawn'
    | 'turn/start'
    | 'turn/steer'
    | 'turn/interrupt'
    | 'server-response'
    | 'thread/backgroundTerminals/list'
    | 'thread/list'
    | 'thread/read'
    | 'thread/resume'
    | 'thread/start'
    | 'thread/turns/list'
    | 'thread/revert'
    | 'thread/goal/set'
    | 'thread/goal/clear'
    | 'config/batchWrite'
}

type EchoedModeParams = {
  approvalsReviewer: string | null
  developerInstructions: string | null
  mode: string | null
  reasoningEffort: string | null
  settingsModel: string | null
  threadApprovalsReviewer: string | null
  threadEphemeral: boolean | null
  threadPersistsExtendedHistory: boolean | null
  threadStarts: number
  turnDeveloperInstructions: string | null
}

describe('CodexProviderAdapter', () => {
  it('keeps a historical usage update from claiming a new prompt and blocking restart', async ({
    onTestFinished,
  }) => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const input = { ...providerTurnInput(), sessionId: v.parse(sessionIdSchema, SESSION_ID) }
        const projection = createNativeSessionProjection(input, 'token')
        onTestFinished(projection.close)
        onTestFinished(() => adapter.stopAll())
        const events: ProviderRuntimeEvent[] = []
        const failures: unknown[] = []
        adapter.subscribeEvents((event) => {
          events.push(event)
          void projection.ingestion.ingest(event).catch((error) => failures.push(error))
        })
        const running = adapter.sendTurn(input)
        void running.catch(() => {})
        await expect
          .poll(() => events.filter((event) => event.type === 'turn.completed'))
          .toMatchObject([{ turnId: input.turnId, payload: { state: 'completed' } }])
        await running
        await projection.ingestion.drain()
        expect(failures).toEqual([])
        const session = projection.snapshot().session
        expect(session.latestTurn).toMatchObject({ turnId: input.turnId, state: 'completed' })
        expect(session.runtime?.status).toBe('ready')
        expect(runtimeInterruptedByRestart(session)).toBeNull()
        expect(
          events.filter((event) => event.type === 'conversation.token-usage.updated'),
        ).toHaveLength(1)
      },
      { mode: 'historical-usage-before-start' },
    )
  })

  it('passes the stable reset-credit key through the native boundary fixture', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const usage = await adapter.readUsage()
        assert(usage.kind === 'reading' && usage.resetCredits)
        expect(usage.update).toMatchObject({ label: 'fixture', planType: 'pro' })
        expect(
          await adapter.consumeResetCredit({
            idempotencyKey: 'fixture-reset-key',
            accountKey: usage.resetCredits.accountKey,
            creditId: 'fixture-credit',
          }),
        ).toBe('alreadyRedeemed')
        expect(
          (await readFakeCodexLog(spawnLogPath)).filter(
            (entry) => entry.event === 'account/rateLimitResetCredit/consume',
          ),
        ).toEqual([
          {
            event: 'account/rateLimitResetCredit/consume',
            params: { idempotencyKey: 'fixture-reset-key', creditId: 'fixture-credit' },
          },
        ])
      },
      { mode: 'reset-credit' },
    )
  })

  it('refuses a native account switch before reset credit consumption', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const before = await adapter.readUsage()
        assert(before.kind === 'reading' && before.resetCredits)
        process.env.PLATFORM_FAKE_CODEX_MODE = 'reset-credit-other-account'
        await expect(
          adapter.consumeResetCredit({
            idempotencyKey: 'fixture-reset-key',
            accountKey: before.resetCredits.accountKey,
            creditId: 'fixture-credit',
          }),
        ).rejects.toThrow('account changed')
        expect(
          (await readFakeCodexLog(spawnLogPath)).filter(
            (entry) => entry.event === 'account/rateLimitResetCredit/consume',
          ),
        ).toEqual([])
      },
      { mode: 'reset-credit' },
    )
  })

  it('does not consume reset credits for an API-key account', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      await expect(
        adapter.consumeResetCredit({
          idempotencyKey: 'fixture-reset-key',
          accountKey: 'unavailable',
          creditId: 'fixture-credit',
        }),
      ).rejects.toThrow('signed-in Codex account')
      expect(
        (await readFakeCodexLog(spawnLogPath)).filter(
          (entry) => entry.event === 'account/rateLimitResetCredit/consume',
        ),
      ).toEqual([])
    })
  })

  it('rejects malformed imported conversation text', () => {
    expect(
      v.safeParse(codexHistoryResponseSchema, {
        thread: {
          id: 'a6035591-a607-4a70-bc57-9b59f595b661',
          cwd: '/workspace',
          turns: [{ id: 'turn-1', items: [{ id: 'message-1', type: 'agentMessage', text: 42 }] }],
        },
      }).success,
    ).toBe(false)
  })

  it('imports conversation metadata for every root through cursor pages and reads text without resuming', async () => {
    await withFakeCodex(
      async ({ projectPath, spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const otherPath = `${projectPath}-other`
        const sessions = await adapter.discoverSessions({ cwds: [projectPath, otherPath] })
        expect(sessions.map((session) => [session.title, session.cwd])).toEqual([
          ['Imported 0', projectPath],
          ['Imported 1', projectPath],
          ['Imported 2', projectPath],
          ['Imported 0', otherPath],
          ['Imported 1', otherPath],
          ['Imported 2', otherPath],
        ])
        expect(sessions[1]).toEqual({
          sessionId: 'a6035591-a607-4a70-bc57-9b59f595b661',
          cwd: projectPath,
          title: 'Imported 1',
          sourceUpdatedAt: '2026-02-02T02:39:59.000Z',
          gitBranch: null,
        })
        const sessionId = v.parse(sessionIdSchema, 'a6035591-a607-4a70-bc57-9b59f595b661')
        expect(await adapter.readSessionHistory({ sessionId, cwd: projectPath })).toEqual([
          {
            sourceId: 'provider-turn-1:user-1',
            role: 'user',
            text: 'First paragraph\n\nSecond paragraph',
            createdAt: '2026-02-02T02:40:00.000Z',
          },
          {
            sourceId: 'provider-turn-1:answer-1',
            role: 'assistant',
            text: 'The answer',
            createdAt: '2026-02-02T02:40:01.000Z',
          },
        ])
        const entries = await readFakeCodexLog(spawnLogPath)
        expect(entries.filter((entry) => entry.event === 'thread/list')).toEqual([
          expect.objectContaining({
            cwd: projectPath,
            limit: 50,
            sourceKinds: ['cli', 'vscode', 'appServer'],
            archived: false,
          }),
          expect.objectContaining({ cwd: otherPath, limit: 50 }),
        ])
        // One app-server for every root, not one per root.
        expect(entries.filter((entry) => entry.event === 'spawn')).toHaveLength(2)
        expect(entries.filter((entry) => entry.event === 'thread/read')).toEqual([
          expect.objectContaining({ threadId: sessionId, includeTurns: true }),
        ])
        expect(await adapter.listActiveRuntimes()).toEqual([])
      },
      { mode: 'history' },
    )
  })

  it('starts a new process when the caller chooses a new runtime epoch', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      const events: ProviderRuntimeEvent[] = []
      collectAdapterEvents(adapter, events)
      const first = providerTurnInput()
      try {
        await adapter.sendTurn(first)
        await adapter.sendTurn({
          ...first,
          turnId: v.parse(turnIdSchema, 'turn-epoch-2'),
          runtimeEpoch: 'replacement-epoch',
        })
        await settleRuntimeEvents()
        expect(await countFakeCodexSpawns(spawnLogPath)).toBe(2)
        expect(
          events
            .filter((event) => event.type === 'runtime.started')
            .map((event) => event.runtimeEpoch),
        ).toEqual([first.runtimeEpoch, 'replacement-epoch'])
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('keeps runtime ownership until the actual child exit acknowledgement', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const input = providerTurnInput()
        await adapter.startRuntime({ ...input })
        const stopping = adapter.stopRuntime({ sessionId: input.sessionId })
        expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)
        await stopping
        expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(false)
      },
      { mode: 'delayed-exit' },
    )
  })

  it('uses the app-server protocol and keeps early turn notifications', async () => {
    await withFakeCodex(async () => {
      const adapter = new CodexProviderAdapter()
      const events: ProviderRuntimeEvent[] = []
      const input = providerTurnInput()
      collectAdapterEvents(adapter, events)

      const snapshot = await adapter.snapshot()
      await adapter.sendTurn(input)
      await settleRuntimeEvents()
      const sessions = await adapter.listActiveRuntimes()
      const hasRuntime = await adapter.hasRuntime({ sessionId: input.sessionId })
      await adapter.stopRuntime({ sessionId: input.sessionId })
      const hasRuntimeAfterStop = await adapter.hasRuntime({ sessionId: input.sessionId })

      expect(adapter.capabilities).toEqual({
        conversationRollback: true,
        listCommands: true,
        sessionModelSwitch: 'in-session',
      })
      expect(snapshot).toMatchObject({
        installed: true,
        status: 'ready',
        version: '9.9.9',
      })
      expect(snapshot.models[0]).toMatchObject({ slug: 'gpt-5.5' })
      // Efforts newer than the pinned protocol schema (`max`, `ultra`) and one
      // it has never heard of must reach the snapshot instead of emptying it.
      expect(snapshot.models[0]?.capabilities).toEqual({
        optionDescriptors: [
          {
            id: 'reasoningEffort',
            label: 'Reasoning',
            type: 'select',
            currentValue: 'medium',
            options: [
              { description: 'Fastest responses', id: 'low', label: 'Low' },
              { description: 'Balanced', id: 'medium', label: 'Medium', isDefault: true },
              { description: 'Deeper reasoning', id: 'high', label: 'High' },
              { description: 'Even deeper reasoning', id: 'xhigh', label: 'Extra high' },
              { description: 'Maximum reasoning depth', id: 'max', label: 'Max' },
              { description: 'Maximum reasoning with delegation', id: 'ultra', label: 'Ultra' },
              {
                description: 'An effort level this schema predates',
                id: 'hyperdrive',
                label: 'hyperdrive',
              },
            ],
          },
        ],
      })
      expect(hasRuntime).toBe(true)
      expect(hasRuntimeAfterStop).toBe(false)
      expect(sessions).toContainEqual(
        expect.objectContaining({
          model: 'codex',
          providerConversationMarker: 'provider-thread-1',
          status: 'ready',
          sessionId: input.sessionId,
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          itemId: 'item-1',
          payload: expect.objectContaining({
            delta: 'Hello from app-server',
            streamKind: 'assistant_text',
          }),
          sessionId: input.sessionId,
          turnId: input.turnId,
          type: 'content.delta',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          itemId: 'item-1',
          payload: expect.objectContaining({
            detail: 'Hello from app-server',
            itemType: 'assistant_message',
            status: 'completed',
          }),
          sessionId: input.sessionId,
          turnId: input.turnId,
          type: 'item.completed',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          payload: { state: 'completed' },
          sessionId: input.sessionId,
          turnId: input.turnId,
          type: 'turn.completed',
        }),
      )
      expect(events).toContainEqual(
        expect.objectContaining({
          payload: { state: 'ready' },
          sessionId: input.sessionId,
          type: 'runtime.state.changed',
        }),
      )
    })
  })

  it('closing a session rejects a turn before Codex maps its provider turn id', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const input = providerTurnInput()
        const outcome = adapter.sendTurn(input).then(
          () => null,
          (error: unknown) => error,
        )

        await waitForFakeCodexEvent(spawnLogPath, 'turn/start')
        expect(await adapter.hasBackgroundWork({ sessionId: input.sessionId })).toBe(true)
        expect(
          (await readFakeCodexLog(spawnLogPath)).filter(
            (entry) => entry.event === 'thread/backgroundTerminals/list',
          ),
        ).toEqual([])
        expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)
        await adapter.stopRuntime({ sessionId: input.sessionId })

        expect(await outcome).toBeInstanceOf(Error)
        expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(false)
      },
      { mode: 'hold-turn-start' },
    )
  })

  it('passes image data URLs and Codex model options to turn/start', async () => {
    await withFakeCodex(async () => {
      const adapter = new CodexProviderAdapter()
      const input = providerTurnInput()
      input.attachments = [
        {
          dataUrl: 'data:image/png;base64,abc',
          id: 'image-1',
          mimeType: 'image/png',
          name: 'screenshot.png',
          sizeBytes: 3,
          type: 'image',
        } as ProviderTurnInput['attachments'][number],
      ]
      input.modelSelection = {
        model: 'codex',
        options: {
          serviceTier: 'fast',
          reasoningEffort: 'high',
        },
        providerInstanceId: DEFAULT_PROVIDER_INSTANCE_ID as ProviderInstanceId,
      }

      await adapter.sendTurn(input)
      await adapter.stopAll()

      expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(false)
    })
  })

  it('resolves persisted image metadata to a readable native localImage path', async () => {
    await withFakeCodex(
      async ({ projectPath }) => {
        await writeFile(path.join(projectPath, 'stored.png'), 'synthetic-image')
        const adapter = new CodexProviderAdapter({ attachmentsDir: projectPath })
        const input = providerTurnInput()
        input.attachments = [
          { type: 'image', id: 'stored', name: 'stored.png', mimeType: 'image/png', sizeBytes: 15 },
        ]
        try {
          await adapter.sendTurn(input)
        } finally {
          await adapter.stopAll()
        }
      },
      { mode: 'local-image' },
    )
  })

  it('maps a hook run summary to one paired, named hook with its outcome', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        await adapter.sendTurn(providerTurnInput())
        await settleRuntimeEvents()
        await adapter.stopAll()

        expect(events.filter((event) => event.type.startsWith('hook.'))).toMatchObject([
          {
            payload: { hookEvent: 'preToolUse', hookId: 'hook-run-1', hookName: 'guard.sh' },
            type: 'hook.started',
          },
          {
            payload: { hookId: 'hook-run-1', outcome: 'blocked', output: 'rm is not allowed here' },
            type: 'hook.completed',
          },
        ])
      },
      { mode: 'hook-blocked' },
    )
  })

  it('relays the selected reasoning effort to turn/start verbatim', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        // `ultra` is past the end of the pinned protocol enum, so it also proves
        // no allowlist between the selection and the CLI silently downgrades it.
        const selected = providerTurnInput()
        selected.modelSelection = {
          model: 'codex',
          options: { reasoningEffort: 'ultra' },
          providerInstanceId: DEFAULT_PROVIDER_INSTANCE_ID as ProviderInstanceId,
        }
        const unselected = providerTurnInput()
        unselected.turnId = v.parse(turnIdSchema, 'turn-2')
        collectAdapterEvents(adapter, events)

        await adapter.sendTurn(selected)
        await settleRuntimeEvents()
        await adapter.sendTurn(unselected)
        await settleRuntimeEvents()
        await adapter.stopAll()

        const echoes = events.filter(
          (event) =>
            event.type === 'item.completed' && event.payload.itemType === 'assistant_message',
        )
        expect(echoes).toMatchObject([
          { payload: { detail: '{"effort":"ultra","serviceTier":null}' } },
          { payload: { detail: '{"effort":null,"serviceTier":null}' } },
        ])
      },
      { mode: 'echo-turn-params' },
    )
  })

  it.each([undefined, 'default', 'priority', 'flex', 'economy-v2'])(
    'relays service tier %s through native start, resume and turns',
    async (serviceTier) => {
      await withFakeCodex(
        async ({ spawnLogPath }) => {
          const adapter = new CodexProviderAdapter()
          const input = providerTurnInput()
          input.modelSelection.options = {
            reasoningEffort: 'future-effort-v3',
            ...(serviceTier ? { serviceTier } : {}),
          }
          try {
            await adapter.sendTurn(input)
            await adapter.stopRuntime({ sessionId: input.sessionId })
            await adapter.startRuntime({ ...input, providerResumeCursor: 'provider-thread-1' })
            await adapter.sendTurn({ ...input, turnId: v.parse(turnIdSchema, 'turn-2') })
            const records = await readFakeCodexLog(spawnLogPath)
            const nativeRequests = records.filter((entry) =>
              ['thread/start', 'thread/resume', 'turn/start'].includes(entry.event),
            )
            expect(nativeRequests).toHaveLength(4)
            for (const request of nativeRequests) {
              expect(request.params?.serviceTier).toBe(serviceTier)
              expect(Object.hasOwn(request.params ?? {}, 'serviceTier')).toBe(
                serviceTier !== undefined,
              )
            }
            const turns = nativeRequests.filter((entry) => entry.event === 'turn/start')
            expect(turns.map((entry) => entry.params?.effort)).toEqual([
              'future-effort-v3',
              'future-effort-v3',
            ])
          } finally {
            await adapter.stopAll()
          }
        },
        { mode: 'echo-turn-params' },
      )
    },
  )

  it('selects built-in plan and default modes without restarting the Codex thread', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        const defaultTurn = providerTurnInput()
        const planTurn = providerTurnInput()
        planTurn.interactionMode = 'plan'
        planTurn.turnId = v.parse(turnIdSchema, 'turn-2')
        collectAdapterEvents(adapter, events)

        await adapter.sendTurn(defaultTurn)
        await settleRuntimeEvents()
        await adapter.sendTurn(planTurn)
        await settleRuntimeEvents()
        await adapter.sendTurn({ ...defaultTurn, turnId: v.parse(turnIdSchema, 'turn-3') })
        await settleRuntimeEvents()
        const sessions = await adapter.listActiveRuntimes()
        const spawns = await countFakeCodexSpawns(spawnLogPath)
        await adapter.stopAll()

        const [first, second, third] = echoedModeParams(events)
        expect(first?.mode).toBe('default')
        expect(first?.settingsModel).toBe('codex')
        expect(first?.developerInstructions).toBeNull()
        // No effort was selected, so Codex keeps the model's own default.
        expect(first?.reasoningEffort).toBeNull()
        expect(first?.turnDeveloperInstructions).toBeNull()
        expect(second?.mode).toBe('plan')
        expect(second?.developerInstructions).toBeNull()
        expect(third?.mode).toBe('default')
        expect(third?.developerInstructions).toBeNull()
        expect(third?.settingsModel).toBe('codex')
        expect(spawns).toBe(1)
        expect(third?.threadStarts).toBe(1)
        expect(sessions).toHaveLength(1)
      },
      { mode: 'echo-mode-params' },
    )
  })

  it('ends a failed Codex startup with its runtime epoch', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        const input = providerTurnInput()
        try {
          await expect(adapter.startRuntime(input)).rejects.toThrow()
          expect(events.filter((event) => event.type === 'runtime.exited')).toMatchObject([
            {
              sessionId: input.sessionId,
              runtimeEpoch: input.runtimeEpoch,
              payload: { exitKind: 'error' },
            },
          ])
        } finally {
          await adapter.stopAll()
        }
      },
      { mode: 'startup-exit' },
    )
  })

  it('revokes the MCP bearer when an idle Codex child crashes', async () => {
    await withFakeCodex(async ({ projectPath, spawnLogPath }) => {
      const sqlite = new Database(':memory:')
      const database = drizzle({ client: sqlite, schema })
      initializePlatformDatabase(database)
      const adapter = new CodexProviderAdapter()
      const grants = new McpGrantRegistry()
      const endpoint = 'http://127.0.0.1:39087/mcp'
      const service = new ProviderService({
        adapterRegistry: new ProviderAdapterRegistry({
          adapters: [adapter],
          services: { cwd: process.cwd() },
        }),
        sessionDirectory: new ProviderSessionDirectory(database),
        mcp: { endpoint, grants },
      })
      service.start()
      const events: ProviderRuntimeEvent[] = []
      collectAdapterEvents(adapter, events)
      const input = providerTurnInput()
      try {
        await service.ensureRuntime({
          sessionId: input.sessionId,
          providerInstanceId: adapter.adapterKey,
          runtimeEpoch: input.runtimeEpoch,
          runtimeMode: input.runtimeMode,
          runtimePayload: {
            cwd: projectPath,
            interactionMode: 'default',
            modelSelection: input.modelSelection,
          },
        })
        const records = await readFakeCodexLog(spawnLogPath)
        const start = records.find((record) => record.event === 'thread/start')
        const config = start?.params?.config as Record<string, unknown>
        const headers = config['mcp_servers.platform.http_headers'] as { Authorization: string }
        const app = new Elysia().use(mcpRoutes({ allowedOrigins: [], endpoint, grants }))
        const call = () =>
          app.handle(
            new Request(endpoint, {
              method: 'POST',
              headers: { authorization: headers.Authorization },
            }),
          )
        expect((await call()).status).not.toBe(401)
        const pid = records.find((record) => record.event === 'spawn')?.pid
        assert(pid)
        process.kill(pid, 'SIGKILL')
        await expect.poll(async () => (await call()).status, { timeout: 3000 }).toBe(401)
        expect(events.filter((event) => event.type === 'runtime.exited')).toMatchObject([
          { runtimeEpoch: input.runtimeEpoch, sessionId: input.sessionId },
        ])
      } finally {
        await service.shutdown()
        sqlite.close()
      }
    })
  })

  it('binds Platform’s MCP endpoint per thread, on the 2026-07-28 client', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      const platformMcp = { token: 'grant-token', url: 'http://127.0.0.1:3301/mcp' }
      try {
        await adapter.sendTurn({ ...providerTurnInput(), platformMcp })
        const records = await readFakeCodexLog(spawnLogPath)
        expect(records.find((record) => record.event === 'thread/start')?.params).toMatchObject({
          config: {
            'features.mcp_2026_07_28': true,
            'mcp_servers.platform.http_headers': { Authorization: 'Bearer grant-token' },
            'mcp_servers.platform.url': 'http://127.0.0.1:3301/mcp',
            suppress_unstable_features_warning: true,
          },
        })
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('leaves the binding out, and says why, when the user config names its own platform server', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        const platformMcp = { token: 'grant-token', url: 'http://127.0.0.1:3301/mcp' }
        try {
          await adapter.sendTurn({ ...providerTurnInput(), platformMcp })
          await settleRuntimeEvents()
          const records = await readFakeCodexLog(spawnLogPath)
          expect(
            records.find((record) => record.event === 'thread/start')?.params,
          ).not.toHaveProperty('config')
          expect(events.filter((event) => event.type === 'runtime.warning')).toMatchObject([
            { payload: { message: expect.stringContaining('its own MCP server named platform') } },
          ])
        } finally {
          await adapter.stopAll()
        }
      },
      { mode: 'platform-mcp-configured' },
    )
  })

  it('disables provider transcript persistence only for ephemeral sessions', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        const normalTurn = providerTurnInput()
        const ephemeralTurn = providerTurnInput()
        ephemeralTurn.ephemeral = true
        ephemeralTurn.turnId = v.parse(turnIdSchema, 'turn-2')
        collectAdapterEvents(adapter, events)

        await adapter.sendTurn(normalTurn)
        await settleRuntimeEvents()
        await adapter.sendTurn(ephemeralTurn)
        await settleRuntimeEvents()
        await adapter.stopAll()

        const [normal, ephemeral] = echoedModeParams(events)
        expect(normal?.threadEphemeral).toBeNull()
        expect(normal?.threadPersistsExtendedHistory).toBe(true)
        expect(ephemeral?.threadEphemeral).toBe(true)
        expect(ephemeral?.threadPersistsExtendedHistory).toBe(false)
      },
      { mode: 'echo-mode-params' },
    )
  })

  it('sends approvalsReviewer on every turn so a mode switch cannot inherit it', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        const turns = RUNTIME_MODES.map((runtimeMode, index) => {
          const turn = providerTurnInput()
          turn.runtimeMode = runtimeMode
          turn.turnId = v.parse(turnIdSchema, `turn-${index + 1}`)
          return turn
        })
        collectAdapterEvents(adapter, events)

        for (const turn of turns) {
          await adapter.sendTurn(turn)
          await settleRuntimeEvents()
        }
        await adapter.stopAll()

        // Every runtime mode we ship reviews with the user. What matters is that
        // the field is spelled out each time: omit it and Codex keeps whichever
        // reviewer the session was last configured with.
        const echoes = echoedModeParams(events)
        expect(echoes.map((echo) => echo.approvalsReviewer)).toEqual(['user', 'user', 'user'])
        expect(echoes.map((echo) => echo.threadApprovalsReviewer)).toEqual(['user', 'user', 'user'])
      },
      { mode: 'echo-mode-params' },
    )
  })

  it('asks skills/list for the project directory instead of spawning inside it', async () => {
    await withFakeCodex(async ({ projectPath, spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()

      await adapter.listCommands({ cwd: projectPath })
      const entries = await readFakeCodexLog(spawnLogPath)

      // The directory travels in the request, so the shared spawn helper stays
      // as narrow as every live session needs it to be: the app-server runs
      // where the server runs and still answers for the project.
      expect(entries.map((entry) => entry.cwds)).toContainEqual([projectPath])
      expect(entries.filter((entry) => entry.event === 'spawn').map((entry) => entry.cwd)).toEqual([
        process.cwd(),
      ])
    })
  })

  it('discovers skills in the project directory and offers only the /goal command Platform answers', async () => {
    await withFakeCodex(async ({ projectPath }) => {
      const adapter = new CodexProviderAdapter()

      const catalog = await adapter.listCommands({ cwd: projectPath })

      // Codex lists no commands; `/goal` is the one Platform maps onto the thread goal API.
      expect(catalog.commands.map((command) => command.name)).toEqual(['goal'])
      // Skills come back scoped to the requested directory, which is how
      // `<cwd>/.codex/skills` is reachable at all. A disabled skill stays in the
      // list as unavailable, a nameless one is dropped, and the same name listed
      // for a second directory collapses into the first.
      expect(catalog.skills).toEqual([
        {
          description: 'Project scoped skill',
          enabled: true,
          name: 'proj-skill',
          path: `${projectPath}/.codex/skills/proj-skill/SKILL.md`,
          scope: 'repo',
        },
        {
          description: 'Turned off in the skills config',
          enabled: false,
          name: 'retired',
          path: '/home/skills/retired/SKILL.md',
          scope: 'user',
        },
      ])
    })
  })

  it('fails the skill read loudly and leaves the provider snapshot intact', async () => {
    await withFakeCodex(
      async ({ projectPath }) => {
        const adapter = new CodexProviderAdapter()

        await expect(adapter.listCommands({ cwd: projectPath })).rejects.toThrow('skills/list')
        const snapshot = await adapter.snapshot()

        // Discovery runs in its own app-server process precisely so a Codex
        // that cannot list skills still reports its account and models.
        expect(snapshot).toMatchObject({ installed: true, status: 'ready' })
        expect(snapshot.models[0]).toMatchObject({ slug: 'gpt-5.5' })
      },
      { mode: 'skills-unavailable' },
    )
  })

  it('refuses to call a directory of unreadable skills an empty catalog', async () => {
    await withFakeCodex(
      async ({ projectPath }) => {
        const adapter = new CodexProviderAdapter()

        // Every skill in the directory failed to parse. Answering with an empty
        // list would reach the composer as "this project has no skills", which
        // is the lie the loud failure path exists to prevent.
        await expect(adapter.listCommands({ cwd: projectPath })).rejects.toThrow(
          'Codex skills/list read no skills and 1 failed',
        )
        await expect(adapter.listCommands({ cwd: projectPath })).rejects.toThrow(
          '.codex/skills/broken/SKILL.md',
        )
      },
      { mode: 'skills-all-broken' },
    )
  })

  it('keeps the readable skills and puts the unreadable ones on the wide event', async () => {
    await withFakeCodex(
      async ({ projectPath }) => {
        const logDir = await realpath(await mkdtemp(path.join(tmpdir(), 'platform-codex-logs-')))
        initializeObservability({
          NODE_ENV: 'production',
          OBSERVABILITY_CONSOLE: 'false',
          OBSERVABILITY_DIR: logDir,
          OBSERVABILITY_ENABLED: 'true',
        })
        const adapter = new CodexProviderAdapter()

        try {
          const catalog = await adapter.listCommands({ cwd: projectPath })
          const event = await codexPipelineWarningEvent(
            logDir,
            'chat.pipeline.provider_commands.codex_skills',
          )

          // One broken file does not hide the 2 that parsed, and the failure is
          // still on the record with the path that caused it.
          expect(catalog.skills.map((skill) => skill.name)).toEqual(['proj-skill', 'retired'])
          expect(event).toMatchObject({
            cwd: projectPath,
            skillCount: 2,
            skillErrorCount: 1,
          })
          expect(JSON.stringify(event?.skillErrors)).toContain('.codex/skills/broken/SKILL.md')
          expect(JSON.stringify(event?.skillErrors)).toContain('invalid YAML')
        } finally {
          await resetObservabilityForTests()
          await rm(logDir, { force: true, recursive: true })
        }
      },
      { mode: 'skills-partly-broken' },
    )
  })

  it('reports no capabilities for a model that advertises no reasoning efforts', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const snapshot = await adapter.snapshot()

        expect(snapshot.models[0]).toMatchObject({ slug: 'gpt-5.5' })
        expect(snapshot.models[0]?.capabilities).toBeNull()
      },
      { mode: 'no-reasoning-efforts' },
    )
  })

  it.for([
    { delivery: 'token', mode: 'native-projection' },
    { delivery: 'turn', mode: 'native-projection' },
    { delivery: 'paragraph', mode: 'native-projection' },
    { delivery: 'token', mode: 'native-projection-final-only' },
    { delivery: 'paragraph', mode: 'native-projection-final-only' },
  ] as const)(
    'projects a native Codex child session for browser handoff ($delivery, $mode)',
    async ({ delivery, mode }, { onTestFinished }) => {
      await withFakeCodex(
        async () => {
          const adapter = new CodexProviderAdapter()
          onTestFinished(() => adapter.stopAll())
          const input = {
            ...providerTurnInput(),
            sessionId: v.parse(sessionIdSchema, SESSION_ID),
            messageText: 'Review the workspace and report what you find.',
          }
          const projection = createNativeSessionProjection(input, delivery)
          onTestFinished(projection.close)
          const failures: unknown[] = []
          const assistantEvents: string[] = []
          adapter.subscribeEvents((event) => {
            if (event.type === 'content.delta' && event.payload.streamKind === 'assistant_text')
              assistantEvents.push(event.type)
            if (event.type === 'item.completed' && event.payload.itemType === 'assistant_message')
              assistantEvents.push(event.type)
            void projection.ingestion.ingest(event).catch((error) => failures.push(error))
          })
          await adapter.sendTurn(input)
          await projection.ingestion.drain()
          expect(failures).toEqual([])
          expect(assistantEvents).toEqual(
            mode === 'native-projection-final-only'
              ? ['item.completed']
              : ['content.delta', 'item.completed'],
          )
          const snapshot = projection.snapshot()
          const payloadSchema = v.object({
            agent: chatAgentSchema,
            tool: v.optional(chatAgentToolSchema),
            summary: v.optional(v.string()),
          })
          const progress = snapshot.session.activities.flatMap((activity, index) => {
            if (activity.kind !== 'task.progress') return []
            const parsed = v.safeParse(payloadSchema, activity.payload)
            return parsed.success ? [{ index, ...parsed.output }] : []
          })
          const state = progress.find((row) => !row.tool)
          const tools = progress.filter((row) => row.tool)
          expect(tools.map((row) => row.tool?.itemType)).toEqual([
            'command_execution',
            'command_execution',
          ])
          expect(state).toMatchObject({
            agent: { nickname: 'Reviewer', status: 'idle' },
            summary: 'pwd',
          })
          expect(tools[1]?.summary).toBe('pwd')
          expect(state?.index).toBeLessThan(tools[0]?.index ?? 0)
          expect(state?.agent.revision).toBeGreaterThan(tools[1]?.agent.revision ?? 0)
          expect(tools[0]?.agent.status).toBe('waiting')
          expect(snapshot.session.latestTurn?.state).toBe('completed')
          expect(snapshot.session.messages.map((message) => message.role)).toEqual([
            'user',
            'assistant',
          ])
          expect(
            snapshot.session.messages.find((message) => message.role === 'assistant'),
          ).toMatchObject({
            text: 'Hello from app-server',
            streaming: false,
          })
          const snapshotPath = process.env.PLATFORM_CHAT_PARITY_SNAPSHOT
          if (!snapshotPath || delivery !== 'token' || mode !== 'native-projection') return
          await mkdir(path.dirname(snapshotPath), { recursive: true })
          await writeFile(
            snapshotPath,
            JSON.stringify(
              {
                ...snapshot.session,
                proposedPlans: snapshot.proposedPlans,
                turnDiffSummaries: snapshot.checkpoints,
              },
              null,
              2,
            ),
          )
        },
        { mode },
      )
    },
  )

  it('keeps native child tools, lifecycle, tokens and pending requests under their owning parent turn', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        const input = providerTurnInput()
        collectAdapterEvents(adapter, events)
        await adapter.sendTurn(input)
        await settleRuntimeEvents()
        await adapter.stopAll()

        const tasks = events.filter(
          (event) => event.type === 'task.started' || event.type === 'task.progress',
        )
        expect(tasks.length).toBeGreaterThan(5)
        expect(tasks.map((event) => event.agent?.revision)).toEqual(
          tasks.map((_, index) => index + 1),
        )
        expect(
          tasks.every(
            (event) => event.turnId === input.turnId && event.agent?.threadId === 'child-thread-1',
          ),
        ).toBe(true)
        expect(tasks).toContainEqual(
          expect.objectContaining({
            type: 'task.progress',
            payload: expect.objectContaining({
              tool: expect.objectContaining({
                itemId: 'child-command-1',
                status: 'failed',
                data: expect.objectContaining({ exitCode: 2 }),
              }),
            }),
          }),
        )
        expect(tasks).toContainEqual(
          expect.objectContaining({
            agent: expect.objectContaining({
              nickname: 'Reviewer',
              role: 'explorer',
              model: 'gpt-5.5',
              effort: 'high',
            }),
            payload: expect.objectContaining({
              usage: { totalTokens: 123, inputTokens: 100, outputTokens: 23 },
            }),
          }),
        )
        expect(tasks.at(-1)).toMatchObject({
          agent: { status: 'idle' },
          payload: { tool: { itemId: 'late-child-command' } },
        })
        expect(events.filter((event) => event.type === 'turn.started')).toHaveLength(1)
        expect(events.filter((event) => event.type === 'turn.completed')).toMatchObject([
          { turnId: input.turnId, payload: { state: 'completed' } },
        ])
        expect(events.filter((event) => event.type === 'conversation.token-usage.updated')).toEqual(
          [],
        )
        expect(events.filter((event) => event.type === 'conversation.started')).toHaveLength(1)
        expect(events.filter((event) => event.type === 'content.delta')).toMatchObject([
          { turnId: input.turnId, payload: { delta: 'Hello from app-server' } },
        ])
        expect(events.some((event) => event.type === 'runtime.error')).toBe(false)
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'runtime.warning',
            agent: expect.objectContaining({ threadId: 'child-thread-1' }),
            payload: expect.objectContaining({ message: 'Child diagnostic remains observable' }),
          }),
        )
        const opened = events.find((event) => event.type === 'request.opened')
        const resolved = events.find((event) => event.type === 'request.resolved')
        expect(opened).toMatchObject({
          turnId: input.turnId,
          agent: { threadId: 'child-thread-1' },
        })
        expect(resolved).toMatchObject({
          requestId: opened?.requestId,
          turnId: input.turnId,
          agent: { threadId: 'child-thread-1' },
        })
        const question = events.find((event) => event.type === 'user-input.requested')
        expect(events.find((event) => event.type === 'user-input.resolved')).toMatchObject({
          requestId: question?.requestId,
          turnId: input.turnId,
          agent: { threadId: 'child-thread-1' },
        })
      },
      { mode: 'child-agents' },
    )
  })

  it('projects parent and child async questions with stable message-mode request IDs', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const input = providerTurnInput()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        await adapter.sendTurn(input)
        await settleRuntimeEvents()
        await adapter.stopAll()
        const questions = events.filter((event) => event.type === 'user-input.requested')
        expect(questions.length).toBeGreaterThanOrEqual(2)
        expect(new Set(questions.map((event) => event.eventId)).size).toBe(2)
        expect(questions).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              requestId: `codex-async:${input.sessionId}:question-provider-thread-1`,
              payload: expect.objectContaining({ responseMode: 'message' }),
            }),
            expect.objectContaining({
              requestId: `codex-async:${input.sessionId}:question-async-child`,
              agent: expect.objectContaining({ threadId: 'async-child' }),
              payload: expect.objectContaining({ responseMode: 'message' }),
            }),
          ]),
        )
      },
      { mode: 'async-questions' },
    )
  })

  it('preserves native root idle status and failed tool verdicts', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const input = providerTurnInput()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        await adapter.sendTurn(input)
        await settleRuntimeEvents()
        await adapter.stopAll()
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'conversation.state.changed',
            payload: expect.objectContaining({ state: 'idle' }),
          }),
        )
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'item.completed',
            itemId: 'root-failed-command',
            turnId: input.turnId,
            payload: expect.objectContaining({ status: 'failed' }),
          }),
        )
      },
      { mode: 'root-status-and-failure' },
    )
  })

  it('answers child approvals and questions using the original native request ids and Codex answer objects', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const input = providerTurnInput()
        const responses: Promise<void>[] = []
        adapter.subscribeEvents((event) => {
          if (event.type === 'request.opened' && event.requestId)
            responses.push(
              adapter.respondApproval({
                sessionId: input.sessionId,
                requestId: v.parse(approvalRequestIdSchema, event.requestId),
                decision: 'accept',
              }),
            )
          if (event.type === 'user-input.requested' && event.requestId)
            responses.push(
              adapter.respondUserInput({
                sessionId: input.sessionId,
                requestId: v.parse(approvalRequestIdSchema, event.requestId),
                answers: { choice: 'One', files: ['a.ts', 'b.ts'] },
              }),
            )
        })
        await adapter.sendTurn(input)
        await Promise.all(responses)
        await waitForFakeCodexEvent(spawnLogPath, 'server-response', 2)
        await adapter.stopAll()
        const entries = await readFakeCodexLog(spawnLogPath)
        expect(entries.filter((entry) => entry.event === 'server-response')).toMatchObject([
          { id: 801, result: { decision: 'accept' } },
          {
            id: 802,
            result: {
              answers: { choice: { answers: ['One'] }, files: { answers: ['a.ts', 'b.ts'] } },
            },
          },
        ])
      },
      { mode: 'child-input-response' },
    )
  })

  it('offers only the rules Codex proposes and answers with the chosen amendment', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        const input = providerTurnInput()
        await adapter.sendTurn(input)
        const opened = events.filter((event) => event.type === 'request.opened')
        expect(opened.map((event) => event.payload.options?.map((option) => option.label))).toEqual(
          [
            [
              'Cancel',
              'Deny',
              'Allow for this session',
              'Always allow commands starting with bun test',
              'Allow',
            ],
            ['Cancel', 'Deny', 'Allow for this session', 'Allow'],
            [
              'Cancel',
              'Allow for this session',
              'Always allow network access to example.com',
              'Allow',
            ],
          ],
        )
        const [amended, plain, network] = opened.map((event) =>
          v.parse(approvalRequestIdSchema, event.requestId),
        )
        assert(amended && plain && network, 'every command approval must open')
        await expect(
          adapter.respondApproval({
            sessionId: input.sessionId,
            requestId: plain,
            decision: 'acceptAlways',
          }),
        ).rejects.toThrow('does not offer that choice')
        await expect(
          adapter.respondApproval({
            sessionId: input.sessionId,
            requestId: network,
            decision: 'decline',
          }),
        ).rejects.toThrow('does not offer that choice')
        await adapter.respondApproval({
          sessionId: input.sessionId,
          requestId: amended,
          decision: 'acceptAlways',
        })
        await adapter.respondApproval({
          sessionId: input.sessionId,
          requestId: plain,
          decision: 'accept',
        })
        await adapter.respondApproval({
          sessionId: input.sessionId,
          requestId: network,
          decision: 'acceptAlways',
        })
        await waitForFakeCodexEvent(spawnLogPath, 'server-response', 3)
        await adapter.stopAll()
        const entries = await readFakeCodexLog(spawnLogPath)
        expect(entries.filter((entry) => entry.event === 'server-response')).toEqual([
          {
            event: 'server-response',
            id: 951,
            result: {
              decision: {
                acceptWithExecpolicyAmendment: { execpolicy_amendment: ['bun', 'test'] },
              },
            },
          },
          { event: 'server-response', id: 952, result: { decision: 'accept' } },
          {
            event: 'server-response',
            id: 953,
            result: {
              decision: {
                applyNetworkPolicyAmendment: {
                  network_policy_amendment: { host: 'example.com', action: 'allow' },
                },
              },
            },
          },
        ])
      },
      { mode: 'command-amendment' },
    )
  })

  it.for(['accept', 'acceptForSession', 'decline', 'cancel'] as const)(
    'answers native permission requests with the requested profile for %s',
    async (decision, { onTestFinished }) => {
      await withFakeCodex(
        async ({ spawnLogPath }) => {
          const adapter = new CodexProviderAdapter()
          onTestFinished(() => adapter.stopAll())
          const input = { ...providerTurnInput(), sessionId: v.parse(sessionIdSchema, SESSION_ID) }
          const projection = createNativeSessionProjection(input)
          onTestFinished(projection.close)
          const events: ProviderRuntimeEvent[] = []
          const ingestion: Promise<void>[] = []
          adapter.subscribeEvents((event) => {
            events.push(event)
            ingestion.push(projection.ingestion.ingest(event))
          })
          await adapter.sendTurn(input)
          const opened = events.filter((event) => event.type === 'request.opened')
          expect(opened).toHaveLength(2)
          expect(opened[1]).toMatchObject({
            agent: { threadId: 'permission-child' },
            providerRefs: {
              providerThreadId: 'permission-child',
              providerTurnId: 'permission-child-turn',
            },
            turnId: input.turnId,
          })
          for (const event of opened) {
            const requestId = v.parse(approvalRequestIdSchema, event.requestId)
            await adapter.respondApproval({ sessionId: input.sessionId, requestId, decision })
            await expect(
              adapter.respondApproval({ sessionId: input.sessionId, requestId, decision }),
            ).rejects.toMatchObject({ code: 'provider.REQUEST_GONE' })
          }
          await waitForFakeCodexEvent(spawnLogPath, 'server-response', 2)
          await adapter.stopAll()
          await Promise.all(ingestion)
          await projection.ingestion.drain()
          const granted = decision === 'accept' || decision === 'acceptForSession'
          const scope = decision === 'acceptForSession' ? { scope: 'session' } : {}
          const entries = await readFakeCodexLog(spawnLogPath)
          expect(entries.filter((entry) => entry.event === 'server-response')).toEqual([
            {
              event: 'server-response',
              id: 901,
              result: { permissions: granted ? { network: { enabled: true } } : {}, ...scope },
            },
            {
              event: 'server-response',
              id: 'child-permission',
              result: {
                permissions: granted ? { fileSystem: { read: ['/work/example'], write: [] } } : {},
                ...scope,
              },
            },
          ])
          expect(events.filter((event) => event.type === 'request.resolved')).toHaveLength(2)
          const activities = projection.snapshot().session.activities
          expect(
            activities.filter((activity) => activity.kind === 'approval.requested'),
          ).toHaveLength(2)
          // The fake completes its turn before the answers, which also ends both requests.
          expect(activities.filter(isDecidedApproval)).toHaveLength(2)
        },
        { mode: 'permission-response' },
      )
    },
  )

  it('rejects malformed native permission profiles without opening an approval', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        await adapter.sendTurn(providerTurnInput())
        await waitForFakeCodexEvent(spawnLogPath, 'server-response')
        await adapter.stopAll()
        expect(events.filter((event) => event.type === 'request.opened')).toEqual([])
        const entries = await readFakeCodexLog(spawnLogPath)
        expect(entries.filter((entry) => entry.event === 'server-response')).toMatchObject([
          { id: 901, error: { code: -32000 } },
        ])
      },
      { mode: 'permission-invalid' },
    )
  })

  it.for([
    { decision: 'accept', result: { action: 'accept', content: { approval: 'once' } } },
    {
      decision: 'acceptForSession',
      result: { action: 'accept', content: { approval: 'session' }, _meta: { persist: 'session' } },
    },
    {
      decision: 'acceptAlways',
      result: { action: 'accept', content: { approval: 'always' }, _meta: { persist: 'always' } },
    },
    { decision: 'decline', result: { action: 'decline' } },
    { decision: 'cancel', result: { action: 'cancel' } },
  ] as const)(
    'answers parent and child MCP approvals exactly once for %s',
    async ({ decision, result }, { onTestFinished }) => {
      await withFakeCodex(
        async ({ spawnLogPath }) => {
          const adapter = new CodexProviderAdapter()
          onTestFinished(() => adapter.stopAll())
          const input = { ...providerTurnInput(), sessionId: v.parse(sessionIdSchema, SESSION_ID) }
          const projection = createNativeSessionProjection(input)
          onTestFinished(projection.close)
          const events: ProviderRuntimeEvent[] = []
          const ingestion: Promise<void>[] = []
          adapter.subscribeEvents((event) => {
            events.push(event)
            ingestion.push(projection.ingestion.ingest(event))
          })
          await adapter.sendTurn(input)
          const opened = events.filter((event) => event.type === 'request.opened')
          expect(opened).toHaveLength(2)
          expect(opened[1]).toMatchObject({
            agent: { threadId: 'mcp-child' },
            providerRefs: { providerThreadId: 'mcp-child', providerTurnId: 'mcp-child-turn' },
            turnId: input.turnId,
          })
          for (const event of opened) {
            const requestId = v.parse(approvalRequestIdSchema, event.requestId)
            await adapter.respondApproval({ sessionId: input.sessionId, requestId, decision })
            await expect(
              adapter.respondApproval({ sessionId: input.sessionId, requestId, decision }),
            ).rejects.toMatchObject({ code: 'provider.REQUEST_GONE' })
          }
          await waitForFakeCodexEvent(spawnLogPath, 'server-response', 2)
          await adapter.stopAll()
          await Promise.all(ingestion)
          await projection.ingestion.drain()
          const entries = await readFakeCodexLog(spawnLogPath)
          expect(entries.filter((entry) => entry.event === 'server-response')).toEqual([
            { event: 'server-response', id: 911, result },
            { event: 'server-response', id: 'child-mcp', result },
          ])
          const activities = projection.snapshot().session.activities
          expect(
            activities.filter((activity) => activity.kind === 'approval.requested'),
          ).toHaveLength(2)
          for (const activity of activities.filter(
            (activity) => activity.kind === 'approval.requested',
          ))
            expect(activity.payload).toMatchObject({
              options: [
                { decision: 'cancel' },
                { decision: 'decline' },
                { decision: 'acceptForSession' },
                { decision: 'acceptAlways' },
                { decision: 'accept' },
              ],
            })
          // The fake completes its turn before the answers, which also ends both requests.
          expect(activities.filter(isDecidedApproval)).toHaveLength(2)
        },
        { mode: 'mcp-response' },
      )
    },
  )

  it.for(['mcp-url', 'mcp-required'] as const)(
    'declines unsupported native MCP form %s without opening an approval',
    async (mode) => {
      await withFakeCodex(
        async ({ spawnLogPath }) => {
          const adapter = new CodexProviderAdapter()
          const events: ProviderRuntimeEvent[] = []
          collectAdapterEvents(adapter, events)
          await adapter.sendTurn(providerTurnInput())
          await waitForFakeCodexEvent(spawnLogPath, 'server-response', 2)
          await adapter.stopAll()
          expect(events.filter((event) => event.type === 'request.opened')).toEqual([])
          const entries = await readFakeCodexLog(spawnLogPath)
          expect(entries.filter((entry) => entry.event === 'server-response')).toEqual([
            { event: 'server-response', id: 911, result: { action: 'decline' } },
            { event: 'server-response', id: 'child-mcp', result: { action: 'decline' } },
          ])
        },
        { mode },
      )
    },
  )

  it('keeps an MCP request pending when a response selects an unavailable persistence option', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        const input = providerTurnInput()
        await adapter.sendTurn(input)
        const opened = events.find((event) => event.type === 'request.opened')
        const requestId = v.parse(approvalRequestIdSchema, opened?.requestId)
        await expect(
          adapter.respondApproval({
            sessionId: input.sessionId,
            requestId,
            decision: 'acceptAlways',
          }),
        ).rejects.toThrow('does not offer')
        expect(events.filter((event) => event.type === 'request.resolved')).toHaveLength(0)
        await adapter.respondApproval({ sessionId: input.sessionId, requestId, decision: 'accept' })
        await waitForFakeCodexEvent(spawnLogPath, 'server-response')
        await adapter.stopAll()
        const entries = await readFakeCodexLog(spawnLogPath)
        expect(entries.filter((entry) => entry.event === 'server-response')).toEqual([
          {
            event: 'server-response',
            id: 911,
            result: { action: 'accept', content: { approval: 'once' } },
          },
        ])
      },
      { mode: 'mcp-once-only' },
    )
  })

  it('steers only the current parent turn without creating a second turn', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const input = providerTurnInput()
        const started = Promise.withResolvers<void>()
        adapter.subscribeEvents((event) => {
          if (event.type === 'turn.started') started.resolve()
        })
        const running = adapter.sendTurn(input)
        await started.promise
        await expect(
          adapter.steerTurn({
            ...input,
            turnId: v.parse(turnIdSchema, 'wrong-turn'),
            messageText: 'Wrong target',
          }),
        ).rejects.toThrow('requested turn')
        await adapter.steerTurn({
          ...input,
          messageText: 'Focus on the second file',
          attachments: [],
        })
        await running
        await adapter.stopAll()
        const requests = await readFakeCodexLog(spawnLogPath)
        expect(requests.filter((entry) => entry.event === 'turn/start')).toHaveLength(1)
        expect(requests.find((entry) => entry.event === 'turn/steer')).toMatchObject({
          params: {
            threadId: 'provider-thread-1',
            expectedTurnId: 'provider-turn-1',
            input: [{ type: 'text', text: 'Focus on the second file' }],
          },
        })
      },
      { mode: 'hold-native-turn' },
    )
  })

  it('interrupts an unregistered live child and still reaches the parent when that child has ended', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const input = providerTurnInput()
        const started = Promise.withResolvers<void>()
        adapter.subscribeEvents((event) => {
          if (event.type === 'turn.started') started.resolve()
        })
        const running = adapter.sendTurn(input)
        await started.promise
        await adapter.interruptTurn(input)
        await running
        await adapter.stopAll()
        const requests = await readFakeCodexLog(spawnLogPath)
        expect(requests.filter((entry) => entry.event === 'turn/interrupt')).toMatchObject([
          { params: { threadId: 'child-thread-1', turnId: 'child-turn-1' } },
          { params: { threadId: 'provider-thread-1', turnId: 'provider-turn-1' } },
        ])
      },
      { mode: 'hold-native-turn' },
    )
  })

  it('keeps a later turn running after steering, Stop and delayed duplicate old completion', async ({
    onTestFinished,
  }) => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        onTestFinished(() => adapter.stopAll())
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        const first = providerTurnInput()
        const firstStarted = waitForAdapterEvent(
          adapter,
          (event) => event.type === 'turn.started' && event.turnId === first.turnId,
        )
        const firstRun = adapter.sendTurn(first)
        void firstRun.catch(() => {})
        await Promise.race([firstStarted, firstRun])
        expect(events.filter((event) => event.type === 'turn.started')).toHaveLength(1)
        await adapter.steerTurn({ ...first, messageText: 'Focus on the second file' })
        const firstRequests = await readFakeCodexLog(spawnLogPath)
        expect(firstRequests.filter((entry) => entry.event === 'turn/start')).toHaveLength(1)
        expect(firstRequests.find((entry) => entry.event === 'turn/steer')).toMatchObject({
          params: { threadId: 'provider-thread-1', expectedTurnId: 'provider-turn-1' },
        })
        await adapter.interruptTurn(first)
        await firstRun
        const second = { ...first, turnId: v.parse(turnIdSchema, 'turn-2') }
        const secondStarted = waitForAdapterEvent(
          adapter,
          (event) => event.type === 'turn.started' && event.turnId === second.turnId,
        )
        const secondRun = adapter.sendTurn(second)
        void secondRun.catch(() => {})
        await Promise.race([secondStarted, secondRun])
        expect(events.filter((event) => event.type === 'turn.started')).toMatchObject([
          { turnId: first.turnId, providerRefs: { providerTurnId: 'provider-turn-1' } },
          { turnId: second.turnId, providerRefs: { providerTurnId: 'provider-turn-2' } },
        ])
        await adapter.steerTurn({ ...second, messageText: 'Keep working on this turn' })
        expect(
          events.filter((event) => event.type === 'runtime.state.changed').at(-1),
        ).toMatchObject({
          turnId: second.turnId,
          payload: { state: 'running' },
        })
        expect(events.filter((event) => event.type === 'turn.completed')).toMatchObject([
          { turnId: first.turnId, payload: { state: 'interrupted' } },
        ])
        expect(events.filter((event) => event.type === 'assistant.complete')).toHaveLength(0)
        await adapter.interruptTurn(second)
        await secondRun
        await adapter.stopAll()
        const requests = await readFakeCodexLog(spawnLogPath)
        expect(requests.filter((entry) => entry.event === 'turn/start')).toHaveLength(2)
        expect(requests.filter((entry) => entry.event === 'turn/steer')).toMatchObject([
          { params: { threadId: 'provider-thread-1', expectedTurnId: 'provider-turn-1' } },
          { params: { threadId: 'provider-thread-1', expectedTurnId: 'provider-turn-2' } },
        ])
        expect(requests.filter((entry) => entry.event === 'turn/interrupt')).toMatchObject([
          { params: { threadId: 'child-thread-1', turnId: 'child-turn-1' } },
          { params: { threadId: 'provider-thread-1', turnId: 'provider-turn-1' } },
          { params: { threadId: 'provider-thread-1', turnId: 'provider-turn-2' } },
        ])
        expect(events.filter((event) => event.type === 'turn.completed')).toMatchObject([
          { turnId: first.turnId, payload: { state: 'interrupted' } },
          { turnId: second.turnId, payload: { state: 'interrupted' } },
        ])
      },
      { mode: 'steer-stop-late-completion' },
    )
  })

  it('normalizes Codex reasoning into shared content events rather than summary activities', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        const input = providerTurnInput()
        collectAdapterEvents(adapter, events)
        await adapter.sendTurn(input)
        await settleRuntimeEvents()
        await adapter.stopAll()
        expect(events.filter((event) => event.type === 'task.progress')).toEqual([])
        expect(
          events.filter(
            (event) =>
              event.type === 'content.delta' &&
              event.payload.streamKind === 'reasoning_summary_text',
          ),
        ).toMatchObject([
          {
            itemId: 'reasoning-1',
            payload: { delta: 'Inspecting the repo.', summaryIndex: 0 },
            sessionId: input.sessionId,
            turnId: input.turnId,
          },
        ])
      },
      { mode: 'reasoning-events' },
    )
  })

  it.for([
    { delivery: 'paragraph', mode: 'reasoning-long' },
    { delivery: 'turn', mode: 'reasoning-long' },
    { delivery: 'token', mode: 'reasoning-long' },
    { delivery: 'paragraph', mode: 'reasoning-long-final-only' },
    { delivery: 'paragraph', mode: 'reasoning-long-content-final-only' },
    { delivery: 'paragraph', mode: 'reasoning-long-mixed' },
  ] as const)(
    'retains complete native reasoning through real ingestion ($delivery, $mode)',
    async ({ delivery, mode }, { onTestFinished }) => {
      await withFakeCodex(
        async () => {
          const adapter = new CodexProviderAdapter()
          onTestFinished(() => adapter.stopAll())
          const input = { ...providerTurnInput(), sessionId: v.parse(sessionIdSchema, SESSION_ID) }
          const projection = createNativeSessionProjection(input, delivery)
          onTestFinished(projection.close)
          const failures: unknown[] = []
          adapter.subscribeEvents((event) => {
            void projection.ingestion.ingest(event).catch((error) => failures.push(error))
          })
          await adapter.sendTurn(input)
          await projection.ingestion.drain()
          expect(failures).toEqual([])
          const reasoning = projection
            .snapshot()
            .session.activities.filter((activity) => activity.kind === 'task.progress')
            .map((activity) =>
              v.parse(v.object({ summary: v.string(), taskId: v.string() }), activity.payload),
            )
          expect(reasoning.map((chunk) => chunk.summary).join('')).toBe(
            'A'.repeat(640) + '\n\n' + 'B'.repeat(640),
          )
          expect(new Set(reasoning.map((chunk) => chunk.taskId)).size).toBe(1)
        },
        { mode },
      )
    },
  )

  it('shows retryable Codex errors as warnings while the turn continues to completion', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        const input = providerTurnInput()
        collectAdapterEvents(adapter, events)

        await adapter.sendTurn(input)
        await settleRuntimeEvents()
        await adapter.stopAll()

        expect(events).toContainEqual(
          expect.objectContaining({
            payload: expect.objectContaining({
              detail: expect.objectContaining({ willRetry: true }),
              message: 'Connection interrupted. Retrying the request.',
            }),
            sessionId: input.sessionId,
            turnId: input.turnId,
            type: 'runtime.warning',
          }),
        )
        expect(events.some((event) => event.type === 'runtime.error')).toBe(false)
        expect(events).toContainEqual(
          expect.objectContaining({
            payload: { state: 'completed' },
            turnId: input.turnId,
            type: 'turn.completed',
          }),
        )
      },
      { mode: 'retryable-error' },
    )
  })

  it('names the spent window instead of the provider sentence when a turn stops on a usage limit', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        await adapter.sendTurn(providerTurnInput()).catch(() => undefined)
        await settleRuntimeEvents()
        await adapter.stopAll()

        expect(events).toContainEqual(
          expect.objectContaining({
            payload: {
              endReason: 'provider-error',
              errorMessage: expect.stringMatching(
                /^Codex usage limit reached\. The session limit resets in (2h|1h 5\dm)\. Send the message again once the limit resets\.$/,
              ),
              state: 'failed',
            },
            type: 'turn.completed',
          }),
        )
      },
      { mode: 'usage-limit' },
    )
  })

  it('keeps stderr as opaque diagnostics on the exit event, never as chat rows', async ({
    onTestFinished,
  }) => {
    const logDir = await mkdtemp(path.join(tmpdir(), 'platform-codex-stderr-'))
    initializeObservability({
      NODE_ENV: 'production',
      OBSERVABILITY_CONSOLE: 'false',
      OBSERVABILITY_DIR: logDir,
      OBSERVABILITY_ENABLED: 'true',
    })
    onTestFinished(async () => {
      await resetObservabilityForTests()
      await rm(logDir, { force: true, recursive: true })
    })

    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        onTestFinished(() => adapter.stopAll())
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        await adapter.sendTurn(providerTurnInput())
        await settleRuntimeEvents()
        await adapter.stopAll()

        expect(events.filter((event) => event.type === 'runtime.warning')).toEqual([])
        expect(
          await codexPipelineWarningEvent(logDir, 'chat.pipeline.codex_process.exited'),
        ).toMatchObject({
          stderrTail: expect.arrayContaining([
            '2026-09-07T05:01:31Z ERROR codex_api::transport: failed to connect to websocket',
            'Authentication required: sign in again',
          ]),
        })
      },
      { mode: 'stderr-diagnostics' },
    )
  })

  it('captures native totals before billing the first resumed Codex turn', async () => {
    await withFakeCodex(
      async ({ projectPath }) => {
        await writeFile(
          path.join(projectPath, 'rollout.jsonl'),
          JSON.stringify({
            type: 'event_msg',
            payload: {
              type: 'token_count',
              info: {
                total_token_usage: {
                  input_tokens: 2000,
                  cached_input_tokens: 800,
                  output_tokens: 500,
                },
              },
            },
          }) + '\n',
        )
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        try {
          await adapter.sendTurn({
            ...providerTurnInput(),
            providerResumeCursor: 'provider-thread-1',
          })
          await settleRuntimeEvents()
          const totals = events.flatMap((event) =>
            event.type === 'usage.totals' ? event.payload.totals : [],
          )
          expect(totals).toMatchObject([
            {
              inputTokens: 1200,
              outputTokens: 500,
              scope: 'provider-thread-1',
              continuesEarlierTurns: true,
            },
            {
              inputTokens: 1600,
              outputTokens: 600,
              scope: 'provider-thread-1',
              continuesEarlierTurns: true,
            },
          ])
        } finally {
          await adapter.stopAll()
        }
      },
      { mode: 'resumed-token-usage' },
    )
  })

  it('reads token usage from the tokenUsage notification field', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        const input = providerTurnInput()
        collectAdapterEvents(adapter, events)

        await adapter.sendTurn(input)
        await settleRuntimeEvents()
        await adapter.stopAll()

        const usageEvents = events.filter(
          (event) => event.type === 'conversation.token-usage.updated',
        )
        expect(usageEvents).toEqual([
          expect.objectContaining({
            payload: {
              usage: {
                cachedInputTokens: 400,
                compactsAutomatically: true,
                inputTokens: 1200,
                maxTokens: 272000,
                outputTokens: 300,
                reasoningOutputTokens: 100,
                totalProcessedTokens: 3200,
                usedTokens: 1600,
              },
            },
            sessionId: input.sessionId,
            type: 'conversation.token-usage.updated',
          }),
        ])
        // The thread's running total goes to the usage recorder when the turn ends.
        expect(events.filter((event) => event.type === 'usage.totals')).toEqual([
          expect.objectContaining({
            payload: {
              totals: [
                {
                  cacheReadTokens: 800,
                  cacheWriteTokens: 0,
                  reportedCache: { readTokens: 800, writeTokens: null },
                  continuesEarlierTurns: false,
                  costUsd: null,
                  inputTokens: 1600,
                  model: 'codex',
                  outputTokens: 600,
                  reasoningTokens: 200,
                  scope: 'provider-thread-1',
                },
              ],
            },
            turnId: input.turnId,
          }),
        ])
      },
      { mode: 'token-usage' },
    )
  })

  it('preserves Codex assistant item boundaries for separate agent messages', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        const input = providerTurnInput()
        collectAdapterEvents(adapter, events)

        await adapter.sendTurn(input)
        await settleRuntimeEvents()
        await adapter.stopAll()

        const assistantDeltas = events.filter(
          (event) =>
            event.type === 'content.delta' && event.payload.streamKind === 'assistant_text',
        )
        const assistantCompletions = events.filter(
          (event) =>
            event.type === 'item.completed' && event.payload.itemType === 'assistant_message',
        )

        expect(assistantDeltas).toMatchObject([
          {
            itemId: 'item-1',
            payload: { delta: 'First item', streamKind: 'assistant_text' },
            type: 'content.delta',
          },
          {
            itemId: 'item-2',
            payload: { delta: 'Second item', streamKind: 'assistant_text' },
            type: 'content.delta',
          },
        ])
        expect(assistantCompletions).toMatchObject([
          { itemId: 'item-1', type: 'item.completed' },
          { itemId: 'item-2', type: 'item.completed' },
        ])
      },
      { mode: 'multi-agent-items' },
    )
  })

  it('rewinds a paginated native thread by selecting the oldest removed turn before reverting', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      const input = providerTurnInput()
      await adapter.sendTurn(input)
      const commit = await adapter.prepareRollbackSession({
        sessionId: input.sessionId,
        numTurns: 3,
      })
      expect(
        (await readFakeCodexLog(spawnLogPath)).some((entry) => entry.event === 'thread/revert'),
      ).toBe(false)
      await commit()
      await adapter.stopAll()
      const entries = await readFakeCodexLog(spawnLogPath)
      expect(
        entries.filter(
          (entry) => entry.event === 'thread/turns/list' || entry.event === 'thread/revert',
        ),
      ).toEqual([
        {
          event: 'thread/turns/list',
          params: {
            threadId: 'provider-thread-1',
            sortDirection: 'desc',
            itemsView: 'notLoaded',
            limit: 3,
          },
        },
        {
          event: 'thread/turns/list',
          params: {
            threadId: 'provider-thread-1',
            sortDirection: 'desc',
            itemsView: 'notLoaded',
            limit: 2,
            cursor: 'older',
          },
        },
        {
          event: 'thread/revert',
          params: { threadId: 'provider-thread-1', beforeTurnId: 'rollback-turn-1' },
        },
      ])
    })
  })

  it('fails rollback requests without an active session', async () => {
    const adapter = new CodexProviderAdapter()
    const input = providerTurnInput()

    await expect(
      adapter.prepareRollbackSession({ numTurns: 1, sessionId: input.sessionId }),
    ).rejects.toThrow('Codex thread/revert requires an active session')
    await expect(
      adapter.prepareRollbackSession({ numTurns: 0, sessionId: input.sessionId }),
    ).rejects.toThrow('Codex thread rollback requires numTurns')
  })

  it('rejects malformed app-server responses with protocol errors', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const input = providerTurnInput()

        await expect(adapter.sendTurn(input)).rejects.toThrow(
          'Codex app-server protocol error for thread/start response',
        )
      },
      { mode: 'malformed-thread-start' },
    )
  })

  it('adopts a turn the app server starts on its own as a provider-started turn', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)
        try {
          await adapter.sendTurn(providerTurnInput())
          await waitForCodexEvent(
            events,
            (event) =>
              event.type === 'turn.completed' && event.turnId !== providerTurnInput().turnId,
          )
          const started = events.filter((event) => event.type === 'turn.started')
          expect(started).toMatchObject([
            { turnId: providerTurnInput().turnId },
            { payload: { origin: 'provider' } },
          ])
          const goalTurnId = started[1]?.turnId
          expect(goalTurnId).not.toBe(providerTurnInput().turnId)
          expect(
            events.flatMap((event) =>
              event.type === 'item.completed' && event.payload.itemType === 'assistant_message'
                ? [{ text: event.payload.detail, turnId: event.turnId }]
                : [],
            ),
          ).toEqual([
            { text: 'Goal set.', turnId: providerTurnInput().turnId },
            { text: 'Goal met.', turnId: goalTurnId },
          ])
        } finally {
          await adapter.stopAll()
        }
      },
      { mode: 'goal-continuation' },
    )
  })

  it('compacts through thread/compact/start and settles on the native turn it starts', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      const events: ProviderRuntimeEvent[] = []
      collectAdapterEvents(adapter, events)
      try {
        await adapter.sendTurn({ ...providerTurnInput(), kind: 'compact', messageText: '/compact' })
        await settleRuntimeEvents()
        const records = await readFakeCodexLog(spawnLogPath)
        expect(records.map((record) => record.event)).toContain('thread/compact/start')
        expect(records.map((record) => record.event)).not.toContain('turn/start')
        expect(events.filter((event) => event.type === 'turn.completed')).toMatchObject([
          { turnId: providerTurnInput().turnId },
        ])
        expect(events.filter((event) => event.type === 'conversation.state.changed')).toMatchObject(
          [{ payload: { state: 'compacted' }, turnId: providerTurnInput().turnId }],
        )
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('sets a goal for /goal and settles on the turn the goal starts', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      const events: ProviderRuntimeEvent[] = []
      collectAdapterEvents(adapter, events)
      try {
        await adapter.sendTurn({
          ...providerTurnInput(),
          messageText: '/goal Make the suite green',
        })
        await settleRuntimeEvents()
        const records = await readFakeCodexLog(spawnLogPath)
        expect(records.find((record) => record.event === 'thread/goal/set')).toMatchObject({
          params: { objective: 'Make the suite green', status: 'active' },
        })
        expect(records.map((record) => record.event)).not.toContain('turn/start')
        expect(events.filter((event) => event.type === 'turn.started')).toMatchObject([
          { providerRefs: { providerTurnId: 'goal-turn-1' }, turnId: providerTurnInput().turnId },
        ])
        expect(events.find((event) => event.type === 'goal.updated')).toMatchObject({
          payload: {
            goal: {
              objective: 'Make the suite green',
              status: 'active',
              tokenBudget: 1000,
              tokensUsed: 10,
            },
          },
        })
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('answers a typed /goal pause and /goal resume with the goal they changed', async () => {
    await withFakeCodex(async () => {
      const adapter = new CodexProviderAdapter()
      const events: ProviderRuntimeEvent[] = []
      collectAdapterEvents(adapter, events)
      const input = providerTurnInput()
      const typed = (turnId: string, messageText: string) =>
        adapter.sendTurn({ ...input, turnId: v.parse(turnIdSchema, turnId), messageText })
      const reply = (turnId: string) =>
        events.find((event) => event.type === 'assistant.delta' && event.turnId === turnId)
      try {
        await typed('goal-set', '/goal Make the suite green')
        await typed('goal-pause', '/goal pause')
        await settleRuntimeEvents()
        expect(reply('goal-pause')).toMatchObject({ delta: 'Goal paused: Make the suite green' })
        expect(events.filter((event) => event.type === 'goal.updated').at(-1)).toMatchObject({
          payload: { goal: { status: 'paused' } },
        })
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('pauses without a turn, and answers /goal clear itself', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      const events: ProviderRuntimeEvent[] = []
      collectAdapterEvents(adapter, events)
      const input = providerTurnInput()
      try {
        await adapter.sendTurn({ ...input, messageText: '/goal Make the suite green' })
        await adapter.controlGoal({ action: 'pause', sessionId: input.sessionId })
        await settleRuntimeEvents()
        const goals = events.filter((event) => event.type === 'goal.updated')
        expect(goals.at(-1)).toMatchObject({ payload: { goal: { status: 'paused' } } })

        const clearTurn = {
          ...input,
          turnId: v.parse(turnIdSchema, 'goal-clear'),
          messageText: '/goal clear',
        }
        await adapter.sendTurn(clearTurn)
        await settleRuntimeEvents()
        const records = await readFakeCodexLog(spawnLogPath)
        expect(records.map((record) => record.event)).toContain('thread/goal/clear')
        expect(events.filter((event) => event.type === 'goal.updated').at(-1)).toMatchObject({
          payload: { goal: null },
        })
        expect(
          events.find((event) => event.type === 'assistant.delta' && event.turnId === 'goal-clear'),
        ).toMatchObject({ delta: 'Goal cleared.' })
        expect(
          events.filter(
            (event) => event.type === 'turn.completed' && event.turnId === 'goal-clear',
          ),
        ).toHaveLength(1)
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('keeps the Platform endpoint and session off list together on thread start and resume', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      const input = {
        ...providerTurnInput(),
        platformMcp: { token: 'grant-token', url: 'http://127.0.0.1:3301/mcp' },
        mcpOff: ['ghost', 'linear'],
      }
      try {
        await adapter.startRuntime(input)
        await adapter.applyMcpSessionOff({ off: ['linear'], sessionId: input.sessionId })
        const opened = (await readFakeCodexLog(spawnLogPath)).filter(
          (entry) => entry.event === 'thread/start' || entry.event === 'thread/resume',
        )
        expect(opened.map((entry) => entry.event)).toEqual(['thread/start', 'thread/resume'])
        for (const entry of opened) {
          expect(entry.params?.config).toEqual({
            'features.mcp_2026_07_28': true,
            'mcp_servers.platform.http_headers': { Authorization: 'Bearer grant-token' },
            'mcp_servers.platform.url': input.platformMcp.url,
            suppress_unstable_features_warning: true,
            'mcp_servers.linear.enabled': false,
          })
        }
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('opens a thread without the servers turned off for the session, and reopens it when the list changes', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      const input = providerTurnInput()
      try {
        await adapter.startRuntime({ ...input, mcpOff: ['ghost', 'linear'] })
        await adapter.applyMcpSessionOff({ off: [], sessionId: input.sessionId })

        const opened = (await readFakeCodexLog(spawnLogPath)).filter(
          (entry) => entry.event === 'thread/start' || entry.event === 'thread/resume',
        )
        expect(opened.map((entry) => [entry.event, entry.params?.config])).toEqual([
          // `ghost` is in no config: an `enabled` key alone would leave a half table.
          ['thread/start', { 'mcp_servers.linear.enabled': false }],
          ['thread/resume', undefined],
        ])
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('signs in outside a session: a pasted address reaches its own app-server loopback', async () => {
    await withFakeCodex(async ({ projectPath }) => {
      const adapter = new CodexProviderAdapter()
      const signIns = new McpSignInAttempts()
      try {
        const flow = await adapter.mcpConfig.signIn({ folder: projectPath, name: 'github' })
        const { attemptId, authorizationUrl } = signIns.start('github', flow)
        const redirect = new URL(new URL(authorizationUrl).searchParams.get('redirect_uri') ?? '')

        await expect(
          signIns.finish(
            attemptId ?? '',
            `http://example.test${redirect.pathname}?state=fake-state`,
          ),
        ).rejects.toMatchObject({ code: 'provider.MCP_SIGN_IN_ADDRESS_MISMATCH' })
        const finished = await signIns.finish(
          attemptId ?? '',
          `http://localhost:${redirect.port}/callback?code=abc&state=fake-state`,
        )

        expect(finished).toMatchObject({ name: 'github', state: 'succeeded' })
      } finally {
        signIns.cancelAll()
        await adapter.stopAll()
      }
    })
  })

  it('lists configured MCP servers with their files and writes through config/batchWrite', async () => {
    await withFakeCodex(async ({ projectPath, spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      const write = { folder: projectPath, scope: 'user' as const }
      try {
        const servers = await adapter.mcpConfig.list({ folder: projectPath })
        expect(servers.map((server) => [server.name, server.scope, server.file])).toEqual([
          ['linear', 'user', '/home/dev/.codex/config.toml'],
          ['github', 'user', '/home/dev/.codex/config.toml'],
          ['broken', null, '/repo/.codex/config.toml'],
        ])
        expect(JSON.stringify(servers)).not.toContain('Bearer')

        await adapter.mcpConfig.add({
          ...write,
          definition: {
            transport: 'http',
            url: 'https://docs.example.test/mcp',
            headers: { Authorization: 'Bearer docs' },
          },
          name: 'docs',
        })
        await expect(
          adapter.mcpConfig.add({
            ...write,
            definition: { transport: 'stdio', command: 'linear', args: [], env: {} },
            name: 'linear',
          }),
        ).rejects.toMatchObject({ code: 'provider.MCP_NAME_TAKEN' })
        await expect(
          adapter.mcpConfig.remove({ ...write, scope: 'project', name: 'broken' }),
        ).rejects.toMatchObject({ code: 'provider.MCP_SCOPE_UNSUPPORTED' })
        await adapter.mcpConfig.remove({ ...write, name: 'github' })
        expect(await adapter.mcpConfig.read({ ...write, name: 'linear' })).toEqual({
          transport: 'http',
          url: 'https://mcp.linear.app/mcp',
          headers: { Authorization: 'Bearer lin' },
        })

        const writes = (await readFakeCodexLog(spawnLogPath)).filter(
          (entry) => entry.event === 'config/batchWrite',
        )
        expect(writes.map((entry) => entry.params)).toEqual([
          {
            edits: [
              {
                keyPath: 'mcp_servers.docs',
                mergeStrategy: 'replace',
                value: {
                  url: 'https://docs.example.test/mcp',
                  http_headers: { Authorization: 'Bearer docs' },
                },
              },
            ],
            expectedVersion: 'v1',
            reloadUserConfig: true,
          },
          {
            edits: [{ keyPath: 'mcp_servers.github', mergeStrategy: 'replace', value: null }],
            expectedVersion: 'v1',
            reloadUserConfig: true,
          },
        ])
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('passes a turn’s output schema to turn/start', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      const outputSchema = { type: 'object', properties: { ok: { type: 'boolean' } } }
      try {
        await adapter.sendTurn({ ...providerTurnInput(), outputSchema })
        const records = await readFakeCodexLog(spawnLogPath)
        expect(records.find((record) => record.event === 'turn/start')?.params).toMatchObject({
          outputSchema,
        })
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('reads MCP server states and configured hooks from the live app-server', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      const input = providerTurnInput()
      try {
        expect(await adapter.mcpServers({ sessionId: input.sessionId })).toBeNull()
        await adapter.startRuntime(input)

        expect(await adapter.mcpServers({ sessionId: input.sessionId })).toEqual([
          {
            auth: 'signed-in',
            error: null,
            name: 'linear',
            origin: 'https://mcp.linear.app',
            source: 'user',
            status: 'connected',
            tools: ['list_issues'],
            transport: 'http',
          },
          {
            auth: 'signed-out',
            error: null,
            name: 'github',
            origin: null,
            source: 'user',
            status: 'needs-auth',
            tools: [],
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
        await adapter.reconnectMcpServer({ name: 'broken', sessionId: input.sessionId })
        expect(
          (await adapter.signInMcpServer({ name: 'github', sessionId: input.sessionId }))
            .authorizationUrl,
        ).toBe('https://auth.example.test/login')
        expect(await adapter.configuredHooks({ cwd: '/repo', sessionId: input.sessionId })).toEqual(
          {
            errors: ['one hook skipped'],
            hooks: [
              {
                enabled: true,
                eventName: 'preToolUse',
                handler: 'guard.sh',
                matcher: 'shell',
                sourcePath: '/repo/.codex/hooks.toml',
              },
              {
                enabled: true,
                eventName: 'preToolUse',
                handler: 'linear · check',
                matcher: null,
                sourcePath: '/repo/.codex/hooks.toml',
              },
            ],
          },
        )
        const records = await readFakeCodexLog(spawnLogPath)
        expect(records).toContainEqual({
          event: 'mcpServer/oauth/login',
          params: { name: 'github', threadId: 'provider-thread-1', timeoutSecs: 300 },
        })
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('refuses a fork point the source conversation no longer holds', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        try {
          const input = providerTurnInput()
          await expect(
            adapter.prepareFork({
              cwd: input.cwd,
              sessionId: input.sessionId,
              conversationId: 'source-conversation',
              providerTurnId: 'reverted-turn',
            }),
          ).rejects.toThrow('The fork point is not in the source conversation')
        } finally {
          await adapter.stopAll()
        }
      },
      { mode: 'fork' },
    )
  })

  it.each(['fork', 'fork-advanced'])(
    'keeps the captured native fork boundary when the source is %s',
    async (mode) => {
      await withFakeCodex(
        async ({ spawnLogPath }) => {
          const adapter = new CodexProviderAdapter()
          try {
            const input = providerTurnInput()
            const captured = await adapter.prepareFork({
              cwd: input.cwd,
              sessionId: input.sessionId,
              conversationId: 'source-thread',
              providerTurnId: 'source-turn-2',
            })
            const runtime = await adapter.startRuntime({
              ...providerTurnInput(),
              fork: captured,
            })
            const records = await readFakeCodexLog(spawnLogPath)
            expect(records).toContainEqual({
              event: 'thread/fork',
              params: expect.objectContaining({
                excludeTurns: true,
                lastTurnId: 'source-turn-2',
                threadId: 'source-thread',
              }),
            })
            expect(runtime.providerResumeCursor).toBe('forked-thread')
          } finally {
            await adapter.stopAll()
          }
        },
        { mode },
      )
    },
  )

  it('resumes using metadata even when Codex returns unfamiliar historical items', async () => {
    await withFakeCodex(async ({ spawnLogPath }) => {
      const adapter = new CodexProviderAdapter()
      try {
        await adapter.startRuntime({
          ...providerTurnInput(),
          providerResumeCursor: 'provider-thread-1',
        })
        await adapter.sendTurn(providerTurnInput())
        const records = await readFakeCodexLog(spawnLogPath)
        expect(records).toContainEqual({
          event: 'thread/resume',
          params: expect.objectContaining({ threadId: 'provider-thread-1', excludeTurns: true }),
        })
      } finally {
        await adapter.stopAll()
      }
    })
  })

  it('rejects resume metadata without a thread identity', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        try {
          await expect(
            adapter.startRuntime({
              ...providerTurnInput(),
              providerResumeCursor: 'provider-thread-1',
            }),
          ).rejects.toThrow('Invalid key: Expected "id"')
        } finally {
          await adapter.stopAll()
        }
      },
      { mode: 'malformed-thread-resume' },
    )
  })

  it('completes turns when unused raw notifications contain unfamiliar items', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const events: ProviderRuntimeEvent[] = []
        collectAdapterEvents(adapter, events)

        try {
          await adapter.sendTurn(providerTurnInput())
          expect(events).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ type: 'content.delta' }),
              expect.objectContaining({ type: 'turn.completed' }),
            ]),
          )
        } finally {
          await adapter.stopAll()
        }
      },
      { mode: 'unknown-raw-item' },
    )
  })

  it('keeps a ready native process with a silent terminal past the idle deadline and releases it after exit', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const fixture = await createOrchestrationFixture()
        process.env.PLATFORM_FAKE_CODEX_PROJECT = fixture.checkout
        const adapter = new CodexProviderAdapter()
        const registry = new ProviderAdapterRegistry({
          adapters: [adapter],
          services: { cwd: process.cwd() },
        })
        const directory = new ProviderSessionDirectory(fixture.database)
        const service = new ProviderService({
          adapterRegistry: registry,
          sessionDirectory: directory,
        })
        service.start()
        try {
          const registration = await fixture.register()
          assert(registration.result)
          await fixture.command({
            type: 'session.create',
            commandId: 'silent-create',
            sessionId: FIXTURE_SESSION_ID,
            title: 'Silent terminal',
            runtimeMode: 'full-access',
            modelSelection: providerTurnInput().modelSelection,
            worktreeTarget: { kind: 'current', worktreeId: registration.result.worktreeId },
          })
          await fixture.restart({ providerService: service })
          await fixture.startTurn()
          await fixture.engine.providerRuntimeIdle()
          const sessionId = v.parse(sessionIdSchema, FIXTURE_SESSION_ID)
          expect((await adapter.listActiveRuntimes())[0]?.status).toBe('ready')
          const pid = (await readFakeCodexLog(spawnLogPath)).find(
            (entry) => entry.event === 'spawn',
          )?.pid
          assert(pid)
          const marker = path.join(fixture.checkout, 'background-live')
          await writeFile(marker, '')
          const reaper = new ProviderSessionReaper({
            directory,
            now: () => Date.now() + 35 * 60 * 1000,
            stopRuntime: (input) => service.stopRuntime(input),
          })
          expect(await reaper.sweep()).toEqual([])
          expect(() => process.kill(pid, 0)).not.toThrow()
          await rm(marker)
          expect(await reaper.sweep()).toEqual([sessionId])
          expect(await adapter.hasRuntime({ sessionId })).toBe(false)
        } finally {
          await service.shutdown()
          await fixture.close()
        }
      },
      { mode: 'background-lifecycle' },
    )
  })

  it('preserves pending native child requests after parent completion', async () => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const input = providerTurnInput()
        try {
          await adapter.sendTurn(input)
          await settleRuntimeEvents()
          expect(await adapter.hasBackgroundWork({ sessionId: input.sessionId })).toBe(true)
          expect(
            (await readFakeCodexLog(spawnLogPath)).filter(
              (entry) => entry.event === 'thread/backgroundTerminals/list',
            ),
          ).toEqual([])
        } finally {
          await adapter.stopAll()
        }
      },
      { mode: 'child-input-response' },
    )
  })

  it.each([
    ['background-live', true, 1],
    ['background-paged', true, 2],
    ['background-completed', false, 1],
  ] as const)('checks scoped silent terminals over native RPC in %s', async (mode, live, pages) => {
    await withFakeCodex(
      async ({ spawnLogPath }) => {
        const adapter = new CodexProviderAdapter()
        const input = providerTurnInput()
        try {
          await adapter.startRuntime(input)
          expect(await adapter.hasBackgroundWork({ sessionId: input.sessionId })).toBe(live)
          const calls = (await readFakeCodexLog(spawnLogPath)).filter(
            (entry) => entry.event === 'thread/backgroundTerminals/list',
          )
          expect(calls).toHaveLength(pages)
          expect(calls.map((entry) => entry.params?.threadId)).toEqual(
            Array(pages).fill('provider-thread-1'),
          )
          if (pages === 2) expect(calls[1]?.params?.cursor).toBe('next')
        } finally {
          await adapter.stopAll()
        }
      },
      { mode },
    )
  })

  it.each(['background-unsupported', 'background-malformed'])(
    'rejects an uncertain silent terminal check in %s',
    async (mode) => {
      await withFakeCodex(
        async () => {
          const adapter = new CodexProviderAdapter()
          const input = providerTurnInput()
          try {
            await adapter.startRuntime(input)
            await expect(
              adapter.hasBackgroundWork({ sessionId: input.sessionId }),
            ).rejects.toThrow()
            expect(await adapter.hasRuntime({ sessionId: input.sessionId })).toBe(true)
          } finally {
            await adapter.stopAll()
          }
        },
        { mode },
      )
    },
  )

  it('rejects malformed app-server notifications with protocol errors', async () => {
    await withFakeCodex(
      async () => {
        const adapter = new CodexProviderAdapter()
        const input = providerTurnInput()

        await expect(adapter.sendTurn(input)).rejects.toThrow(
          'Codex app-server protocol error for item/agentMessage/delta notification',
        )
        await adapter.stopAll()
      },
      { mode: 'malformed-delta' },
    )
  })
})

async function withFakeCodex(
  run: (context: FakeCodexContext) => Promise<void>,
  options: { readonly mode?: string } = {},
) {
  const previousLock = fakeCodexLock
  let releaseLock: () => void = () => {}
  fakeCodexLock = new Promise<void>((resolve) => {
    releaseLock = resolve
  })
  await previousLock

  // Resolved through symlinks (`/var` -> `/private/var` on macOS) so a test can
  // compare `projectPath` against the working directory the child reports.
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), 'platform-fake-codex-')))
  const binaryPath = path.join(directory, 'codex')
  const projectPath = path.join(directory, 'project')
  const spawnLogPath = path.join(directory, 'spawns.log')
  const previousBinary = process.env.PLATFORM_CODEX_BINARY
  const previousMode = process.env.PLATFORM_FAKE_CODEX_MODE
  const previousProject = process.env.PLATFORM_FAKE_CODEX_PROJECT
  await writeFile(binaryPath, fakeCodexScript)
  await writeFile(spawnLogPath, '')
  await mkdir(projectPath)
  await chmod(binaryPath, 0o755)
  process.env.PLATFORM_CODEX_BINARY = binaryPath
  process.env.PLATFORM_FAKE_CODEX_PROJECT = projectPath
  process.env.PLATFORM_FAKE_CODEX_SPAWN_LOG = spawnLogPath
  if (options.mode) process.env.PLATFORM_FAKE_CODEX_MODE = options.mode

  try {
    await run({ projectPath, spawnLogPath })
  } finally {
    restoreCodexBinary(previousBinary)
    restoreFakeCodexMode(previousMode)
    if (previousProject === undefined) delete process.env.PLATFORM_FAKE_CODEX_PROJECT
    else process.env.PLATFORM_FAKE_CODEX_PROJECT = previousProject
    delete process.env.PLATFORM_FAKE_CODEX_SPAWN_LOG
    await rm(directory, { force: true, recursive: true })
    releaseLock()
  }
}

/** One line per fake app-server process, so a test can prove a session was reused. */
async function countFakeCodexSpawns(spawnLogPath: string) {
  const entries = await readFakeCodexLog(spawnLogPath)
  return entries.filter((entry) => entry.event === 'spawn').length
}

/** The one wide event the degraded skill read is allowed to produce. */
async function codexPipelineWarningEvent(logDir: string, action: string) {
  await flushObservability()
  const events: Record<string, unknown>[] = []
  for await (const event of readFsLogs({ dir: logDir })) {
    events.push(event as Record<string, unknown>)
  }

  return events.find((event) => event.action === action)
}

async function readFakeCodexLog(spawnLogPath: string) {
  const log = await readFile(spawnLogPath, 'utf8')
  return log
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as FakeCodexLogEntry)
}

async function waitForFakeCodexEvent(
  spawnLogPath: string,
  event: FakeCodexLogEntry['event'],
  count = 1,
) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const entries = await readFakeCodexLog(spawnLogPath)
    if (entries.filter((entry) => entry.event === event).length >= count) return

    await new Promise((resolve) => setTimeout(resolve, 2))
  }

  expect.unreachable(`Fake Codex never received ${event}.`)
}

function collectAdapterEvents(adapter: CodexProviderAdapter, events: ProviderRuntimeEvent[]) {
  adapter.subscribeEvents((event) => {
    events.push(event)
  })
}

function waitForAdapterEvent(
  adapter: CodexProviderAdapter,
  predicate: (event: ProviderRuntimeEvent) => boolean,
) {
  const settled = Promise.withResolvers<ProviderRuntimeEvent>()
  const unsubscribe = adapter.subscribeEvents((event) => {
    if (!predicate(event)) return
    unsubscribe()
    settled.resolve(event)
  })
  return settled.promise
}

function echoedModeParams(events: ProviderRuntimeEvent[]) {
  const echoes: EchoedModeParams[] = []
  for (const event of events) {
    if (event.type !== 'item.completed') continue
    if (event.payload.itemType !== 'assistant_message') continue
    echoes.push(JSON.parse(String(event.payload.detail)) as EchoedModeParams)
  }

  return echoes
}

async function waitForCodexEvent(
  events: readonly ProviderRuntimeEvent[],
  predicate: (event: ProviderRuntimeEvent) => boolean,
) {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    if (events.some(predicate)) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  expect(events.some(predicate)).toBe(true)
}

async function settleRuntimeEvents() {
  await Promise.resolve()
  await Promise.resolve()
}

function providerTurnInput(): ProviderTurnInput {
  const sessionId = v.parse(sessionIdSchema, 'ee84050b-1b17-5fe8-9f71-0983f1fceccc')
  const turnId = v.parse(turnIdSchema, 'turn-1')
  const modelSelection = {
    model: 'codex',
    providerInstanceId: DEFAULT_PROVIDER_INSTANCE_ID as ProviderInstanceId,
  }

  return {
    attachments: [],
    cwd: process.env.PLATFORM_FAKE_CODEX_PROJECT ?? process.cwd(),
    interactionMode: DEFAULT_INTERACTION_MODE,
    messageText: 'Say hello',
    modelSelection,
    providerInstanceId: DEFAULT_PROVIDER_INSTANCE_ID,
    runtimeMode: DEFAULT_RUNTIME_MODE,
    sessionId,
    runtimeEpoch: 'runtime-epoch',
    turnId,
  }
}

function restoreCodexBinary(previousBinary: string | undefined) {
  if (previousBinary === undefined) {
    delete process.env.PLATFORM_CODEX_BINARY
    return
  }

  process.env.PLATFORM_CODEX_BINARY = previousBinary
}

function restoreFakeCodexMode(previousMode: string | undefined) {
  if (previousMode === undefined) {
    delete process.env.PLATFORM_FAKE_CODEX_MODE
    return
  }

  process.env.PLATFORM_FAKE_CODEX_MODE = previousMode
}

function isDecidedApproval(activity: { kind: string; payload: unknown }) {
  if (activity.kind !== 'approval.resolved') return false

  return typeof (activity.payload as { decision?: unknown }).decision === 'string'
}

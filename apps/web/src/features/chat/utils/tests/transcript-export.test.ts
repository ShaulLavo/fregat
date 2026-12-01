import { transcriptMarkdown } from '@workspace/client-core/chat/transcript'
import { proposedPlanIdSchema, turnIdSchema } from '@workspace/contracts'
import * as v from 'valibot'
import {
  initializeTreeSitterMarkdown,
  parseTreeSitterMarkdown,
} from '@workspace/markdown/utils/tree-sitter-session'
import { appendTerminalContextsToPrompt } from '@workspace/client-core/chat/terminal-context'
import { toast } from 'sonner'

import { downloadSessionTranscript } from '@/features/chat/state/transcript-export'
import { sessionTranscriptKeys } from '@/features/chat/utils/query-keys'
import { queryClientFor } from '@/lib/environments/state/query-clients'
import {
  transcriptFilename,
  transcriptJson,
} from '@/features/chat/utils/timeline/transcript-export'
import {
  chatMessage,
  orchestrationSession,
  TEST_ENVIRONMENT_ID,
  TEST_SESSION_ID,
} from '../../../../../test/factories/chat'
import { scopeAddressEnvironment } from '../../../../../test/factories/address-environment'
import { createObservedInProcessClient } from '../../../../../test/client'
import { ingestProviderActivities } from '../../../../../test/factories/provider-activities'
import { expect, test } from '../../../../../test/fixtures'

const turnId = v.parse(turnIdSchema, 'turn-1')
const runtime = {
  createdAt: '2026-05-28T00:00:02.000Z',
  runtimeEpoch: 'epoch-1',
  sessionId: TEST_SESSION_ID,
  turnId,
}

async function fixtureTranscript(command = 'git status') {
  const activities = await ingestProviderActivities([
    {
      ...runtime,
      eventId: 'start',
      itemId: 'call-1',
      type: 'item.started',
      payload: {
        itemType: 'command_execution',
        title: 'Command run',
        status: 'inProgress',
        data: { type: 'tool_use', id: 'call-1', name: 'Bash', input: { command } },
      },
    },
    {
      ...runtime,
      eventId: 'complete',
      itemId: 'call-1',
      type: 'item.completed',
      payload: {
        itemType: 'command_execution',
        title: 'Command run',
        status: 'completed',
        data: { type: 'tool_result', tool_use_id: 'call-1', content: 'nothing to commit' },
      },
    },
  ])
  return {
    proposedPlans: [
      {
        createdAt: '2026-05-28T00:00:03.000Z',
        id: v.parse(proposedPlanIdSchema, 'plan-1'),
        planMarkdown: '# Ship it\n\n1. Commit',
        sessionId: TEST_SESSION_ID,
        turnId,
        updatedAt: '2026-05-28T00:00:03.000Z',
      },
      {
        createdAt: '2026-05-28T00:00:05.000Z',
        id: v.parse(proposedPlanIdSchema, 'plan-2'),
        planMarkdown: 'Review changes',
        sessionId: TEST_SESSION_ID,
        turnId,
        updatedAt: '2026-05-28T00:00:05.000Z',
      },
    ],
    session: orchestrationSession({
      activities,
      messages: [
        chatMessage({
          attachments: [
            {
              id: 'upload-1',
              mimeType: 'image/png',
              name: 'screen.png',
              sizeBytes: 10,
              type: 'image',
            },
          ],
          createdAt: '2026-05-28T00:00:01.000Z',
          id: chatMessage().id,
          role: 'user',
          text: 'Is the tree clean?',
          turnId,
        }),
        chatMessage({
          createdAt: '2026-05-28T00:00:06.000Z',
          role: 'system',
          text: 'Conversation resumed.',
          turnId,
        }),
        chatMessage({
          createdAt: '2026-05-28T00:00:04.000Z',
          role: 'assistant',
          text: 'Yes, **clean**.',
          turnId,
        }),
      ],
    }),
  }
}

test('markdown keeps messages and plans whole and each tool call as one line', async () => {
  const markdown = transcriptMarkdown(await fixtureTranscript())

  expect(markdown).toContain('## User\n\nIs the tree clean?\n\nAttachments: screen.png')
  expect(markdown).toContain('- Ran git: `git status`')
  expect(markdown).not.toContain('nothing to commit')
  expect(markdown).toContain('## Plan\n\n# Ship it\n\n1. Commit')
  expect(markdown).toContain('## Assistant\n\nYes, **clean**.')
  expect(markdown).toContain('## Plan\n\nReview changes\n\n## System\n\nConversation resumed.')
  expect(markdown.indexOf('## User')).toBeLessThan(markdown.indexOf('- Ran git'))
  expect(markdown.indexOf('- Ran git')).toBeLessThan(markdown.indexOf('## Plan'))
  expect(markdown.indexOf('## Plan')).toBeLessThan(markdown.indexOf('## Assistant'))
})

test('json carries the whole projection, tool output included', async () => {
  const transcript = await fixtureTranscript()
  const parsed = JSON.parse(transcriptJson(transcript))

  expect(parsed.session.messages).toHaveLength(3)
  expect(parsed.proposedPlans).toHaveLength(2)
  expect(parsed.session.activities).toHaveLength(transcript.session.activities.length)
  expect(JSON.stringify(parsed)).toContain('nothing to commit')
})

test('markdown exports the displayed prompt and citation links while JSON keeps the source', async () => {
  const transcript = await fixtureTranscript()
  const prompt = appendTerminalContextsToPrompt('Explain this error', [
    { source: 'shell', lineStart: 1, lineEnd: 1, text: 'attached terminal output' },
  ])
  const answer = 'See :codex-file-citation{path="src/app.ts" line_range_start="12"}.'
  transcript.session.messages = [
    chatMessage({ role: 'user', text: prompt }),
    chatMessage({ role: 'assistant', text: answer }),
  ]

  const markdown = transcriptMarkdown(transcript)
  expect(markdown).toContain('## User\n\nExplain this error')
  expect(markdown).toContain('See [app.ts](src/app.ts#L12).')
  expect(markdown).not.toContain('<terminal_context>')
  expect(markdown).not.toContain('attached terminal output')
  expect(
    JSON.parse(transcriptJson(transcript)).session.messages.map(
      (message: { text: string }) => message.text,
    ),
  ).toEqual([prompt, answer])
})

test.each(['echo `pwd`', "printf '``%s``' hi"])(
  'keeps the command %s in one Markdown code span',
  async (command) => {
    await initializeTreeSitterMarkdown()
    const nodes = parseTreeSitterMarkdown(transcriptMarkdown(await fixtureTranscript(command)))
      .filter((node) => node.type === 'list')
      .flatMap((list) => list.items)
      .flatMap((item) => item.children)
      .filter((node) => node.type === 'paragraph')
      .flatMap((paragraph) => paragraph.children)

    expect(nodes).toContainEqual(expect.objectContaining({ type: 'code', value: command }))
  },
)

test.each([
  ['Fix the gutter: part 2', 'markdown', 'fix-the-gutter-part-2.md'],
  ['???', 'json', 'session.json'],
] as const)('names %j as a %s file', (title, format, filename) => {
  expect(transcriptFilename(title, format)).toBe(filename)
})

test('cancelling a pending Web export aborts the request without showing an error', async ({
  server,
}) => {
  const started = Promise.withResolvers<Request>()
  const release = Promise.withResolvers<void>()
  const client = createObservedInProcessClient(server, async (request) => {
    if (new URL(request.url).pathname !== '/orchestration/session-transcript') return
    started.resolve(request)
    await release.promise
  })
  const restore = scopeAddressEnvironment(server.origin, TEST_ENVIRONMENT_ID, client)
  const ref = { environmentId: TEST_ENVIRONMENT_ID, sessionId: TEST_SESSION_ID }
  const history = toast.getHistory().length
  try {
    const download = downloadSessionTranscript(ref, 'markdown')
    const request = await started.promise
    await queryClientFor(server.origin).cancelQueries({
      queryKey: sessionTranscriptKeys.transcript(ref.environmentId, ref.sessionId),
    })
    expect(request.signal.aborted).toBe(true)
    await download
    expect(toast.getHistory()).toHaveLength(history)
  } finally {
    release.resolve()
    restore()
  }
})

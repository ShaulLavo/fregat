import { environmentIdSchema, projectIdSchema, sessionIdSchema } from '@workspace/contracts'
import * as v from 'valibot'

import {
  readSessionSelectionCache,
  writeSessionSelectionCache,
} from '@/features/workspace/state/cache'
import {
  activateRouteWorkspace,
  activeWorkspaceRootForEnvironment,
  readRouteMainChat,
  readRouteWorkspace,
  registerMainChatPersistence,
  resetRouteMainChat,
  restoreEnvironmentMainChat,
  selectRouteMainSession,
  startRouteMainDraft,
} from '@/lib/navigation/route-selection'
import { TEST_ENVIRONMENT_ID } from '../../../../test/factories/chat'
import { testScopedStorage } from '../../../../test/factories/scoped-storage'
import { expect, test } from '../../../../test/fixtures'

const otherEnvironmentId = v.parse(environmentIdSchema, '11111111-1111-4111-8111-111111111111')
const projectA = v.parse(projectIdSchema, '852f9abe-406f-5a75-a09c-18dbfa9fc7f2')
const projectB = v.parse(projectIdSchema, '2dc9c99b-2649-5eab-9e90-942464bb1db3')
const sessionA = v.parse(sessionIdSchema, '0cecbcf1-b3a4-5425-826e-9780b43b7832')
const sessionB = v.parse(sessionIdSchema, 'ea35feb3-d322-5206-93b3-fad28939a07d')

function registerTestPersistence() {
  registerMainChatPersistence(TEST_ENVIRONMENT_ID, {
    read: () => readSessionSelectionCache(testScopedStorage),
    write: (selection) => writeSessionSelectionCache(testScopedStorage, selection),
  })
}

test('a pick made in this session is not marked restored', () => {
  resetRouteMainChat()

  selectRouteMainSession(TEST_ENVIRONMENT_ID, projectA, sessionA)

  expect(readRouteMainChat().restored).toBe(false)
})

test('a session pick records both the project and the session', () => {
  resetRouteMainChat()

  selectRouteMainSession(TEST_ENVIRONMENT_ID, projectB, sessionB)

  expect(readRouteMainChat().selection).toEqual({
    kind: 'session',
    environmentId: TEST_ENVIRONMENT_ID,
    projectId: projectB,
    sessionId: sessionB,
  })
})

test('a new-session request creates a distinct draft in the requested project', () => {
  resetRouteMainChat()
  selectRouteMainSession(TEST_ENVIRONMENT_ID, projectA, sessionB)

  startRouteMainDraft(TEST_ENVIRONMENT_ID, projectB)

  const firstDraft = readRouteMainChat().selection
  expect(firstDraft).toEqual({
    kind: 'draft',
    environmentId: TEST_ENVIRONMENT_ID,
    projectId: projectB,
    draftId: expect.stringMatching(/\S/),
  })
  startRouteMainDraft(TEST_ENVIRONMENT_ID, projectB)
  const secondDraft = readRouteMainChat().selection
  expect(secondDraft).toEqual({
    kind: 'draft',
    environmentId: TEST_ENVIRONMENT_ID,
    projectId: projectB,
    draftId: expect.stringMatching(/\S/),
  })
  expect(secondDraft).not.toEqual(firstDraft)
})

test('main chat selection persists to scoped storage and restores marked restored', () => {
  registerTestPersistence()
  resetRouteMainChat()

  selectRouteMainSession(TEST_ENVIRONMENT_ID, projectA, sessionA)

  expect(readSessionSelectionCache(testScopedStorage)).toEqual({
    kind: 'session',
    environmentId: TEST_ENVIRONMENT_ID,
    projectId: projectA,
    sessionId: sessionA,
  })
  restoreEnvironmentMainChat(TEST_ENVIRONMENT_ID)
  expect(readRouteMainChat().selection).toEqual({
    kind: 'session',
    environmentId: TEST_ENVIRONMENT_ID,
    projectId: projectA,
    sessionId: sessionA,
  })
  expect(readRouteMainChat().restored).toBe(true)
})

test('a draft keeps its identity through persistence and restore', () => {
  registerTestPersistence()
  resetRouteMainChat()

  startRouteMainDraft(TEST_ENVIRONMENT_ID, projectA)
  const draft = readRouteMainChat().selection
  expect(readSessionSelectionCache(testScopedStorage)).toEqual(draft)

  restoreEnvironmentMainChat(TEST_ENVIRONMENT_ID)
  expect(readRouteMainChat().selection).toEqual(draft)
  expect(readRouteMainChat().restored).toBe(true)
})

test('a cold profile restores to the auto pick', () => {
  registerTestPersistence()
  resetRouteMainChat()

  restoreEnvironmentMainChat(TEST_ENVIRONMENT_ID)

  expect(readRouteMainChat().selection).toEqual({ kind: 'auto' })
  expect(readRouteMainChat().restored).toBe(false)
})

test('active workspace claim isolates two environments sharing the same local path', () => {
  const previous = readRouteWorkspace()
  try {
    activateRouteWorkspace(TEST_ENVIRONMENT_ID, 'shared-repo')
    expect(activeWorkspaceRootForEnvironment(readRouteWorkspace(), TEST_ENVIRONMENT_ID)).toBe(
      'shared-repo',
    )
    expect(activeWorkspaceRootForEnvironment(readRouteWorkspace(), otherEnvironmentId)).toBeNull()

    activateRouteWorkspace(otherEnvironmentId, 'shared-repo')
    expect(activeWorkspaceRootForEnvironment(readRouteWorkspace(), TEST_ENVIRONMENT_ID)).toBeNull()
    expect(activeWorkspaceRootForEnvironment(readRouteWorkspace(), otherEnvironmentId)).toBe(
      'shared-repo',
    )
  } finally {
    activateRouteWorkspace(previous.environmentId, previous.workspaceRoot)
  }
})

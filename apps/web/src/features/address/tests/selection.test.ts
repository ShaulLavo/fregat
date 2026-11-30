import { editorTabRecordsForWorkbenchPanels } from '@/lib/workbench-layout/panels'
import { filesystemPath } from '@/lib/documents/utils/identity'
import {
  testNullableTabContent,
  testTabContents,
  testTabContent,
} from '../../../../test/factories/document-targets'
import {
  testWorkspaceAddress,
  testWorkspaceToken,
} from '../../../../test/factories/workspace-address'
import { formatAddress, parseAddress } from '@workspace/client-core/address/grammar'
import { addressedWorkspaceCache, panelsForAddress } from '@/features/address/utils/cache'
import { addressFromSnapshot, emptyAddressSnapshot } from '@/features/address/utils/snapshot'
import {
  activeEditorContentForWorkbenchPanels,
  createDefaultWorkbenchPanels,
  openEditorContentInWorkbenchPanels,
} from '@/lib/workbench-layout/panels'
import { emptyWorkspaceSlice } from '@/lib/workbench-layout/workspace'
import { emptyWorkspaceState } from '@/features/workspace/state/cache'

import { expect, test } from '../../../../test/fixtures'
import {
  groupBranch,
  groupLeaf,
  groupTab,
  groupTree,
} from '../../../../test/factories/editor-groups'
import { activeEditorTab, allEditorGroups } from '@/lib/documents/utils/groups'

const ROOT = '/repo'
const SESSION = 't/99dc0669-0262-4f92-a8d2-85ff6baea075'
const PATHS = [`${ROOT}/a.ts`, 'settings:', `search-buffer:${encodeURIComponent(ROOT)}`]
function cachedWorkspace() {
  const panels = testTabContents(PATHS).reduce(
    openEditorContentInWorkbenchPanels,
    createDefaultWorkbenchPanels(),
  )
  return {
    ...emptyWorkspaceState(),
    rootFolder: {
      birthtimeMs: 0,
      mtimeMs: 0,
      name: 'repo',
      path: filesystemPath(ROOT),
      size: 0,
      type: 'directory' as const,
      version: '',
      workspaceAddress: testWorkspaceAddress(ROOT),
    },
    workspaceOrder: [ROOT],
    workspaces: { [ROOT]: { ...emptyWorkspaceSlice(), workbenchPanels: panels } },
  }
}

test.each(PATHS)('chat restores %s before any effects regardless of the last tab', (path) => {
  const address = addressFromSnapshot({
    ...emptyAddressSnapshot(),
    rootPath: ROOT,
    workspaceAddress: testWorkspaceAddress(ROOT),
    mode: 'chat',
    sessionToken: SESSION,
    activeTabContent: testNullableTabContent(path),
    editorTabContents: testTabContents(PATHS),
  })
  const parsed = parseAddress(formatAddress(address))
  const restored = addressedWorkspaceCache(cachedWorkspace(), parsed).workspaces[ROOT]
    .workbenchPanels

  expect(parsed.document).toBe(SESSION)
  expect(parsed.tabs).toEqual(['f/a.ts', 'settings', 's'])
  expect(activeEditorContentForWorkbenchPanels(restored)).toEqual(testNullableTabContent(path))
  expect(editorTabRecordsForWorkbenchPanels(restored).map((tab) => tab.content)).toEqual(
    testTabContents(PATHS),
  )
})

test.each(PATHS)('workbench restores %s through the same document pipeline', (path) => {
  const address = addressFromSnapshot({
    ...emptyAddressSnapshot(),
    rootPath: ROOT,
    workspaceAddress: testWorkspaceAddress(ROOT),
    mode: 'workbench',
    activeTabContent: testNullableTabContent(path),
    editorTabContents: testTabContents(PATHS),
  })
  const restored = addressedWorkspaceCache(cachedWorkspace(), parseAddress(formatAddress(address)))

  expect(address.editor).toBeNull()
  expect(activeEditorContentForWorkbenchPanels(restored.workspaces[ROOT].workbenchPanels)).toEqual(
    testNullableTabContent(path),
  )
})

test('a tab collection without a selection preserves the cached active tab', () => {
  const address = parseAddress(
    `/~${testWorkspaceToken('/repo')}/chat/${SESSION}?tabs=s~settings~f/a.ts~f/new.ts`,
  )
  const restored = addressedWorkspaceCache(cachedWorkspace(), address).workspaces[ROOT]
    .workbenchPanels
  expect(editorTabRecordsForWorkbenchPanels(restored).map((tab) => tab.content)).toContainEqual(
    testTabContent(`${ROOT}/new.ts`),
  )
  expect(activeEditorContentForWorkbenchPanels(restored)).toEqual(
    testNullableTabContent(`search-buffer:${encodeURIComponent(ROOT)}`),
  )
})

test.each(['a', 'b'])(
  'boot selects %s without copying URL tab hints across cached groups',
  (file) => {
    const copy = groupTab('copy-a', `${ROOT}/a.ts`)
    const original = groupTab('original-a', `${ROOT}/a.ts`)
    const other = groupTab('original-b', `${ROOT}/b.ts`)
    const panels = {
      ...createDefaultWorkbenchPanels(),
      editorGroups: groupTree(
        groupBranch('split', 'horizontal', [
          { node: groupLeaf('left', [copy]), size: 50 },
          { node: groupLeaf('right', [other, original]), size: 50 },
        ]),
        'left',
      ),
    }
    const address = parseAddress(
      `/~${testWorkspaceToken(ROOT)}/workbench/f/${file}.ts?tabs=f/a.ts~f/b.ts`,
    )
    const restored = panelsForAddress(panels, ROOT, address)

    expect(allEditorGroups(restored.editorGroups).map((group) => group.tabs)).toEqual([
      [copy],
      [other, original],
    ])
    expect(activeEditorTab(restored.editorGroups)?.id).toBe(file === 'a' ? copy.id : other.id)
  },
)

test('a settings category does not select a background settings tab', () => {
  const address = parseAddress(
    `/~${testWorkspaceToken('/repo')}/chat/${SESSION}?tabs=f/a.ts~settings~s&editor=f/a.ts&settings=providers`,
  )
  const restored = addressedWorkspaceCache(cachedWorkspace(), address).workspaces[ROOT]
    .workbenchPanels
  expect(activeEditorContentForWorkbenchPanels(restored)).toEqual(
    testNullableTabContent(`${ROOT}/a.ts`),
  )
})

test('boot restores the addressed file by cached ID even when its readable name changed', () => {
  const address = parseAddress(
    `/~${testWorkspaceToken(ROOT, 'old.checkout.name')}/workbench/f/new.ts`,
  )
  const restored = addressedWorkspaceCache(cachedWorkspace(), address)
  expect(activeEditorContentForWorkbenchPanels(restored.workspaces[ROOT].workbenchPanels)).toEqual(
    testNullableTabContent(`${ROOT}/new.ts`),
  )
})

test('boot never applies another checkout ID to a cached root with the same basename', () => {
  const cached = cachedWorkspace()
  const address = parseAddress(`/~${testWorkspaceToken('/forks/repo')}/workbench/f/new.ts`)

  expect(addressedWorkspaceCache(cached, address)).toBe(cached)
})

test('folderless settings retains its document, tab and category in the address', () => {
  const address = addressFromSnapshot({
    ...emptyAddressSnapshot(),
    mode: 'workbench',
    activeTabContent: testNullableTabContent('settings:'),
    editorTabContents: testTabContents(['settings:']),
    settingsCategory: 'providers',
  })

  expect(parseAddress(formatAddress(address))).toMatchObject({
    workspace: '-',
    mode: 'workbench',
    document: 'settings',
    tabs: ['settings'],
    settings: 'providers',
  })
})

test('folderless settings is selected by the synchronous boot panel merge', () => {
  const address = parseAddress('/~-/workbench/settings?tabs=settings&settings=providers')
  const panels = panelsForAddress(createDefaultWorkbenchPanels(), null, address)
  expect(editorTabRecordsForWorkbenchPanels(panels).map((tab) => tab.content)).toEqual(
    testTabContents(['settings:']),
  )
  expect(activeEditorContentForWorkbenchPanels(panels)).toEqual(testNullableTabContent('settings:'))
})

test.each(PATHS)('chat selection %s survives omission of an oversized tab collection', (path) => {
  const address = addressFromSnapshot({
    ...emptyAddressSnapshot(),
    rootPath: ROOT,
    workspaceAddress: testWorkspaceAddress(ROOT),
    mode: 'chat',
    sessionToken: SESSION,
    activeTabContent: testNullableTabContent(path),
    editorTabContents: testTabContents(
      PATHS.concat(
        Array.from({ length: 20 }, (_, index) => `${ROOT}/${'nested/'.repeat(15)}${index}.ts`),
      ),
    ),
  })
  const restored = addressedWorkspaceCache(cachedWorkspace(), parseAddress(formatAddress(address)))

  expect(address.tabs).toBeNull()
  expect(address.document).toBe(SESSION)
  expect(activeEditorContentForWorkbenchPanels(restored.workspaces[ROOT].workbenchPanels)).toEqual(
    testNullableTabContent(path),
  )
})

test('legacy checkpoint URL entry preserves valid cached sibling IDs and panel metadata', () => {
  const live = groupTab('held-live', `${ROOT}/live.ts`)
  const history = groupTab('held-history', `history:${encodeURIComponent(`${ROOT}/history.ts`)}`)
  const panels = {
    ...createDefaultWorkbenchPanels(),
    editorGroups: groupTree(groupLeaf('held-group', [live, history]), 'held-group'),
  }
  const legacy = 'k/f0000000-0000-4000-8000-000000000001/0..1/src/old.ts'
  const address = parseAddress(
    `/~${testWorkspaceToken(ROOT)}/workbench/f/live.ts?tabs=f/live.ts~${legacy}~h/history.ts&side=git`,
  )
  const restored = panelsForAddress(panels, ROOT, address)
  expect(editorTabRecordsForWorkbenchPanels(restored)).toEqual([live, history])
  expect(activeEditorTab(restored.editorGroups)?.id).toBe(live.id)
  expect(restored.gitHistory).toBe(panels.gitHistory)
  expect(restored.terminalTabs).toBe(panels.terminalTabs)
  expect(restored.activeSidebarTab).toBe('git')
})

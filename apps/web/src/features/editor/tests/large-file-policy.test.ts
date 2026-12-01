import { expect, test } from '../../../../test/fixtures'
import {
  documentFeatureTier,
  MI_CODE_UNITS,
} from '@/features/editor/utils/document/large-file-policy'
import { editorPreparedDocumentTags } from '@/features/editor/state/document/prepared-document'

test('analysis and minimap have independent inclusive UTF-16 bounds', () => {
  expect(documentFeatureTier(20 * MI_CODE_UNITS, 20, 50)).toBe(3)
  expect(documentFeatureTier(20 * MI_CODE_UNITS + 1, 20, 50)).toBe(2)
  expect(documentFeatureTier(50 * MI_CODE_UNITS, 20, 50)).toBe(2)
  expect(documentFeatureTier(50 * MI_CODE_UNITS + 1, 20, 50)).toBe(0)
  expect(documentFeatureTier('😀'.length, 1 / MI_CODE_UNITS, 2 / MI_CODE_UNITS)).toBe(2)
  expect(documentFeatureTier(2, 3 / MI_CODE_UNITS, 1 / MI_CODE_UNITS)).toBe(1)
})

test('document configuration tags reflect analysis eligibility above the live budget', () => {
  const environment = {
    appliedThemeContentHash: null,
    appliedThemeId: null,
    selectedThemeId: 'dark',
    syntaxHighlightingEnabled: true,
  }
  const normal = editorPreparedDocumentTags('a.ts', environment, true)
  const limited = editorPreparedDocumentTags('a.ts', environment, false)
  expect(limited.documentConfigurationTag).not.toEqual(normal.documentConfigurationTag)
  expect(limited.documentConfigurationTag).toEqual([
    'platform-editor',
    'typescript',
    'disabled',
    false,
  ])
})

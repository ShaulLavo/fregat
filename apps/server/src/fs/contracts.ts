import {
  entryTypeSchema as entryTypeQueryValueSchema,
  workspaceSearchMatchSchema as sharedSearchMatchSchema,
} from '@workspace/contracts'
import {
  WORKSPACE_SEARCH_LIMIT_MAX,
  workspaceAddressIdSchema,
  workspaceSearchGlobPatterns,
  type WorkspaceResourcePrecondition,
} from '@workspace/contracts'
import * as v from 'valibot'

export const pathSchema = v.pipe(v.string(), v.maxLength(4096))
const depthQueryValueSchema = integerQueryValueSchema('1', 10)
const limitQueryValueSchema = integerQueryValueSchema('50', WORKSPACE_SEARCH_LIMIT_MAX)
const recentLimitQueryValueSchema = integerQueryValueSchema('20', 50)

export const booleanQueryValueSchema = v.pipe(
  v.union([v.literal('true'), v.literal('false'), v.literal('1'), v.literal('0')]),
  v.transform((value) => value === 'true' || value === '1'),
)
const matchModeQueryValueSchema = v.union([
  v.literal('literal'),
  v.literal('regex'),
  v.literal('fuzzy'),
])
const globQueryValueSchema = v.pipe(
  v.union([v.string(), v.array(v.string())]),
  v.transform((value) => workspaceSearchGlobPatterns(value)),
)

export const treeEntrySchema = v.object({
  canonicalPath: v.optional(pathSchema),
  name: v.string(),
  path: pathSchema,
  type: entryTypeQueryValueSchema,
  targetType: v.optional(entryTypeQueryValueSchema),
  size: v.number(),
  mtimeMs: v.number(),
  birthtimeMs: v.number(),
  version: v.string(),
})

export const pathQuerySchema = v.object({
  path: v.optional(pathSchema, ''),
})

export const localPathQuerySchema = v.object({
  path: pathSchema,
  directoryUri: v.optional(pathSchema),
})

export const languageCensusQuerySchema = v.object({
  root: v.optional(pathSchema, ''),
})

export const readSessionParamsSchema = v.object({ id: v.pipe(v.string(), v.uuid()) })
const rangeOffsetSchema = v.pipe(v.string(), v.toNumber(), v.safeInteger(), v.minValue(0))
export const readRangeQuerySchema = v.object({ start: rangeOffsetSchema, end: rangeOffsetSchema })

export const readQuerySchema = v.object({
  path: v.optional(pathSchema, ''),
  acceptTextOnly: v.optional(booleanQueryValueSchema),
})

/** A preview's budget: at most 1 MiB of a file's head. */
const HEAD_MAX_BYTES = 1024 * 1024

export const headQuerySchema = v.object({
  path: pathSchema,
  maxBytes: integerQueryValueSchema('65536', HEAD_MAX_BYTES),
})

export const treeQuerySchema = v.object({
  path: v.optional(pathSchema, ''),
  depth: v.optional(depthQueryValueSchema, '1'),
  entryType: v.optional(entryTypeQueryValueSchema),
})

export const searchQuerySchema = v.object({
  path: v.optional(pathSchema, ''),
  query: v.string(),
  limit: v.optional(limitQueryValueSchema, '50'),
  capture: v.optional(booleanQueryValueSchema, 'false'),
  caseSensitive: v.optional(booleanQueryValueSchema, 'false'),
  excludeGlobs: v.optional(globQueryValueSchema),
  fileLimit: v.optional(limitQueryValueSchema),
  includeContent: v.optional(booleanQueryValueSchema, 'false'),
  includeGlobs: v.optional(globQueryValueSchema),
  includeNames: v.optional(booleanQueryValueSchema, 'true'),
  entryType: v.optional(entryTypeQueryValueSchema),
  matchMode: v.optional(matchModeQueryValueSchema, 'literal'),
  maxDepth: v.optional(depthQueryValueSchema),
  streamNameMatchesEarly: v.optional(booleanQueryValueSchema, 'true'),
  useWorkspaceIndex: v.optional(booleanQueryValueSchema, 'true'),
  wholeWord: v.optional(booleanQueryValueSchema, 'false'),
})

const workspaceSearchProviderSourceSchema = v.union([
  v.literal('fallback'),
  v.literal('fd'),
  v.literal('index'),
  v.literal('rg'),
])
const workspaceSearchIndexReadinessSchema = v.union([
  v.literal('cold'),
  v.literal('building'),
  v.literal('ready'),
  v.literal('stale'),
  v.literal('failed'),
  v.literal('off'),
])
const workspaceSearchIndexFallbackReasonSchema = v.union([
  v.literal('building'),
  v.literal('cold'),
  v.literal('disabled'),
  v.literal('failed'),
  v.literal('off'),
  v.literal('regex-name-query'),
  v.literal('root-mismatch'),
  v.literal('stale'),
])

export const workspaceSearchMatchSchema = v.object({
  ...sharedSearchMatchSchema.entries,
  path: pathSchema,
})

const workspaceSearchProviderMeasurementSchema = v.object({
  durationMs: v.number(),
  firstResultMs: v.optional(v.number()),
  resultCount: v.number(),
  source: workspaceSearchProviderSourceSchema,
  statCallCount: v.number(),
  statDurationMs: v.number(),
})

const workspaceSearchStatPathCountSchema = v.object({
  count: v.number(),
  durationMs: v.number(),
  path: pathSchema,
})

const workspaceSearchIndexMeasurementSchema = v.object({
  fallbackReason: v.optional(workspaceSearchIndexFallbackReasonSchema),
  pendingCreatedPathCount: v.number(),
  readiness: v.optional(workspaceSearchIndexReadinessSchema),
  staleEntryCount: v.number(),
  used: v.boolean(),
})

const workspaceSearchMeasurementSchema = v.object({
  durationMs: v.number(),
  firstResultMs: v.optional(v.number()),
  providerSources: v.array(workspaceSearchProviderSourceSchema),
  providers: v.array(workspaceSearchProviderMeasurementSchema),
  repeatedStatPathCount: v.number(),
  statCallCount: v.number(),
  statDurationMs: v.number(),
  statPathCount: v.number(),
  topStatPaths: v.array(workspaceSearchStatPathCountSchema),
  workspaceIndex: v.optional(workspaceSearchIndexMeasurementSchema),
})

const workspaceSearchDoneEventSchema = v.object({
  count: v.number(),
  measurement: v.optional(workspaceSearchMeasurementSchema),
  path: pathSchema,
  query: v.string(),
  truncated: v.boolean(),
  type: v.literal('done'),
})

export const workspaceSearchEventSchema = v.variant('type', [
  v.object({
    match: workspaceSearchMatchSchema,
    type: v.literal('match'),
  }),
  workspaceSearchDoneEventSchema,
  v.object({
    code: v.string(),
    message: v.string(),
    type: v.literal('error'),
  }),
])

export const eventsQuerySchema = v.object({
  scope: v.optional(v.picklist(['project', 'files']), 'project'),
  files: v.optional(v.union([pathSchema, v.pipe(v.array(pathSchema), v.readonly())])),
  path: v.optional(pathSchema),
  paths: v.optional(v.union([v.string(), v.array(pathSchema)])),
})

export const recentsQuerySchema = v.object({
  limit: v.optional(recentLimitQueryValueSchema, '20'),
  showHidden: booleanQueryValueSchema,
})

export const recordRecentBodySchema = v.object({
  path: pathSchema,
})

export const openWorkspaceRootBodySchema = v.object({ path: pathSchema })

export const registerWorkspaceAddressBodySchema = v.object({ path: pathSchema })
export const lookupWorkspaceAddressesBodySchema = v.object({
  paths: v.pipe(v.array(pathSchema), v.maxLength(1024), v.readonly()),
})
export const workspaceAddressParamsSchema = v.object({ id: workspaceAddressIdSchema })

export const writeQuerySchema = v.object({
  path: pathSchema,
  baseVersion: v.optional(v.string()),
  expectedMtimeMs: v.optional(v.pipe(v.string(), v.toNumber(), v.finite())),
  origin: v.optional(v.string()),
  writeId: v.optional(v.string()),
})

export const createFileBodySchema = v.object({
  path: pathSchema,
  content: v.optional(v.string()),
  overwrite: v.optional(v.boolean()),
  origin: v.optional(v.string()),
  writeId: v.optional(v.string()),
})

export const createFolderBodySchema = v.object({
  path: pathSchema,
  recursive: v.optional(v.boolean()),
})

export const renameBodySchema = v.object({
  from: pathSchema,
  to: pathSchema,
  overwrite: v.optional(v.boolean()),
})

export const copyBodySchema = v.object({
  from: pathSchema,
  to: pathSchema,
  overwrite: v.optional(v.boolean()),
  recursive: v.optional(v.boolean()),
})

export const deleteBodySchema = v.object({
  path: pathSchema,
  recursive: v.optional(v.boolean()),
})

const MAX_BATCH_EDIT_OPERATIONS = 512

const batchEditWriteIdSchema = v.pipe(v.string(), v.nonEmpty(), v.maxLength(128))
const batchEditIndexSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(0))
const batchEditRelativePathSchema = v.pipe(
  pathSchema,
  v.nonEmpty(),
  v.check(isBatchEditRelativePath, 'Batch edit paths must be normalized relative paths'),
)
const batchEditWorkspaceSchema = v.pipe(
  pathSchema,
  v.check(isBatchEditWorkspace, 'Batch edit workspace must be a normalized relative path'),
)
const batchEditSnapshotPreconditionSchema = v.strictObject({
  kind: v.literal('snapshot'),
  mtimeMs: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0))),
  version: v.pipe(v.string(), v.nonEmpty()),
})
const batchEditMissingPreconditionSchema = v.strictObject({
  kind: v.literal('missing'),
})
const batchEditPresentPreconditionSchema = v.strictObject({
  empty: v.optional(v.boolean()),
  kind: v.literal('present'),
  type: v.union([v.literal('directory'), v.literal('file')]),
})
const batchEditPriorPreconditionSchema = v.strictObject({
  kind: v.literal('prior'),
  operationIndex: batchEditIndexSchema,
})
const batchEditContentPreconditionSchema = v.union([
  batchEditSnapshotPreconditionSchema,
  batchEditPriorPreconditionSchema,
])
const batchEditExistingPreconditionSchema = v.union([
  batchEditPresentPreconditionSchema,
  batchEditSnapshotPreconditionSchema,
  batchEditPriorPreconditionSchema,
])
const batchEditPreconditionSchema = v.union([
  batchEditMissingPreconditionSchema,
  batchEditPresentPreconditionSchema,
  batchEditSnapshotPreconditionSchema,
  batchEditPriorPreconditionSchema,
])
const batchEditCopyDestinationSchema = v.union([
  batchEditMissingPreconditionSchema,
  batchEditPriorPreconditionSchema,
])
const batchEditWriteOperationSchema = v.strictObject({
  expected: batchEditContentPreconditionSchema,
  index: batchEditIndexSchema,
  kind: v.literal('write'),
  path: batchEditRelativePathSchema,
  text: v.string(),
})
const batchEditCreateOperationSchema = v.strictObject({
  content: v.optional(v.string()),
  destination: batchEditPreconditionSchema,
  folder: v.optional(v.boolean()),
  ignoreIfExists: v.boolean(),
  index: batchEditIndexSchema,
  kind: v.literal('create'),
  overwrite: v.boolean(),
  path: batchEditRelativePathSchema,
})
const batchEditRenameOperationSchema = v.strictObject({
  destination: batchEditPreconditionSchema,
  ignoreIfExists: v.boolean(),
  index: batchEditIndexSchema,
  kind: v.literal('rename'),
  newPath: batchEditRelativePathSchema,
  oldPath: batchEditRelativePathSchema,
  overwrite: v.boolean(),
  source: batchEditExistingPreconditionSchema,
})
const batchEditCopyOperationSchema = v.strictObject({
  destination: batchEditCopyDestinationSchema,
  index: batchEditIndexSchema,
  kind: v.literal('copy'),
  newPath: batchEditRelativePathSchema,
  oldPath: batchEditRelativePathSchema,
  recursive: v.optional(v.boolean()),
  source: batchEditExistingPreconditionSchema,
})
const batchEditDeleteOperationSchema = v.strictObject({
  expected: batchEditPreconditionSchema,
  ignoreIfNotExists: v.boolean(),
  index: batchEditIndexSchema,
  kind: v.literal('delete'),
  path: batchEditRelativePathSchema,
  recursive: v.boolean(),
})

export const batchEditOperationSchema = v.variant('kind', [
  batchEditWriteOperationSchema,
  batchEditCreateOperationSchema,
  batchEditRenameOperationSchema,
  batchEditCopyOperationSchema,
  batchEditDeleteOperationSchema,
])

export const batchEditBodySchema = v.strictObject({
  operations: v.pipe(
    v.array(batchEditOperationSchema),
    v.minLength(1),
    v.maxLength(MAX_BATCH_EDIT_OPERATIONS),
    v.check(
      (operations) => hasValidBatchEditOperationOrder(operations),
      'Batch edit operation order is invalid',
    ),
    v.readonly(),
  ),
  workspace: batchEditWorkspaceSchema,
  writeId: batchEditWriteIdSchema,
})

export type WriteBody = v.InferOutput<typeof writeQuerySchema> & { content: string | Uint8Array }
export type OpenWorkspaceRootBody = v.InferOutput<typeof openWorkspaceRootBodySchema>
export type CreateFileBody = v.InferOutput<typeof createFileBodySchema>
export type CreateFolderBody = v.InferOutput<typeof createFolderBodySchema>
export type RenameBody = v.InferOutput<typeof renameBodySchema>
export type CopyBody = v.InferOutput<typeof copyBodySchema>
export type DeleteBody = v.InferOutput<typeof deleteBodySchema>
export type RecentsQuery = v.InferOutput<typeof recentsQuerySchema>
export type BatchEditBody = v.InferOutput<typeof batchEditBodySchema>

export type { EntryTypeFilter, TreeEntry, WatchServerMessage } from '@workspace/contracts'

function integerQueryValueSchema(defaultValue: string, max: number) {
  return v.pipe(
    v.string(),
    v.toNumber(),
    v.integer(),
    v.minValue(1),
    v.toMaxValue(max),
    v.transform((value) => value || Number(defaultValue)),
  )
}

function isBatchEditRelativePath(input: string) {
  if (input.includes('\\')) return false
  if (input.includes('\0')) return false
  if (input.startsWith('/')) return false
  if (/^[a-zA-Z]:/u.test(input)) return false
  if (input === '.' || input === '..') return false
  if (input.startsWith('../')) return false

  return input
    .split('/')
    .every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function isBatchEditWorkspace(input: string) {
  if (input === '') return true

  return isBatchEditRelativePath(input)
}

function hasValidBatchEditOperationOrder(
  operations: readonly v.InferOutput<typeof batchEditOperationSchema>[],
) {
  const currentGeneration = new Map<string, number>()
  let previousIndex = -1

  for (const operation of operations) {
    if (operation.index <= previousIndex) return false
    if (!operationPreconditionsAreValid(operation, currentGeneration)) return false

    previousIndex = operation.index
    recordOperationGeneration(operation, currentGeneration)
  }

  return true
}

function operationPreconditionsAreValid(
  operation: v.InferOutput<typeof batchEditOperationSchema>,
  currentGeneration: ReadonlyMap<string, number>,
) {
  if (operation.kind === 'write') {
    return preconditionIsValid(
      operation.expected,
      operation.path,
      operation.index,
      currentGeneration,
    )
  }
  if (operation.kind === 'create') {
    return preconditionIsValid(
      operation.destination,
      operation.path,
      operation.index,
      currentGeneration,
    )
  }
  if (operation.kind === 'delete') {
    return preconditionIsValid(
      operation.expected,
      operation.path,
      operation.index,
      currentGeneration,
    )
  }
  if (operation.kind === 'copy' && operation.oldPath === operation.newPath) return false

  if (
    !preconditionIsValid(operation.source, operation.oldPath, operation.index, currentGeneration)
  ) {
    return false
  }

  return preconditionIsValid(
    operation.destination,
    operation.newPath,
    operation.index,
    currentGeneration,
  )
}

function preconditionIsValid(
  precondition: WorkspaceResourcePrecondition,
  path: string,
  operationIndex: number,
  currentGeneration: ReadonlyMap<string, number>,
) {
  const generation = currentGeneration.get(path)
  if (precondition.kind !== 'prior') return generation === undefined
  if (precondition.operationIndex >= operationIndex) return false

  return generation === precondition.operationIndex
}

function recordOperationGeneration(
  operation: v.InferOutput<typeof batchEditOperationSchema>,
  currentGeneration: Map<string, number>,
) {
  if (operation.kind === 'rename' || operation.kind === 'copy') {
    currentGeneration.set(operation.oldPath, operation.index)
    currentGeneration.set(operation.newPath, operation.index)
    return
  }

  currentGeneration.set(operation.path, operation.index)
}

import { isString } from '@workspace/utils/objects'
import { isJsonObject, type JsonObject, type JsonValue } from '@workspace/utils/json'
import { createInternalError } from '../../../observability/structured-errors'
import upstreamManifest from './upstream/manifest.json'

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Pinned by `upstream/manifest.json`; bump it with `codex-protocol:update`, never by hand. */
export const CODEX_PROTOCOL_UPSTREAM_REF = upstreamManifest.ref
export const CODEX_PROTOCOL_UPSTREAM_SOURCE = upstreamManifest.source

const ROOT_DIR = fileURLToPath(new URL('.', import.meta.url))
const GENERATED_DIR = path.join(ROOT_DIR, 'generated')
/**
 * Vendored copies of the upstream files this generator reads, so `codex-protocol:check`
 * regenerates offline and fails the same way on every runner. `codex-protocol:update` is
 * the only thing that fetches them.
 */
export const UPSTREAM_DIR = path.join(ROOT_DIR, 'upstream')
export const CLIENT_REQUEST_UPSTREAM_PATH = 'schema/typescript/ClientRequest.ts.txt'
export const SERVER_NOTIFICATION_UPSTREAM_PATH = 'schema/typescript/ServerNotification.ts.txt'

/**
 * Codex adds enum members (reasoning efforts, plan types, item kinds) in
 * releases that ship faster than this pinned schema is regenerated. With a
 * closed `v.picklist` a single unknown member fails the whole payload — the
 * `max` and `ultra` efforts emptied the entire model list. Multi-member string
 * enums are therefore open: known members keep their literal types for
 * autocomplete and narrowing, unknown members pass through as plain strings and
 * are left for the caller to ignore. Single-member enums stay `v.literal` so
 * union discriminators keep discriminating.
 */
const OPEN_ENUM_HELPER_SOURCE = `function openEnum<const TOptions extends readonly string[]>(options: TOptions) {
  return v.union([
    v.picklist(options),
    // \`string & {}\` keeps the known members in autocomplete while accepting new ones.
    v.pipe(v.string(), v.transform((value): TOptions[number] | (string & {}) => value)),
  ])
}`

const CLIENT_REQUEST_METHODS = [
  'initialize',
  'account/read',
  'account/rateLimits/read',
  'account/rateLimitResetCredit/consume',
  'model/list',
  'thread/start',
  'thread/resume',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
  'thread/read',
  'thread/list',
  'thread/revert',
  'thread/fork',
  'thread/compact/start',
  'thread/goal/set',
  'thread/goal/get',
  'thread/goal/clear',
  'skills/list',
  'hooks/list',
  'mcpServerStatus/list',
  'mcpServer/oauth/login',
  'config/mcpServer/reload',
  'config/read',
  'config/batchWrite',
] as const

/**
 * Requests whose method map entry names no params type. Their response type is
 * not derivable from the method name, so it is named here.
 */
const PARAMETERLESS_REQUEST_RESPONSES: Partial<Record<ClientRequestMethod, string>> = {
  'config/mcpServer/reload': 'McpServerRefreshResponse',
}
/** Requests whose response type is not their params type renamed. */
const NAMED_REQUEST_RESPONSES: Partial<Record<ClientRequestMethod, string>> = {
  'config/batchWrite': 'ConfigWriteResponse',
}
const NO_PARAMS_SCHEMA_NAME = 'NoParams'

const SERVER_NOTIFICATION_METHODS = [
  'thread/started',
  'thread/status/changed',
  'thread/archived',
  'thread/unarchived',
  'thread/closed',
  'thread/reverted',
  'skills/changed',
  'thread/name/updated',
  'thread/goal/updated',
  'thread/goal/cleared',
  'thread/tokenUsage/updated',
  'turn/started',
  'hook/started',
  'item/agentMessage/delta',
  'turn/completed',
  'hook/completed',
  'turn/diff/updated',
  'turn/plan/updated',
  'item/started',
  'item/autoApprovalReview/started',
  'item/autoApprovalReview/completed',
  'item/completed',
  'rawResponseItem/completed',
  'item/plan/delta',
  'command/exec/outputDelta',
  'item/commandExecution/outputDelta',
  'item/commandExecution/terminalInteraction',
  'item/fileChange/outputDelta',
  'item/fileChange/patchUpdated',
  'serverRequest/resolved',
  'item/mcpToolCall/progress',
  'mcpServer/oauthLogin/completed',
  'mcpServer/startupStatus/updated',
  'account/updated',
  'account/rateLimits/updated',
  'app/list/updated',
  'externalAgentConfig/import/completed',
  'fs/changed',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/summaryPartAdded',
  'item/reasoning/textDelta',
  'thread/compacted',
  'model/rerouted',
  'warning',
  'deprecationNotice',
  'configWarning',
  'thread/realtime/started',
  'thread/realtime/itemAdded',
  'thread/realtime/transcript/delta',
  'thread/realtime/transcript/done',
  'thread/realtime/outputAudio/delta',
  'thread/realtime/sdp',
  'thread/realtime/error',
  'thread/realtime/closed',
  'windows/worldWritableWarning',
  'windowsSandbox/setupCompleted',
  'account/login/completed',
  'error',
] as const

type ClientRequestMethod = (typeof CLIENT_REQUEST_METHODS)[number]
type ServerNotificationMethod = (typeof SERVER_NOTIFICATION_METHODS)[number]
type ProtocolNamespace = 'v1' | 'v2'

type MethodEntry = {
  readonly method: string
  readonly paramsType?: string
  /** `params?: X | undefined` upstream: the request may omit its params. */
  readonly paramsOptional?: boolean
}

export type ProtocolSchemaFile = {
  readonly namespace: ProtocolNamespace
  readonly schemaName: string
  readonly typeName: string
}

export type CodexProtocolMethodMaps = {
  readonly clientRequests: readonly MethodEntry[]
  readonly serverNotifications: readonly MethodEntry[]
}

export type GeneratedFile = {
  readonly path: string
  readonly text: string
}

type RenderContext = {
  readonly definitionNames: ReadonlyMap<string, string>
  readonly shared?: SchemaRegistry
}

export async function generateCodexProtocolFiles(): Promise<GeneratedFile[]> {
  const methodMaps = await readUpstreamMethodMaps()
  const schemaFiles = schemaFilesForMethodMaps(methodMaps)
  const documents = await Promise.all(
    schemaFiles.map(async (file) => ({
      document: await readUpstreamSchemaFile(file),
      file,
    })),
  )

  const schemas = renderSchemaModule(documents)
  return formatGeneratedFiles([
    {
      path: path.join(GENERATED_DIR, 'schema.gen.ts'),
      text: schemas.text,
    },
    {
      path: path.join(GENERATED_DIR, 'meta.gen.ts'),
      text: renderMetaModule(methodMaps, schemas.schemaNames),
    },
  ])
}

export async function writeCodexProtocolFiles(input: { check: boolean }) {
  const files = await generateCodexProtocolFiles()
  if (input.check) {
    await assertGeneratedFilesCurrent(files)
    return
  }

  await mkdir(GENERATED_DIR, { recursive: true })
  for (const file of files) {
    await writeFile(file.path, file.text)
  }
}

export function renderValibotExpressionForTest(schema: JsonObject) {
  return renderSchemaExpression(schema, { definitionNames: new Map() })
}

async function assertGeneratedFilesCurrent(files: readonly GeneratedFile[]) {
  for (const file of files) {
    const current = await readFile(file.path, 'utf8').catch(() => null)
    if (current === file.text) continue

    throw createInternalError(`Generated Codex protocol file is stale: ${file.path}`)
  }
}

async function formatGeneratedFiles(files: readonly GeneratedFile[]) {
  return Promise.all(
    files.map(async (file) => ({
      ...file,
      text: await formatGeneratedText(file.path, file.text),
    })),
  )
}

async function formatGeneratedText(filePath: string, text: string) {
  const result = await runFormatter(filePath, text)
  if (result.code === 0) return result.stdout

  throw createInternalError(`oxfmt failed for ${filePath}: ${result.stderr}`)
}

function runFormatter(filePath: string, text: string) {
  return new Promise<{ code: number | null; stderr: string; stdout: string }>((resolve, reject) => {
    const child = spawn('bun', ['oxfmt', '--stdin-filepath', filePath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stderr: Buffer[] = []
    const stdout: Buffer[] = []

    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
    child.on('error', reject)
    child.on('close', (code) =>
      resolve({
        code,
        stderr: Buffer.concat(stderr).toString('utf8'),
        stdout: Buffer.concat(stdout).toString('utf8'),
      }),
    )
    child.stdin.end(text)
  })
}

async function readUpstreamMethodMaps() {
  const [clientRequestRaw, serverNotificationRaw] = await Promise.all([
    readUpstreamFile(CLIENT_REQUEST_UPSTREAM_PATH),
    readUpstreamFile(SERVER_NOTIFICATION_UPSTREAM_PATH),
  ])
  return parseCodexProtocolMethodMaps(clientRequestRaw, serverNotificationRaw)
}

/** Shared by the check/generate path (vendored text) and `update.ts` (freshly downloaded text). */
export function parseCodexProtocolMethodMaps(
  clientRequestRaw: string,
  serverNotificationRaw: string,
): CodexProtocolMethodMaps {
  const clientRequests = parseRequestEntries(clientRequestRaw).filter((entry) =>
    isClientRequestMethod(entry.method),
  )
  const serverNotifications = parseNotificationEntries(serverNotificationRaw).filter((entry) =>
    isServerNotificationMethod(entry.method),
  )

  assertMethodsPresent(CLIENT_REQUEST_METHODS, clientRequests, 'client request')
  assertMethodsPresent(SERVER_NOTIFICATION_METHODS, serverNotifications, 'server notification')

  return { clientRequests, serverNotifications }
}

export function schemaFilesForMethodMaps(methodMaps: CodexProtocolMethodMaps) {
  const files = new Map<string, ProtocolSchemaFile>()
  for (const entry of methodMaps.clientRequests) {
    if (!isParameterless(entry))
      addSchemaFile(files, schemaFileForMethodType(entry.method, requestParamsType(entry)))
    addSchemaFile(files, schemaFileForMethodType(entry.method, responseTypeName(entry)))
  }
  for (const entry of methodMaps.serverNotifications) {
    addSchemaFile(files, schemaFileForMethodType(entry.method, requiredType(entry)))
  }

  const typeFiles = [...files.values()]
  typeFiles.sort((left, right) => left.typeName.localeCompare(right.typeName))
  return typeFiles
}

function addSchemaFile(files: Map<string, ProtocolSchemaFile>, file: ProtocolSchemaFile) {
  files.set(`${file.namespace}/${file.schemaName}`, file)
}

function schemaFileForMethodType(method: string, schemaName: string): ProtocolSchemaFile {
  const namespace = method === 'initialize' ? 'v1' : 'v2'
  const typeName = `${namespace.toUpperCase()}${schemaName}`
  return { namespace, schemaName, typeName }
}

async function readUpstreamSchemaFile(file: ProtocolSchemaFile) {
  const relativePath = schemaFileUpstreamPath(file)
  return asJsonObject(JSON.parse(await readUpstreamFile(relativePath)), relativePath)
}

/** The path a vendored file has under `upstream/`, one to one with its path upstream. */
export function schemaFileUpstreamPath(file: ProtocolSchemaFile) {
  return `schema/json/${file.namespace}/${file.schemaName}.json`
}

/**
 * Builds the raw.githubusercontent.com URL a vendored path was downloaded from, for
 * `update.ts`. `.txt` is a local-only suffix (see `UPSTREAM_DIR`) so a TypeScript file
 * vendored here is not picked up by the type checker or linter.
 */
export function upstreamRawUrl(ref: string, relativeUpstreamPath: string) {
  const upstreamPath = relativeUpstreamPath.endsWith('.txt')
    ? relativeUpstreamPath.slice(0, -'.txt'.length)
    : relativeUpstreamPath
  return `https://raw.githubusercontent.com/openai/codex/${ref}/codex-rs/app-server-protocol/${upstreamPath}`
}

async function readUpstreamFile(relativePath: string) {
  const filePath = path.join(UPSTREAM_DIR, relativePath)
  return readFile(filePath, 'utf8').catch((error: unknown) => {
    throw createInternalError(
      `Missing vendored Codex protocol input: ${relativePath}. Run \`bun run --cwd apps/server codex-protocol:update\` to refresh apps/server/src/provider/adapters/codex-protocol/upstream.`,
      error,
    )
  })
}

function parseRequestEntries(fileContents: string): readonly MethodEntry[] {
  const entryPattern = /\{\s*"method":\s*"([^"]+)",\s*id:\s*RequestId,\s*params(\?)?:\s*([^,}]+)/g
  const entries: MethodEntry[] = []
  let match: RegExpExecArray | null
  while ((match = entryPattern.exec(fileContents)) !== null) {
    entries.push(requestEntry(match[1] ?? '', match[3]?.trim() ?? '', match[2] === '?'))
  }

  return entries
}

function requestEntry(method: string, paramsType: string, optional: boolean): MethodEntry {
  const type = paramsType.replace(/\s*\|\s*undefined$/, '')
  if (!optional || type === 'undefined') return { method, paramsType: type }

  return { method, paramsType: type, paramsOptional: true }
}

function parseNotificationEntries(fileContents: string): readonly MethodEntry[] {
  const entryPattern = /\{\s*"method":\s*"([^"]+)"(?:,\s*"params":\s*([^ }]+))?\s*\}/g
  const entries: MethodEntry[] = []
  let match: RegExpExecArray | null
  while ((match = entryPattern.exec(fileContents)) !== null) {
    const paramsType = match[2]?.trim()
    entries.push({ method: match[1] ?? '', ...(paramsType ? { paramsType } : {}) })
  }

  return entries
}

function isParameterless(entry: MethodEntry) {
  return !entry.paramsType || entry.paramsType === 'undefined'
}

function requestParamsType(entry: MethodEntry) {
  if (isParameterless(entry)) return NO_PARAMS_SCHEMA_NAME
  // Upstream publishes optional params as a `Nullable<Type>` schema file.
  if (entry.paramsOptional) return `Nullable${requiredType(entry)}`

  return requiredType(entry)
}

function responseTypeName(entry: MethodEntry) {
  if (isParameterless(entry)) {
    const responseType = isClientRequestMethod(entry.method)
      ? PARAMETERLESS_REQUEST_RESPONSES[entry.method]
      : undefined
    if (responseType) return responseType

    throw createInternalError(
      `Codex protocol entry has no params and no named response: ${entry.method}`,
    )
  }
  const named = isClientRequestMethod(entry.method)
    ? NAMED_REQUEST_RESPONSES[entry.method]
    : undefined
  if (named) return named

  const paramsType = requiredType(entry)
  if (paramsType.endsWith('Params')) return `${paramsType.slice(0, -'Params'.length)}Response`

  return `${toPascalCaseMethod(entry.method)}Response`
}

function requiredType(entry: MethodEntry) {
  if (entry.paramsType && entry.paramsType !== 'undefined') return entry.paramsType

  throw createInternalError(`Codex protocol entry is missing params type: ${entry.method}`)
}

function assertMethodsPresent(
  expected: readonly string[],
  entries: readonly MethodEntry[],
  label: string,
) {
  const actual = new Set(entries.map((entry) => entry.method))
  for (const method of expected) {
    if (actual.has(method)) continue

    throw createInternalError(`Pinned Codex protocol is missing ${label} method: ${method}`)
  }
}

function isClientRequestMethod(method: string): method is ClientRequestMethod {
  return (CLIENT_REQUEST_METHODS as readonly string[]).includes(method)
}

function isServerNotificationMethod(method: string): method is ServerNotificationMethod {
  return (SERVER_NOTIFICATION_METHODS as readonly string[]).includes(method)
}

export function renderSchemaModule(
  documents: readonly { readonly document: JsonObject; readonly file: ProtocolSchemaFile }[],
) {
  const registry = new Map<string, string>()
  const sections: string[] = []
  const names = new Set<string>()
  const objects: SharedObject[] = []
  const schemaNames = new Map<string, string>()
  for (const { document, file } of documents) {
    const canonical = renderSchemaFile(file, document, { registry, sections, names, objects })
    schemaNames.set(file.typeName, canonical)
  }
  const noParams = schemaFileForMethodType('', NO_PARAMS_SCHEMA_NAME)
  const noParamsCanonical = internSchema(NO_PARAMS_SCHEMA_NAME, 'v.undefined()', {
    registry,
    sections,
    names,
    objects,
  })
  sections.push(
    `export type ${noParams.typeName} = v.InferOutput<typeof ${schemaConstName(noParamsCanonical)}>`,
    '',
  )
  schemaNames.set(noParams.typeName, noParamsCanonical)
  const text = generatedPrelude()
    .concat(["import * as v from 'valibot'", '', OPEN_ENUM_HELPER_SOURCE, ''], sections, [''])
    .join('\n')
  return { text, schemaNames }
}

type SchemaRegistry = {
  readonly registry: Map<string, string>
  readonly sections: string[]
  readonly names: Set<string>
  readonly objects: SharedObject[]
}

function renderSchemaFile(file: ProtocolSchemaFile, document: JsonObject, shared: SchemaRegistry) {
  const definitions = objectField(document, 'definitions')
  const definitionNames = new Map<string, string>()
  const context = { definitionNames, shared }

  for (const name of orderedDefinitionNames(definitions)) {
    const expression = renderSchemaExpression(objectField(definitions, name), context, name)
    const canonical = internSchema(name, expression, shared)
    definitionNames.set(name, canonical)
  }
  const expression = renderSchemaExpression(document, context, file.schemaName)
  const canonical = internSchema(file.schemaName, expression, shared)
  shared.sections.push(
    `export type ${file.typeName} = v.InferOutput<typeof ${schemaConstName(canonical)}>`,
    '',
  )
  return canonical
}

function internSchema(name: string, expression: string, shared: SchemaRegistry) {
  const existing = shared.registry.get(expression)
  if (existing) return existing

  const baseName = name.startsWith('Codex')
    ? sanitizeIdentifier(name)
    : `Codex${sanitizeIdentifier(name)}`
  let typeName = baseName
  let suffix = 2
  while (shared.names.has(typeName)) typeName = `${baseName}${suffix++}`
  shared.names.add(typeName)
  shared.registry.set(expression, typeName)
  shared.registry.set(schemaConstName(typeName), typeName)
  shared.sections.push(renderNamedExpression(typeName, expression))
  return typeName
}

function renderNamedExpression(typeName: string, expression: string) {
  const schemaConst = schemaConstName(typeName)
  return [
    `export const ${schemaConst} = ${expression}`,
    `export type ${typeName} = v.InferOutput<typeof ${schemaConst}>`,
    '',
  ].join('\n')
}

function orderedDefinitionNames(definitions: JsonObject) {
  const names = Object.keys(definitions).toSorted()
  const ordered: string[] = []
  const permanent = new Set<string>()
  const temporary = new Set<string>()

  for (const name of names) {
    visitDefinition(name, { definitions, names: new Set(names), ordered, permanent, temporary })
  }

  return ordered
}

function visitDefinition(
  name: string,
  input: {
    readonly definitions: JsonObject
    readonly names: ReadonlySet<string>
    readonly ordered: string[]
    readonly permanent: Set<string>
    readonly temporary: Set<string>
  },
) {
  if (input.permanent.has(name)) return
  if (input.temporary.has(name))
    throw createInternalError(`Cyclic Codex protocol definition: ${name}`)

  input.temporary.add(name)
  for (const dependency of localReferences(objectField(input.definitions, name))) {
    if (dependency === name) continue
    if (!input.names.has(dependency)) continue

    visitDefinition(dependency, input)
  }
  input.temporary.delete(name)
  input.permanent.add(name)
  input.ordered.push(name)
}

function localReferences(schema: JsonValue) {
  const references: string[] = []
  collectLocalReferences(schema, references)
  return references
}

function collectLocalReferences(schema: JsonValue, references: string[]) {
  if (Array.isArray(schema)) {
    for (const item of schema) collectLocalReferences(item, references)
    return
  }
  if (!isJsonObject(schema)) return

  const ref = stringField(schema, '$ref')
  if (ref?.startsWith('#/definitions/')) references.push(ref.slice('#/definitions/'.length))
  for (const value of Object.values(schema)) collectLocalReferences(value, references)
}

function renderSchemaExpression(schema: JsonObject, context: RenderContext, name?: string): string {
  const ref = stringField(schema, '$ref')
  if (ref) return renderRef(ref, context)

  const allOf = arrayField(schema, 'allOf')
  if (allOf.length === 1 && isJsonObject(allOf[0])) return renderSchemaExpression(allOf[0], context)
  if (allOf.length > 1) return renderUnion(allOf, context)

  if ('const' in schema) return renderLiteral(schema.const)

  const enumValues = arrayField(schema, 'enum')
  if (enumValues.length > 0) return renderEnum(enumValues)

  const oneOf = arrayField(schema, 'oneOf')
  if (oneOf.length > 0) return renderUnion(withSharedProperties(schema, oneOf), context)

  const anyOf = arrayField(schema, 'anyOf')
  if (anyOf.length > 0) return renderUnion(withSharedProperties(schema, anyOf), context)

  return renderSchemaByType(schema, context, name)
}

/**
 * A schema can carry its own `properties` beside a `oneOf` (a tagged union whose
 * members share fields). Each member gets those fields too, or the union would
 * type only the tag.
 */
function withSharedProperties(schema: JsonObject, variants: readonly JsonValue[]) {
  const properties = objectField(schema, 'properties')
  if (Object.keys(properties).length === 0) return variants

  const required = stringArrayField(schema, 'required')
  return variants.map((variant) => {
    if (!isJsonObject(variant) || variant.type !== 'object') return variant

    // The member keeps the name its own fields give it.
    return {
      ...variant,
      title: objectSchemaName(variant),
      properties: { ...properties, ...objectField(variant, 'properties') },
      required: required.concat(stringArrayField(variant, 'required')),
    }
  })
}

function renderSchemaByType(schema: JsonObject, context: RenderContext, name?: string): string {
  const rawType = schema.type
  if (Array.isArray(rawType))
    return renderUnion(
      rawType.map((type) => ({ ...schema, type })),
      context,
    )
  if (rawType === 'object') return renderObjectSchema(schema, context, name)
  if (rawType === 'array') return `v.array(${renderArrayItemSchema(schema, context)})`
  if (rawType === 'string') return 'v.string()'
  if (rawType === 'integer') return renderNumberSchema(schema, true)
  if (rawType === 'number') return renderNumberSchema(schema, false)
  if (rawType === 'boolean') return 'v.boolean()'
  if (rawType === 'null') return 'v.null()'
  if ('properties' in schema || 'additionalProperties' in schema) {
    return renderObjectSchema(schema, context, name)
  }

  return 'v.unknown()'
}

function renderUnion(values: readonly JsonValue[], context: RenderContext): string {
  const expressions = values
    .filter(isJsonObject)
    .map((value) => renderSchemaExpression(value, context))
    .filter((value, index, array) => array.indexOf(value) === index)
  if (expressions.length === 0) return 'v.unknown()'
  if (expressions.length === 1) return expressions[0] ?? 'v.unknown()'

  const literals = expressions.map(stringLiteralOfExpression)
  if (literals.every(isString)) return renderOpenEnum(literals)

  return `v.union([${expressions.join(', ')}])`
}

/**
 * `oneOf` lists of documented `const`s and plain `enum` arrays are the same
 * closed set once rendered, so both go through the open-enum helper.
 */
function stringLiteralOfExpression(expression: string) {
  const match = /^v\.literal\((".*")\)$/.exec(expression)
  if (!match?.[1]) return null

  const value: unknown = JSON.parse(match[1])
  return typeof value === 'string' ? value : null
}

function renderOpenEnum(values: readonly string[]) {
  return `openEnum(${JSON.stringify(values)})`
}

type SharedObject = {
  readonly typeName: string
  readonly entries: ReadonlyMap<string, string>
}

function renderObjectSchema(schema: JsonObject, context: RenderContext, name?: string): string {
  const properties = objectField(schema, 'properties')
  const required = new Set(stringArrayField(schema, 'required'))
  const entries = new Map(
    Object.entries(properties).map(([key, value]) => [
      key,
      renderObjectEntry(key, value, required.has(key), context),
    ]),
  )
  const additionalProperties = schema.additionalProperties
  const entriesSource = `{${[...entries.values()].join(', ')}}`

  if (isJsonObject(additionalProperties)) {
    const rest = renderSchemaExpression(additionalProperties, context)
    if (entries.size > 0) return `v.objectWithRest(${entriesSource}, ${rest})`

    return `v.record(v.string(), ${rest})`
  }

  const expression = `v.looseObject(${entriesSource})`
  if (!context.shared || entries.size === 0) return expression

  const existing = context.shared.registry.get(expression)
  if (existing) return schemaConstName(existing)

  const sharedSource = renderSharedObjectEntries(entries, context.shared.objects)
  const typeName = internSchema(
    name ?? objectSchemaName(schema),
    `v.looseObject(${sharedSource})`,
    context.shared,
  )
  context.shared.registry.set(expression, typeName)
  context.shared.objects.push({ typeName, entries })
  return schemaConstName(typeName)
}

function objectSchemaName(schema: JsonObject) {
  const title = stringField(schema, 'title')
  if (title) return title

  const properties = objectField(schema, 'properties')
  const discriminator = objectField(properties, 'type')
  const kind = stringField(discriminator, 'const') ?? stringArrayField(discriminator, 'enum')[0]
  if (kind) return `${toPascalCaseMethod(kind)}Object`

  return `${Object.keys(properties).map(toPascalCaseMethod).join('')}Object`
}

function renderSharedObjectEntries(
  entries: ReadonlyMap<string, string>,
  objects: readonly SharedObject[],
) {
  const candidates = objects
    .map((object) => ({
      object,
      keys: [...entries.keys()].filter((key) => object.entries.get(key) === entries.get(key)),
    }))
    .toSorted((left, right) => right.keys.length - left.keys.length)
  const best = candidates[0]
  if (!best || best.keys.length < 3) return `{${[...entries.values()].join(', ')}}`

  const shared = new Set(best.keys)
  const remaining = [...entries].filter(([key]) => !shared.has(key)).map(([, entry]) => entry)
  const picked = `...v.pick(${schemaConstName(best.object.typeName)}, ${JSON.stringify(best.keys)}).entries`
  return `{${[picked].concat(remaining).join(', ')}}`
}

function renderObjectEntry(
  key: string,
  schema: JsonValue,
  required: boolean,
  context: RenderContext,
) {
  const expression = isJsonObject(schema) ? renderSchemaExpression(schema, context) : 'v.unknown()'
  return `${JSON.stringify(key)}: ${required ? expression : `v.optional(${expression})`}`
}

function renderArrayItemSchema(schema: JsonObject, context: RenderContext) {
  const items = schema.items
  if (!isJsonObject(items)) return 'v.unknown()'

  return renderSchemaExpression(items, context)
}

function renderNumberSchema(schema: JsonObject, integer: boolean) {
  const actions = integer ? ['v.number()', 'v.integer()'] : ['v.number()']
  if (typeof schema.minimum === 'number') actions.push(`v.minValue(${schema.minimum})`)
  if (actions.length === 1) return actions[0] ?? 'v.number()'

  return `v.pipe(${actions.join(', ')})`
}

function renderEnum(values: readonly JsonValue[]) {
  if (values.length === 1) return renderLiteral(values[0])
  if (values.every(isString)) return renderOpenEnum(values)
  if (values.every(isPicklistValue)) return `v.picklist(${JSON.stringify(values)})`

  return `v.union([${values.map(renderLiteral).join(', ')}])`
}

function renderLiteral(value: JsonValue | undefined) {
  if (value === null) return 'v.null()'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return `v.literal(${JSON.stringify(value)})`
  }

  return 'v.unknown()'
}

function renderRef(ref: string, context: RenderContext) {
  const prefix = '#/definitions/'
  if (!ref.startsWith(prefix)) throw createInternalError(`Unsupported Codex protocol ref: ${ref}`)

  const name = ref.slice(prefix.length)
  const typeName = context.definitionNames.get(name)
  if (!typeName) throw createInternalError(`Unknown Codex protocol ref: ${ref}`)

  return schemaConstName(typeName)
}

function renderMetaModule(
  methodMaps: {
    readonly clientRequests: readonly MethodEntry[]
    readonly serverNotifications: readonly MethodEntry[]
  },
  schemaNames: ReadonlyMap<string, string>,
) {
  return generatedPrelude()
    .concat([
      "import * as v from 'valibot'",
      "import * as CodexSchema from './schema.gen'",
      '',
      renderMethodConstants('CODEX_CLIENT_REQUEST_METHODS', methodMaps.clientRequests),
      renderMethodConstants('CODEX_SERVER_NOTIFICATION_METHODS', methodMaps.serverNotifications),
      'export type CodexClientRequestMethod = keyof typeof CODEX_CLIENT_REQUEST_METHODS',
      'export type CodexServerNotificationMethod = keyof typeof CODEX_SERVER_NOTIFICATION_METHODS',
      '',
      renderMethodTypeInterface(
        'CodexClientRequestParamsByMethod',
        methodMaps.clientRequests,
        (entry) =>
          `CodexSchema.${schemaFileForMethodType(entry.method, requestParamsType(entry)).typeName}${entry.paramsOptional ? ' | undefined' : ''}`,
      ),
      renderMethodTypeInterface(
        'CodexClientRequestResultByMethod',
        methodMaps.clientRequests,
        (entry) =>
          `CodexSchema.${schemaFileForMethodType(entry.method, responseTypeName(entry)).typeName}`,
      ),
      renderMethodTypeInterface(
        'CodexServerNotificationParamsByMethod',
        methodMaps.serverNotifications,
        (entry) =>
          `CodexSchema.${schemaFileForMethodType(entry.method, requiredType(entry)).typeName}`,
      ),
      renderSchemaMap(
        'CODEX_CLIENT_REQUEST_PARAMS',
        methodMaps.clientRequests,
        (entry) => schemaFileForMethodType(entry.method, requestParamsType(entry)).typeName,
        schemaNames,
        (entry) => entry.paramsOptional === true,
      ),
      renderSchemaMap(
        'CODEX_CLIENT_REQUEST_RESULTS',
        methodMaps.clientRequests,
        (entry) => schemaFileForMethodType(entry.method, responseTypeName(entry)).typeName,
        schemaNames,
      ),
      renderSchemaMap(
        'CODEX_SERVER_NOTIFICATION_PARAMS',
        methodMaps.serverNotifications,
        (entry) => schemaFileForMethodType(entry.method, requiredType(entry)).typeName,
        schemaNames,
      ),
    ])
    .join('\n')
}

function renderMethodConstants(constantName: string, entries: readonly MethodEntry[]) {
  return [`export const ${constantName} = {`]
    .concat(
      entries.map((entry) => `  ${JSON.stringify(entry.method)}: ${JSON.stringify(entry.method)},`),
      ['} as const', ''],
    )
    .join('\n')
}

function renderMethodTypeInterface(
  interfaceName: string,
  entries: readonly MethodEntry[],
  typeName: (entry: MethodEntry) => string,
) {
  return [`export interface ${interfaceName} {`]
    .concat(
      entries.map((entry) => `  readonly ${JSON.stringify(entry.method)}: ${typeName(entry)}`),
      ['}', ''],
    )
    .join('\n')
}

function renderSchemaMap(
  constantName: string,
  entries: readonly MethodEntry[],
  typeName: (entry: MethodEntry) => string,
  schemaNames: ReadonlyMap<string, string>,
  optional: (entry: MethodEntry) => boolean = () => false,
) {
  return [`export const ${constantName} = {`]
    .concat(
      entries.map((entry) => {
        const schema = `CodexSchema.${schemaConstName(requiredSchemaName(typeName(entry), schemaNames))}`
        return `  ${JSON.stringify(entry.method)}: ${optional(entry) ? `v.optional(${schema})` : schema},`
      }),
      ['} as const', ''],
    )
    .join('\n')
}

function requiredSchemaName(typeName: string, schemaNames: ReadonlyMap<string, string>) {
  const name = schemaNames.get(typeName)
  if (name) return name

  throw createInternalError(`Missing canonical Codex schema: ${typeName}`)
}

function generatedPrelude() {
  return [
    '// This file is generated by apps/server/src/provider/adapters/codex-protocol/generate.ts. Do not edit manually.',
    `// Upstream Codex protocol ref: ${CODEX_PROTOCOL_UPSTREAM_REF}`,
    '',
  ]
}

function schemaConstName(typeName: string) {
  return `${typeName}Schema`
}

function toPascalCaseMethod(method: string) {
  return method
    .split('/')
    .flatMap((segment) => segment.split(/(?=[A-Z])/))
    .flatMap((segment) => segment.split(/[-_]/))
    .filter(Boolean)
    .map((segment) => `${segment[0]?.toUpperCase() ?? ''}${segment.slice(1)}`)
    .join('')
}

function sanitizeIdentifier(value: string) {
  const sanitized = value.replace(/[^A-Za-z0-9_]/g, '')
  if (/^[A-Za-z_]/.test(sanitized)) return sanitized

  return `_${sanitized}`
}

function objectField(value: JsonObject, key: string): JsonObject {
  const child = value[key]
  return isJsonObject(child) ? child : {}
}

function arrayField(value: JsonObject, key: string): readonly JsonValue[] {
  const child = value[key]
  return Array.isArray(child) ? child : []
}

function stringArrayField(value: JsonObject, key: string) {
  return arrayField(value, key).filter((item): item is string => typeof item === 'string')
}

function stringField(value: JsonObject, key: string) {
  const child = value[key]
  return typeof child === 'string' ? child : null
}

function isPicklistValue(value: JsonValue): value is boolean | number | string {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function asJsonObject(value: JsonValue, source: string): JsonObject {
  if (isJsonObject(value)) return value

  throw createInternalError(`Expected JSON object from ${source}`)
}

if (import.meta.main) {
  await writeCodexProtocolFiles({ check: process.argv.includes('--check') })
}

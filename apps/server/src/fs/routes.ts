import { createFileResponse } from '@workspace/contracts/file-response'
import { Elysia } from 'elysia'
import {
  copyBodySchema,
  createFileBodySchema,
  createFolderBodySchema,
  deleteBodySchema,
  eventsQuerySchema,
  languageCensusQuerySchema,
  localPathQuerySchema,
  lookupWorkspaceAddressesBodySchema,
  openWorkspaceRootBodySchema,
  pathQuerySchema,
  headQuerySchema,
  readQuerySchema,
  readSessionParamsSchema,
  readRangeQuerySchema,
  recordRecentBodySchema,
  recentsQuerySchema,
  registerWorkspaceAddressBodySchema,
  renameBodySchema,
  searchQuerySchema,
  treeQuerySchema,
  writeQuerySchema,
  workspaceEditPrepareBodySchema,
  workspaceEditRecoverBodySchema,
  workspaceEditHistoryQuerySchema,
  workspaceEditRecoveryQuerySchema,
  workspaceEditReleaseBodySchema,
  workspaceEditStatusQuerySchema,
  workspaceEditTransitionBodySchema,
  workspaceAddressParamsSchema,
} from './contracts'
import { errorPayload, FsError, isFsError } from './errors'
import type { SearchStreamEvent } from './search/query'
import type { FileSystemService } from './service'
import type { SystemService } from '../system/service'
import { parseWatchInputs } from './watch/service'
import { sseResponse, toErrorYieldingSse, toSse } from '../sse'

/** The only native chooser endpoint: the service re-checks locality for every request. */
export function nativePickerRoutes(system: SystemService) {
  return new Elysia({ name: 'native-picker-routes' }).post(
    '/fs/native-picker',
    ({ request, server, body }) => system.pickNative(request, server, body),
  )
}

export function fsRoutes(fs: FileSystemService) {
  return new Elysia({ name: 'fs-routes' }).group('/fs', (app) =>
    app
      .get('/places', () => fs.places())
      .get('/stat', ({ query }) => fs.stat(query.path), {
        query: pathQuerySchema,
      })
      .get('/stat-local', ({ query }) => fs.statLocal(query), { query: localPathQuerySchema })
      .get('/tree', ({ query }) => fs.tree(query.path, query.depth, query.entryType), {
        query: treeQuerySchema,
      })
      .get('/head', ({ query }) => fs.head(query.path, query.maxBytes), {
        query: headQuerySchema,
      })
      .get(
        '/read',
        async ({ query }) => textFileResponse(await fs.readBytes(query.path, query.acceptTextOnly)),
        {
          query: readQuerySchema,
        },
      )
      .post(
        '/read-session',
        ({ query, request }) => fs.readSessions.open(query.path, request.signal),
        { query: pathQuerySchema },
      )
      .get(
        '/read-session/:id',
        async ({ params, query, request }) => {
          const page = await fs.readSessions.read(params.id, query.start, query.end, request.signal)
          return new Response(page.bytes, {
            headers: {
              'content-type': 'application/octet-stream',
              'content-length': String(page.bytes.length),
              'x-fs-revision': page.revision,
              'cache-control': 'no-store',
            },
          })
        },
        { params: readSessionParamsSchema, query: readRangeQuerySchema },
      )
      .delete(
        '/read-session/:id',
        async ({ params }) => {
          await fs.readSessions.dispose(params.id)
          return { closed: true }
        },
        { params: readSessionParamsSchema },
      )
      .get('/blob', async ({ query }) => fileResponse(await fs.blob(query.path)), {
        query: pathQuerySchema,
      })
      .get(
        '/search/events',
        ({ query, request }) =>
          sseResponse(
            toErrorYieldingSse(fs.searchEvents(query, request.signal), {
              data: searchEventData,
              errorData: searchErrorData,
              event: (event) => event.type,
            }),
            request.signal,
          ),
        {
          query: searchQuerySchema,
        },
      )
      .get(
        '/events',
        ({ query, request }) =>
          sseResponse(
            toSse(
              fs.events(
                parseWatchInputs(query.path, query.paths),
                request.signal,
                typeof query.files === 'string' ? [query.files] : query.files,
                query.scope === 'files',
              ),
              {
                event: (event) => event.type,
              },
            ),
            request.signal,
          ),
        {
          query: eventsQuerySchema,
        },
      )
      // Waits for the root's first index build, bounded by the request.
      .get(
        '/workspace-index/languages',
        ({ query, request }) => fs.languageCensus(query.root, request.signal),
        { query: languageCensusQuerySchema },
      )
      // Recents that are gone are skipped and pruned from the store.
      .get('/recents', ({ query }) => fs.recents(query), {
        query: recentsQuerySchema,
      })
      .post('/recents', ({ body }) => fs.recordRecent(body.path), {
        body: recordRecentBodySchema,
      })
      .post('/workspace-root', ({ body }) => fs.openWorkspaceRoot(body), {
        body: openWorkspaceRootBodySchema,
      })
      .post('/workspace-address', ({ body }) => fs.registerWorkspaceAddress(body.path), {
        body: registerWorkspaceAddressBodySchema,
      })
      // A read in POST form. A path that cannot be a root answers null; one that is gone is
      // also pruned from the recents.
      .post('/workspace-addresses', ({ body }) => fs.lookupWorkspaceAddresses(body.paths), {
        body: lookupWorkspaceAddressesBodySchema,
      })
      .get('/workspace-address/:id', ({ params }) => fs.resolveWorkspaceAddress(params.id), {
        params: workspaceAddressParamsSchema,
      })
      .post(
        '/write',
        async ({ request, query }) =>
          fs.write({ ...query, content: new Uint8Array(await request.arrayBuffer()) }),
        {
          parse: 'none',
          query: writeQuerySchema,
        },
      )
      .post('/create-file', ({ body }) => fs.createFile(body), {
        body: createFileBodySchema,
      })
      .post('/create-folder', ({ body }) => fs.createFolder(body), {
        body: createFolderBodySchema,
      })
      .post('/rename', ({ body }) => fs.rename(body), {
        body: renameBodySchema,
      })
      .post('/copy', ({ body }) => fs.copy(body), {
        body: copyBodySchema,
      })
      .post('/delete', ({ body }) => fs.delete(body), {
        body: deleteBodySchema,
      })
      .group('/workspace-edit', (workspaceEdit) =>
        workspaceEdit
          .post('/prepare', ({ body }) => fs.workspaceEditPrepare(body), {
            body: workspaceEditPrepareBodySchema,
          })
          .post('/commit', ({ body }) => fs.workspaceEditCommit(body), {
            body: workspaceEditTransitionBodySchema,
          })
          .post('/finalize', ({ body }) => fs.workspaceEditFinalize(body), {
            body: workspaceEditTransitionBodySchema,
          })
          .get('/status', ({ query }) => fs.workspaceEditStatus(query.operationId), {
            query: workspaceEditStatusQuerySchema,
          })
          .post('/abort', ({ body }) => fs.workspaceEditAbort(body), {
            body: workspaceEditTransitionBodySchema,
          })
          .post('/rollback', ({ body }) => fs.workspaceEditRollback(body), {
            body: workspaceEditTransitionBodySchema,
          })
          .post('/undo', ({ body }) => fs.workspaceEditUndo(body), {
            body: workspaceEditTransitionBodySchema,
          })
          .post('/redo', ({ body }) => fs.workspaceEditRedo(body), {
            body: workspaceEditTransitionBodySchema,
          })
          .post('/recover', ({ body }) => fs.workspaceEditRecover(body), {
            body: workspaceEditRecoverBodySchema,
          })
          .post('/release', ({ body }) => fs.workspaceEditRelease(body), {
            body: workspaceEditReleaseBodySchema,
          })
          .get('/recovery', ({ query }) => fs.workspaceEditRecovery(query.workspace), {
            query: workspaceEditRecoveryQuerySchema,
          })
          .get('/history', ({ query }) => fs.workspaceEditHistory(query), {
            query: workspaceEditHistoryQuerySchema,
          }),
      ),
  )
}

function textFileResponse(result: Awaited<ReturnType<FileSystemService['readBytes']>>) {
  return createFileResponse(result.bytes, result)
}

type BlobFile = Awaited<ReturnType<FileSystemService['blob']>>

/** A document type that can run script when a browser opens it at our origin. */
const ACTIVE_DOCUMENT_TYPE =
  /^(?:text\/html|image\/svg\+xml|application\/xhtml\+xml|(?:application|text)\/xml)\b/u

async function fileResponse(result: BlobFile) {
  const file = Bun.file(result.absolutePath)
  const type = file.type || 'application/octet-stream'
  const headers = new Headers({
    'content-length': String(result.size),
    'content-type': type,
    // A repository's file is served as what its name says, never sniffed into something else.
    'x-content-type-options': 'nosniff',
    'x-fs-path': result.path,
    'x-fs-mtime-ms': String(result.mtimeMs),
    'x-fs-version': result.version,
  })
  // Opened directly, a repository's HTML or SVG gets an opaque origin and runs no script.
  if (ACTIVE_DOCUMENT_TYPE.test(type)) headers.set('content-security-policy', 'sandbox')

  return new Response(file, { headers })
}

function searchEventData(event: SearchStreamEvent) {
  if (event.type === 'match') return { match: event.match }
  if (event.type === 'warning') {
    return { code: event.code, detail: event.detail, message: event.message }
  }

  return {
    query: event.query,
    path: event.path,
    count: event.count,
    fileCount: event.fileCount,
    measurement: event.measurement,
    truncated: event.truncated,
  }
}

function searchErrorData(error: unknown) {
  const fsError = isFsError(error) ? error : new FsError('OPERATION_FAILED', undefined, error)

  return errorPayload(fsError)
}

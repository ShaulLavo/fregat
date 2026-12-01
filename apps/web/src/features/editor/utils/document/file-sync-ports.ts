import type { FileSyncPorts } from '@/features/editor/state/document/file-sync-service'
import { parentFilesystemPath } from '@/lib/documents/utils/path-formatters'
import type { Client } from '@/lib/environments/client'
import {
  applyBatchEditMutation,
  createFileContent,
  ensureFolderPath,
  fetchFile,
  statPath,
  writeFileContent,
} from '@/lib/files/file-server'

export function createFileSyncPorts(client: Client): FileSyncPorts {
  return {
    applyBatchEdit: (request, signal) => applyBatchEditMutation(request, signal, client),
    recreateFileContent: async (path, content, identity) => {
      await ensureFolderPath(parentFilesystemPath(path), client)
      return createFileContent(path, content, client, identity)
    },
    inspectPath: (path, signal) => statPath(path, signal, client),
    readFileContent: (path, signal) => fetchFile(path, signal, client),
    writeFileContent: (path, content, options) => writeFileContent(path, content, options, client),
  }
}

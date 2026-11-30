import { filesystemPath } from '@/lib/documents/utils/identity'
import type { FsEntry } from '@/lib/files/file-system-types'
import {
  createFolderPath,
  fetchRecentEntries as fetchSharedRecentEntries,
  fetchServerInfo as fetchSharedServerInfo,
} from '@/lib/files/file-server'
import { createClientError } from '@workspace/client-core/errors'
import { createRpcError } from '@/lib/errors/structured-errors'
import type { Client } from '@/lib/environments/client'
import { clientLogContext } from '@/lib/environments/log-context'
import { observeClientOperation } from '@/lib/client-logging/client-logging'

import { joinPaths } from '@/features/file-picker/utils/model'

export type CreatePickerFolderRequest = {
  name: string
  parentPath: string
}

const RECENT_LIMIT = 30
const MAX_FOLDER_NAME_BYTES = 255
const utf8Encoder = new TextEncoder()

export function fetchServerInfo(signal: AbortSignal, client: Client) {
  return fetchSharedServerInfo(signal, client)
}

/** Places, project folders and drives on the machine being browsed. */
export function fetchPlaces(signal: AbortSignal, client: Client) {
  return observeClientOperation(
    {
      ...clientLogContext(client),
      action: 'fs.places',
      area: 'fs',
      method: 'GET',
      route: '/fs/places',
      signal,
    },
    async () => {
      const response = await client.fs.places.get({ fetch: { signal } })
      if (response.error) throw createRpcError(response.error)
      return response.data
    },
    (data) => ({
      driveCount: data.drives.length,
      placeCount: data.places.length,
      projectFolderCount: data.projects.length,
    }),
  )
}

export function fetchRecentEntries(showHidden: boolean, signal: AbortSignal, client: Client) {
  return fetchSharedRecentEntries({ limit: RECENT_LIMIT, showHidden }, signal, client)
}

export async function createPickerFolder(request: CreatePickerFolderRequest, client: Client) {
  const path = pickerFolderPath(request.parentPath, request.name)
  return createFolderPath(path, client)
}

export function pickerFolderPath(parentPath: string, inputName: string) {
  const error = folderNameError(inputName)
  if (error) throw invalidFolderNameError(error)

  return filesystemPath(joinPaths(parentPath, inputName.trim()))
}

export function folderNameError(inputName: string) {
  const name = inputName.trim()
  if (!name) return 'Enter a folder name.'
  if (name === '.' || name === '..') return 'Choose a folder name other than “.” or “..”.'
  if (name.includes('/') || name.includes('\\')) {
    return 'Folder names cannot contain / or \\.'
  }
  if (name.includes('\0')) return 'Folder names cannot contain null characters.'
  if (utf8Encoder.encode(name).byteLength > MAX_FOLDER_NAME_BYTES) {
    return `Folder names cannot exceed ${MAX_FOLDER_NAME_BYTES} bytes.`
  }

  return null
}

export function visiblePickerEntries<TEntries extends readonly FsEntry[]>(
  entries: TEntries,
  currentPath: string,
  showHidden: boolean,
): TEntries | FsEntry[] {
  if (showHidden) return entries

  return entries.filter((entry) => !hasHiddenPathSegment(entry.path, currentPath))
}

function hasHiddenPathSegment(path: string, currentPath: string) {
  const relativePath = pathBelowCurrent(path, currentPath)
  return relativePath.split('/').some((segment) => segment.startsWith('.'))
}

function pathBelowCurrent(path: string, currentPath: string) {
  if (!currentPath) return path
  if (path === currentPath) return ''

  const prefix = `${currentPath.replace(/\/+$/, '')}/`
  if (!path.startsWith(prefix)) return path

  return path.slice(prefix.length)
}

function invalidFolderNameError(message: string) {
  return createClientError({
    code: 'CLIENT_INVALID_FOLDER_NAME',
    fix: 'Enter just the folder name, such as "assets".',
    message,
    status: 400,
    why: 'A name with / or .. would create the folder somewhere else.',
  })
}

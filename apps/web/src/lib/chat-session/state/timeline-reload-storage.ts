import * as v from 'valibot'
import { sessionIdSchema, type EnvironmentId } from '@workspace/contracts'
import { environmentWindowStorage } from '@/lib/environments/state/window-storage'
import { readReloadCache } from '@/lib/environments/state/reload-cache'
import { writeWorkspaceCacheEntry } from '@/lib/environments/state/workspace-cache-storage'

const KEY = 'chat.timeline-view.v1'
const MAX_BYTES = 65_536
const finite = v.pipe(v.number(), v.finite())
const schema = v.object({
  sessionId: sessionIdSchema,
  anchorId: v.string(),
  anchorOffset: finite,
  followEnd: v.boolean(),
  width: v.pipe(finite, v.minValue(0)),
  height: v.pipe(finite, v.minValue(0)),
  typography: v.string(),
  rows: v.pipe(
    v.array(
      v.object({
        id: v.string(),
        generation: v.nullable(v.string()),
        size: v.pipe(finite, v.minValue(1)),
      }),
    ),
    v.maxLength(100),
  ),
  messageIds: v.pipe(v.array(v.string()), v.maxLength(40)),
})
export type TimelineReload = v.InferOutput<typeof schema>
const savedByEnvironment = new Map<EnvironmentId, TimelineReload | null>()

export function clearTimelineReload(environmentId: EnvironmentId) {
  savedByEnvironment.delete(environmentId)
  environmentWindowStorage(environmentId).removeItem(KEY)
}

/**
 * A remembered view names one session id. Server-confirmed deletion is the only
 * thing that retires it: without this the record outlives what it points at, and
 * the next unmount flush would write it back.
 */
export function discardTimelineReloadForSessions(
  environmentId: EnvironmentId,
  sessionIds: readonly string[],
) {
  const saved = readTimelineReload(environmentId)
  if (!saved) return
  if (!sessionIds.includes(saved.sessionId)) return
  clearTimelineReload(environmentId)
}

export function readTimelineReload(environmentId: EnvironmentId) {
  if (savedByEnvironment.has(environmentId)) return savedByEnvironment.get(environmentId) ?? null
  const value = readReloadCache<TimelineReload>(
    KEY,
    schema,
    environmentWindowStorage(environmentId),
    MAX_BYTES,
  )
  savedByEnvironment.set(environmentId, value)
  return value
}

export function rememberTimelineReload(environmentId: EnvironmentId, value: TimelineReload) {
  savedByEnvironment.set(environmentId, value)
}

export function flushTimelineReload(environmentId: EnvironmentId) {
  const value = savedByEnvironment.get(environmentId)
  if (!value) return
  writeWorkspaceCacheEntry(KEY, value, {
    storage: environmentWindowStorage(environmentId),
    maxSerializedBytes: MAX_BYTES,
  })
}

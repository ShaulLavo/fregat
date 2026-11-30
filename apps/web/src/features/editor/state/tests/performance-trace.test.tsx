import { performanceRecordingMutationOptions } from '@/features/editor/utils/performance-recording-mutation'
import { editorQueryKeys } from '@/features/editor/utils/query-keys'
import { createResourceQueryClient } from '@/lib/requests/resources/state/query-client'
import { runMutation } from '@/lib/requests/mutations/run'
import {
  editorPerformanceRecordingRequested,
  registerEditorOpenBenchmarkControl,
  type EditorOpenSampleResetResult,
} from '@/features/editor/state/performance-trace'
import { afterEach, vi } from 'vitest'

import { installEditorPerformanceTraceFromUrl } from '@/features/editor/state/performance-recording'
import { expect, test } from '../../../../../test/fixtures'

type TraceHandle = {
  beginEditorOpenSample(request: { readonly path: string; readonly rootPath: string }): {
    readonly sampleId: string
  }
  primeEditorOpenQuery(request: {
    readonly path: string
    readonly rootPath: string
  }): Promise<{ readonly ready: true }>
  resetEditorOpenSample(request: {
    readonly path: string
    readonly rootPath: string
    readonly sampleId: string
  }): Promise<EditorOpenSampleResetResult>
  report(): {
    readonly topDiagnostics: readonly {
      readonly name: string
      readonly count: number
      readonly totalMs: number
    }[]
    readonly traceEvents: readonly {
      readonly at: number
      readonly durationMs?: number
      readonly kind: string
      readonly name?: string
    }[]
  }
  reset(): void
  mark(name: string): void
  stop(): void
}

const originalUrl = window.location.href

afterEach(() => {
  traceHandle()?.stop()
  delete (globalThis as typeof globalThis & { __editorPerfTrace?: TraceHandle }).__editorPerfTrace
  history.replaceState(null, '', originalUrl)
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

test('the trace stays off while client logging is disabled', () => {
  vi.stubEnv('OBSERVABILITY_ENABLED', 'false')
  history.replaceState(null, '', '/?editorPerfTrace=1')
  installEditorPerformanceTraceFromUrl()

  expect(traceHandle()).toBeUndefined()
})

test('report drains long tasks that overlap the activation boundary', () => {
  let records: PerformanceEntry[] = []
  class TestPerformanceObserver {
    constructor(_callback: PerformanceObserverCallback) {}

    disconnect(): void {}
    observe(): void {}
    takeRecords(): PerformanceEntryList {
      const current = records
      records = []
      return current
    }
  }
  vi.stubGlobal('PerformanceObserver', TestPerformanceObserver)
  installTraceFromUrl()
  const handle = traceHandle()
  handle?.reset()
  const reportAt = performance.now()
  records = [
    performanceEntry(reportAt - 10, 20, 'activation-task'),
    performanceEntry(reportAt - 20, 5, 'pre-activation-task'),
  ]

  expect(handle?.report().traceEvents).toEqual([
    expect.objectContaining({
      durationMs: 20,
      kind: 'long-task',
      name: 'activation-task',
    }),
  ])
})

test('keeps complete diagnostic counts after raw eviction and honors reset and stop', () => {
  installTraceFromUrl()
  const handle = traceHandle()
  for (let index = 0; index < 40; index++) handle?.mark('editor.view.applyEdit')
  for (let index = 0; index < 5000; index++) handle?.mark('other-work')
  const report = handle?.report()
  expect(report?.traceEvents).toHaveLength(5000)
  expect(
    report?.topDiagnostics.find((summary) => summary.name === 'editor.view.applyEdit'),
  ).toMatchObject({
    count: 40,
    totalMs: 0,
  })
  handle?.reset()
  expect(handle?.report().topDiagnostics).toEqual([])
  handle?.mark('next-scenario')
  handle?.stop()
  handle?.mark('after-stop')
  expect(handle?.report().topDiagnostics.map((summary) => [summary.name, summary.count])).toEqual([
    ['next-scenario', 1],
  ])
})

test('trace-only bridge forwards opaque sample controls and unregisters ownership', async () => {
  const begin = vi.fn()
  const prime = vi.fn(async () => ({ ready: true as const }))
  const resetResult: EditorOpenSampleResetResult = {
    evictions: 0,
    nonTargetIntents: 0,
    preparedJoins: 1,
    promotedBytes: 20,
    highlighterRuntimeSessionIds: ['shiki:1'],
    quiescent: true,
    structuralRuntimeSessionIds: ['tree:1'],
    targetIntents: 1,
    joinedHighlighterRuntimeSessionIds: ['shiki:1'],
    joinedStructuralRuntimeSessionIds: ['tree:1'],
    wastedIntents: 0,
  }
  const reset = vi.fn(async () => resetResult)
  const unregister = registerEditorOpenBenchmarkControl({ begin, prime, reset })
  installTraceFromUrl()
  const handle = traceHandle()
  const target = { path: '/repo/a.ts', rootPath: '/repo' }

  const sample = handle?.beginEditorOpenSample(target)
  expect(sample?.sampleId).toEqual(expect.any(String))
  expect(begin).toHaveBeenCalledWith({ ...target, sampleId: sample?.sampleId })
  await expect(handle?.primeEditorOpenQuery(target)).resolves.toEqual({ ready: true })
  await expect(
    handle?.resetEditorOpenSample({ ...target, sampleId: sample?.sampleId ?? '' }),
  ).resolves.toEqual(resetResult)

  unregister()
  expect(() => handle?.beginEditorOpenSample(target)).toThrow(
    'Editor-open benchmark control is unavailable',
  )
})

/** The trace rides on client logging, which is off under test by default. */
function installTraceFromUrl(): void {
  vi.stubEnv('OBSERVABILITY_ENABLED', 'true')
  history.replaceState(null, '', '/?editorPerfTrace=1')
  installEditorPerformanceTraceFromUrl()
}

function traceHandle(): TraceHandle | undefined {
  return (globalThis as typeof globalThis & { __editorPerfTrace?: TraceHandle }).__editorPerfTrace
}

function performanceEntry(startTime: number, duration: number, name: string): PerformanceEntry {
  return {
    duration,
    entryType: 'longtask',
    name,
    startTime,
    toJSON: () => ({}),
  }
}

test('ordinary startup skips recording and explicit tracing requests it', () => {
  vi.stubEnv('OBSERVABILITY_ENABLED', 'true')
  history.replaceState(null, '', '/')
  expect(editorPerformanceRecordingRequested()).toBe(false)
  history.replaceState(null, '', '/?editorPerfTrace=false')
  expect(editorPerformanceRecordingRequested()).toBe(false)
  history.replaceState(null, '', '/?editorPerfTrace=1')
  expect(editorPerformanceRecordingRequested()).toBe(true)
  vi.stubEnv('OBSERVABILITY_ENABLED', 'false')
  expect(editorPerformanceRecordingRequested()).toBe(false)
})

test('on-demand recording installs the trace and settles its module cache', async () => {
  vi.stubEnv('OBSERVABILITY_ENABLED', 'true')
  history.replaceState(null, '', '/?editorPerfTrace=1')
  const queryClient = createResourceQueryClient()
  try {
    const recording = await runMutation(
      queryClient,
      performanceRecordingMutationOptions(queryClient),
      undefined,
    )
    expect(traceHandle()).toBeDefined()
    expect(queryClient.getQueryData(editorQueryKeys.performanceRecording)).toBe(recording)
  } finally {
    queryClient.clear()
  }
})

import {
  attributeSamples,
  decodeMainThreadSamples,
  type SampleInterval,
  type SampledFrame,
} from './trace-profile'
import { sourceResolver, type CapturedSourceMap, type OriginalFrame } from './trace-source-maps'
import {
  mainThread,
  readTrace,
  traceFunctionName,
  traceRecord,
  type TraceEvent,
} from './trace-types'
import { summarizeStyles, type StyleSummary } from './style-summary'
import { scalarText } from '@workspace/utils/strings'

export type TraceSummary = {
  readonly durationMs: number
  readonly longTasks: readonly LongTask[]
  readonly phaseTasks: readonly LongTask[]
  readonly marks: readonly string[]
  readonly split: Readonly<Record<Bucket, number>>
  readonly recalcs: StyleSummary
  readonly tasksOver16ms: number
  readonly tasksOver50ms: number
  readonly worstTaskMs: number
}

type LongTask = {
  readonly durationMs: number
  readonly frames: readonly string[]
  readonly sampledFrames: readonly (SampledFrame & { readonly original: OriginalFrame | null })[]
  readonly phase: string | null
  readonly startMs: number
}

type Bucket = 'scripting' | 'style' | 'layout' | 'paint' | 'other'

const BUCKETS: Readonly<Record<string, Bucket>> = {
  EvaluateScript: 'scripting',
  FunctionCall: 'scripting',
  EventDispatch: 'scripting',
  TimerFire: 'scripting',
  FireAnimationFrame: 'scripting',
  RunMicrotasks: 'scripting',
  'v8.compile': 'scripting',
  'V8.GC': 'scripting',
  MajorGC: 'scripting',
  MinorGC: 'scripting',
  Layout: 'layout',
  UpdateLayoutTree: 'style',
  RecalculateStyles: 'style',
  ParseAuthorStyleSheet: 'style',
  ScheduleStyleRecalculation: 'style',
  Paint: 'paint',
  PrePaint: 'paint',
  Layerize: 'paint',
  Commit: 'paint',
  CompositeLayers: 'paint',
  UpdateLayer: 'paint',
}

export function summarizeTrace(
  raw: string,
  sources: readonly CapturedSourceMap[] = [],
): TraceSummary {
  const events = readTrace(raw)
  const main = mainThread(events)
  const onMain = events.filter((e) => e.pid === main.pid && e.tid === main.tid && e.ph === 'X')
  onMain.sort((a, b) => a.ts - b.ts || b.dur - a.dur)
  const tasks = onMain.filter((e) => e.name === 'RunTask' && (e.dur ?? 0) > 0)
  const first = onMain[0]?.ts ?? 0
  const last = onMain.reduce((end, event) => Math.max(end, event.ts + event.dur), first)
  const samples = decodeMainThreadSamples(events, main)
  const resolve = sourceResolver(sources)
  const describe = (task: TraceEvent, phase: string | null = null) =>
    describeTask(task, { first, phase, samples, siblings: onMain, resolve })
  const split: Record<Bucket, number> = { scripting: 0, style: 0, layout: 0, paint: 0, other: 0 }
  for (const [index, event] of onMain.entries()) {
    const bucket = BUCKETS[event.name]
    if (!bucket) continue
    split[bucket] += selfTime(event, onMain, index) / 1000
  }
  const slowTasks = tasks.filter((task) => (task.dur ?? 0) >= 50_000)
  slowTasks.sort((a, b) => (b.dur ?? 0) - (a.dur ?? 0))
  const longTasks = slowTasks.slice(0, 5).map((task) => describe(task))
  const phaseTasks = worstPhaseTasks(
    events.filter((event) => event.pid === main.pid && event.tid === main.tid),
    tasks,
  ).map(({ task, phase }) => describe(task, phase))
  const marks = events
    .filter(isTimingMark)
    .map((e) => e.name)
    .filter((name, index, all) => all.indexOf(name) === index)
    .slice(0, 40)
  const mainThreadEvents = events.filter(
    (event) => event.pid === main.pid && event.tid === main.tid,
  )
  mainThreadEvents.sort((a, b) => a.ts - b.ts)
  return {
    durationMs: round((last - first) / 1000),
    longTasks,
    phaseTasks,
    marks,
    split: {
      scripting: round(split.scripting),
      style: round(split.style),
      layout: round(split.layout),
      paint: round(split.paint),
      other: round(split.other),
    },
    recalcs: summarizeStyles(mainThreadEvents),
    tasksOver16ms: tasks.filter((t) => (t.dur ?? 0) >= 16_000).length,
    tasksOver50ms: tasks.filter((t) => (t.dur ?? 0) >= 50_000).length,
    worstTaskMs: round(tasks.reduce((duration, task) => Math.max(duration, task.dur), 0) / 1000),
  }
}

export function formatTraceSummary(summary: TraceSummary): string[] {
  const lines = [
    `duration: ${summary.durationMs}ms`,
    `main thread: scripting ${summary.split.scripting}ms, style ${summary.split.style}ms, layout ${summary.split.layout}ms, paint ${summary.split.paint}ms`,
    `style recalcs: ${summary.recalcs.count}, element p90 ${summary.recalcs.elementP90}, max ${summary.recalcs.elementMax}; ≥100 elements ${summary.recalcs.largeCount} (${summary.recalcs.largeDurationMs}ms)`,
    `style writes: ${summary.recalcs.writes}, following recalcs ${summary.recalcs.afterWriteCount} (${summary.recalcs.afterWriteDurationMs}ms)`,
    `tasks over 16ms: ${summary.tasksOver16ms}, over 50ms: ${summary.tasksOver50ms}`,
  ]
  const table = new Map(summary.longTasks.map((task) => [task.startMs, task]))
  for (const task of summary.phaseTasks) table.set(task.startMs, task)
  if (table.size > 0) {
    lines.push(
      '',
      'Samples attribute elapsed intervals to the deepest application frame on each stack, including its callees. They are estimates, not measured function self time. Task duration is wall time.',
      '',
      '| phase | start | task wall | sampled application frames / fallback |',
      '| --- | --- | --- | --- |',
    )
    const ordered = [...table.values()]
    ordered.sort((a, b) => a.startMs - b.startMs)
    for (const task of ordered) {
      const frames =
        task.sampledFrames.length > 0 ? task.sampledFrames.map(formatSampledFrame) : task.frames
      lines.push(
        `| ${task.phase ?? 'long task'} | ${task.startMs}ms | ${task.durationMs}ms | ${frames.join(' · ') || '(no attributed frames)'} |`,
      )
    }
  }
  if (summary.marks.length > 0) lines.push('', `marks: ${summary.marks.join(', ')}`)
  return lines
}

export function compareTraceSummaries(before: TraceSummary, after: TraceSummary): string[] {
  const row = (label: string, a: number, b: number) =>
    `| ${label} | ${a} | ${b} | ${b - a >= 0 ? '+' : ''}${round(b - a)} |`
  return [
    '| metric | before | after | delta |',
    '| --- | --- | --- | --- |',
    row('duration ms', before.durationMs, after.durationMs),
    row('scripting ms', before.split.scripting, after.split.scripting),
    row('style ms', before.split.style, after.split.style),
    row('style recalcs', before.recalcs.count, after.recalcs.count),
    row('recalc element p90', before.recalcs.elementP90, after.recalcs.elementP90),
    row('recalcs ≥100 elements ms', before.recalcs.largeDurationMs, after.recalcs.largeDurationMs),
    row('style writes', before.recalcs.writes, after.recalcs.writes),
    row(
      'recalcs after style write ms',
      before.recalcs.afterWriteDurationMs,
      after.recalcs.afterWriteDurationMs,
    ),
    row('layout ms', before.split.layout, after.split.layout),
    row('paint ms', before.split.paint, after.split.paint),
    row('tasks over 16ms', before.tasksOver16ms, after.tasksOver16ms),
    row('tasks over 50ms', before.tasksOver50ms, after.tasksOver50ms),
    row('worst task ms', before.worstTaskMs, after.worstTaskMs),
  ]
}

function describeTask(
  task: TraceEvent,
  context: {
    readonly first: number
    readonly phase: string | null
    readonly samples: readonly SampleInterval[]
    readonly siblings: readonly TraceEvent[]
    readonly resolve: ReturnType<typeof sourceResolver>
  },
): LongTask {
  const sampledFrames = attributeSamples(task, context.samples).map((frame) => ({
    ...frame,
    sampledMs: round(frame.sampledMs),
    original: context.resolve(frame.generated),
  }))
  return {
    durationMs: round(task.dur / 1000),
    frames: sampledFrames.length === 0 ? topFrames(task, context.siblings) : [],
    sampledFrames,
    phase: context.phase,
    startMs: round((task.ts - context.first) / 1000),
  }
}

function worstPhaseTasks(events: readonly TraceEvent[], tasks: readonly TraceEvent[]) {
  const marks = events.filter(
    (event) =>
      isTimingMark(event) &&
      (event.name.startsWith('fregat:step:') || event.name === 'fregat:scenario:start'),
  )
  marks.sort((a, b) => a.ts - b.ts)
  return marks.flatMap((mark, index) => {
    const previous = marks[index - 1]
    if (!previous || !mark.name.startsWith('fregat:step:')) return []
    const candidates = tasks.filter((task) => task.ts >= previous.ts && task.ts < mark.ts)
    candidates.sort((a, b) => b.dur - a.dur)
    const task = candidates[0]
    return task ? [{ task, phase: mark.name.slice('fregat:step:'.length) }] : []
  })
}

function isTimingMark(event: TraceEvent): boolean {
  return event.cat.includes('blink.user_timing') && (event.ph === 'R' || event.ph === 'I')
}

function formatSampledFrame(frame: LongTask['sampledFrames'][number]): string {
  const location = frame.original
  const name = location?.functionName ?? frame.generated.functionName
  const source = (location?.source ?? frame.generated.url)
    .replace(/^https?:\/\/[^/]+/, '')
    .split('?')[0]
  const line = location?.line ?? frame.generated.line + 1
  const column = location?.column ?? frame.generated.column + 1
  const mapping = location ? '' : ' [generated]'
  return `${name} ${source}:${line}:${column}${mapping} ${frame.sampledMs}ms sampled`.replaceAll(
    '|',
    '\\|',
  )
}

// Self time: the event's duration minus its direct children on the same thread.
function selfTime(event: TraceEvent, siblings: readonly TraceEvent[], index: number) {
  const end = event.ts + (event.dur ?? 0)
  let children = 0
  let cursor = event.ts
  for (let child = index + 1; child < siblings.length; child += 1) {
    const other = siblings[child]!
    if (other.ts >= end) break
    if (other.ts + (other.dur ?? 0) > end) continue
    if (!BUCKETS[other.name] || other.ts < cursor) continue
    children += other.dur ?? 0
    cursor = other.ts + (other.dur ?? 0)
  }
  return Math.max(0, (event.dur ?? 0) - children)
}

function topFrames(task: TraceEvent, siblings: readonly TraceEvent[]) {
  const end = task.ts + (task.dur ?? 0)
  const heaviest = siblings.filter(
    (e) => e.name === 'FunctionCall' && e.ts >= task.ts && e.ts + (e.dur ?? 0) <= end,
  )
  heaviest.sort((a, b) => (b.dur ?? 0) - (a.dur ?? 0))
  const calls = heaviest.slice(0, 3)
  return calls.map((call) => {
    const data = traceRecord(call.args.data)
    const name = traceFunctionName(data.functionName)
    const url = scalarText(data.url).split('/').slice(-2).join('/')
    const line = data.lineNumber !== undefined ? `:${scalarText(data.lineNumber)}` : ''
    return `${name} ${url}${line} ${round((call.dur ?? 0) / 1000)}ms FunctionCall wall (no application samples)`.trim()
  })
}

function round(value: number) {
  return Math.round(value * 10) / 10
}

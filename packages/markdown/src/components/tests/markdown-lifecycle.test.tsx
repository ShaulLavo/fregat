import { act, cleanup, render } from '@testing-library/react'
import {
  Component,
  Profiler,
  StrictMode,
  Suspense,
  startTransition,
  use,
  useState,
  type ReactNode,
} from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, test } from 'vitest'

import { MarkdownSessionContext } from '../../providers/session-context'
import {
  mapBlockInlines,
  type MarkdownInlineNode,
  type MarkdownTransform,
} from '../../utils/semantic-ir'
import {
  createMarkdownSession,
  type MarkdownSession,
  type MarkdownSessionAcquirer,
  type MarkdownSessionFactory,
  type MarkdownSessionOptions,
} from '../../utils/session'
import { Markdown } from '../markdown'

afterEach(cleanup)

interface TrackedHandle {
  readonly id: number
  readonly session: MarkdownSession
  disposed: number
  updates: number
}

function createTracker() {
  const handles: TrackedHandle[] = []
  const acquire: MarkdownSessionFactory = (options?: MarkdownSessionOptions) => {
    const inner = createMarkdownSession(options)
    const entry: TrackedHandle = {
      id: handles.length + 1,
      disposed: 0,
      updates: 0,
      session: {
        update(text, updateOptions) {
          entry.updates += 1
          return inner.update(text, updateOptions)
        },
        dispose() {
          entry.disposed += 1
          inner.dispose()
        },
      },
    }
    handles.push(entry)
    return entry.session
  }
  return { acquire, handles }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class ThrowBoundary extends Component<
  { readonly children: ReactNode },
  { readonly failed: boolean }
> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    return this.state.failed ? <span data-testid='caught'>caught</span> : this.props.children
  }
}

function ThrowAfterMarkdown(): never {
  throw { name: 'SpeculativeAbort', message: 'aborted sibling render' }
}

function mapInlineText(
  nodes: readonly MarkdownInlineNode[],
  transform: (value: string) => string,
): readonly MarkdownInlineNode[] {
  return nodes.map((node) => {
    if (node.type === 'text') return { ...node, value: transform(node.value) }
    if (
      node.type === 'emphasis' ||
      node.type === 'strong' ||
      node.type === 'delete' ||
      node.type === 'link'
    ) {
      return { ...node, children: mapInlineText(node.children, transform) }
    }
    return node
  })
}

function prefixTransform(label: string): MarkdownTransform {
  return (blocks) =>
    mapBlockInlines(blocks, (inlines) => mapInlineText(inlines, (value) => `${label}:${value}`))
}

test('speculative or aborted renders and SSR allocate zero session handles', () => {
  const tracker = createTracker()

  renderToStaticMarkup(
    <MarkdownSessionContext value={tracker.acquire}>
      <Markdown text='**server**' />
    </MarkdownSessionContext>,
  )
  expect(tracker.handles).toHaveLength(0)

  const originalError = console.error
  console.error = () => {}
  try {
    const view = render(
      <ThrowBoundary>
        <MarkdownSessionContext value={tracker.acquire}>
          <Markdown text='**speculative**' />
          <ThrowAfterMarkdown />
        </MarkdownSessionContext>
      </ThrowBoundary>,
    )
    expect(view.getByTestId('caught').textContent).toBe('caught')
  } finally {
    console.error = originalError
  }

  expect(tracker.handles).toHaveLength(0)
})

test('Strict Mode double-mount disposes the discarded handle and keeps zero leaked handles on unmount', () => {
  const tracker = createTracker()
  const view = render(
    <StrictMode>
      <MarkdownSessionContext value={tracker.acquire}>
        <Markdown text='**strict**' />
      </MarkdownSessionContext>
    </StrictMode>,
  )

  expect(view.container.querySelector('strong')?.textContent).toBe('strict')
  expect(tracker.handles).toHaveLength(2)
  expect(tracker.handles[0]?.disposed).toBe(1)
  expect(tracker.handles[1]?.disposed).toBe(0)

  view.unmount()
  expect(tracker.handles[1]?.disposed).toBe(1)
})

test('streaming appends and arbitrary edits reuse one retained handle until unmount', () => {
  const tracker = createTracker()
  const view = render(
    <MarkdownSessionContext value={tracker.acquire}>
      <Markdown text='Hello' streaming />
    </MarkdownSessionContext>,
  )

  view.rerender(
    <MarkdownSessionContext value={tracker.acquire}>
      <Markdown text='Hello **world' streaming />
    </MarkdownSessionContext>,
  )
  view.rerender(
    <MarkdownSessionContext value={tracker.acquire}>
      <Markdown text='Edited **world**' streaming={false} />
    </MarkdownSessionContext>,
  )

  expect(view.container.querySelector('strong')?.textContent).toBe('world')
  expect(tracker.handles).toHaveLength(1)
  expect(tracker.handles[0]?.disposed).toBe(0)
  expect(tracker.handles[0]?.updates).toBe(3)

  view.unmount()
  expect(tracker.handles[0]?.disposed).toBe(1)
})

test('replacing the factory or transforms disposes the previous handle before mounting the next', () => {
  const first = createTracker()
  const second = createTracker()
  const transformsA = [prefixTransform('A')]
  const transformsB = [prefixTransform('B')]

  const view = render(
    <MarkdownSessionContext value={first.acquire}>
      <Markdown text='**item**' transforms={transformsA} />
    </MarkdownSessionContext>,
  )
  expect(view.container.querySelector('strong')?.textContent).toBe('A:item')
  expect(first.handles).toHaveLength(1)
  expect(first.handles[0]?.disposed).toBe(0)

  view.rerender(
    <MarkdownSessionContext value={first.acquire}>
      <Markdown text='**item**' transforms={transformsB} />
    </MarkdownSessionContext>,
  )
  expect(view.container.querySelector('strong')?.textContent).toBe('B:item')
  expect(first.handles).toHaveLength(2)
  expect(first.handles[0]?.disposed).toBe(1)
  expect(first.handles[1]?.disposed).toBe(0)

  view.rerender(
    <MarkdownSessionContext value={second.acquire}>
      <Markdown text='**item**' transforms={transformsB} />
    </MarkdownSessionContext>,
  )
  expect(first.handles[1]?.disposed).toBe(1)
  expect(second.handles).toHaveLength(1)
  expect(second.handles[0]?.disposed).toBe(0)

  view.unmount()
  expect(second.handles[0]?.disposed).toBe(1)
})

test('cancelled async acquisition disposes the late handle without publishing blocks', async () => {
  const gate = deferred<MarkdownSession>()
  const tracker = createTracker()
  const asyncAcquire: MarkdownSessionAcquirer = () => gate.promise

  const view = render(
    <MarkdownSessionContext value={asyncAcquire}>
      <Markdown text='**pending**' />
    </MarkdownSessionContext>,
  )
  expect(view.container.querySelector('strong')).toBeNull()

  view.unmount()

  const lateHandle = tracker.acquire()
  await act(async () => {
    gate.resolve(lateHandle)
    await Promise.resolve()
  })

  expect(tracker.handles).toHaveLength(1)
  expect(tracker.handles[0]?.disposed).toBe(1)
  expect(tracker.handles[0]?.updates).toBe(0)
})

test('superseded async acquisition disposes the slower handle and publishes the active one', async () => {
  const firstGate = deferred<MarkdownSession>()
  const secondGate = deferred<MarkdownSession>()
  const tracker = createTracker()
  const firstAcquire: MarkdownSessionAcquirer = () => firstGate.promise
  const secondAcquire: MarkdownSessionAcquirer = () => secondGate.promise

  const view = render(
    <MarkdownSessionContext value={firstAcquire}>
      <Markdown text='**fresh**' />
    </MarkdownSessionContext>,
  )

  view.rerender(
    <MarkdownSessionContext value={secondAcquire}>
      <Markdown text='**fresh**' />
    </MarkdownSessionContext>,
  )

  const staleHandle = tracker.acquire()
  const liveHandle = tracker.acquire()

  await act(async () => {
    secondGate.resolve(liveHandle)
    await Promise.resolve()
  })
  expect(view.container.querySelector('strong')?.textContent).toBe('fresh')

  await act(async () => {
    firstGate.resolve(staleHandle)
    await Promise.resolve()
  })

  expect(tracker.handles[0]?.disposed).toBe(1)
  expect(tracker.handles[0]?.updates).toBe(0)
  expect(tracker.handles[1]?.disposed).toBe(0)

  view.unmount()
  expect(tracker.handles[1]?.disposed).toBe(1)
})

test('a throwing first parse during synchronous acquisition disposes the handle before propagating', () => {
  const tracker = createTracker()
  const explodingTransforms: readonly MarkdownTransform[] = [
    () => {
      throw { name: 'InitialParseFailure', message: 'boom on first parse' }
    },
  ]

  const originalError = console.error
  console.error = () => {}
  try {
    const view = render(
      <ThrowBoundary>
        <MarkdownSessionContext value={tracker.acquire}>
          <Markdown text='**boom**' transforms={explodingTransforms} />
        </MarkdownSessionContext>
      </ThrowBoundary>,
    )
    expect(view.getByTestId('caught').textContent).toBe('caught')
    expect(tracker.handles).toHaveLength(1)
    expect(tracker.handles[0]?.disposed).toBe(1)
    view.unmount()
    expect(tracker.handles[0]?.disposed).toBe(1)
  } finally {
    console.error = originalError
  }
})

test('a throwing first parse during asynchronous acquisition disposes the handle and surfaces to the error boundary', async () => {
  const gate = deferred<MarkdownSession>()
  const tracker = createTracker()
  const explodingTransforms: readonly MarkdownTransform[] = [
    () => {
      throw { name: 'AsyncInitialParseFailure', message: 'boom on async first parse' }
    },
  ]
  const asyncAcquire: MarkdownSessionAcquirer = () => gate.promise

  const originalError = console.error
  console.error = () => {}
  try {
    const view = render(
      <ThrowBoundary>
        <MarkdownSessionContext value={asyncAcquire}>
          <Markdown text='**async-boom**' transforms={explodingTransforms} />
        </MarkdownSessionContext>
      </ThrowBoundary>,
    )

    const handle = tracker.acquire({ transforms: explodingTransforms })
    await act(async () => {
      gate.resolve(handle)
      await Promise.resolve()
    })

    expect(view.getByTestId('caught').textContent).toBe('caught')
    expect(tracker.handles).toHaveLength(1)
    expect(tracker.handles[0]?.disposed).toBe(1)
    view.unmount()
    expect(tracker.handles[0]?.disposed).toBe(1)
  } finally {
    console.error = originalError
  }
})

test('streaming updates on an already-mounted Markdown component commit in a single render pass', () => {
  const tracker = createTracker()
  let commits = 0
  const onRender = () => {
    commits += 1
  }

  const view = render(
    <MarkdownSessionContext value={tracker.acquire}>
      <Profiler id='stream' onRender={onRender}>
        <Markdown text='Hello' streaming />
      </Profiler>
    </MarkdownSessionContext>,
  )

  commits = 0
  view.rerender(
    <MarkdownSessionContext value={tracker.acquire}>
      <Profiler id='stream' onRender={onRender}>
        <Markdown text='Hello **world' streaming />
      </Profiler>
    </MarkdownSessionContext>,
  )
  expect(commits).toBe(1)
  expect(view.container.querySelector('strong')?.textContent).toBe('world')

  view.rerender(
    <MarkdownSessionContext value={tracker.acquire}>
      <Profiler id='stream' onRender={onRender}>
        <Markdown text='Hello **world**!' streaming={false} />
      </Profiler>
    </MarkdownSessionContext>,
  )
  expect(commits).toBe(2)
  expect(tracker.handles).toHaveLength(1)
  expect(tracker.handles[0]?.updates).toBe(3)

  view.unmount()
  expect(tracker.handles[0]?.disposed).toBe(1)
})

test('a throwing subsequent update disposes the retained handle when the error boundary unmounts it', () => {
  const tracker = createTracker()
  let shouldThrow = false
  const flakyTransforms: readonly MarkdownTransform[] = [
    (blocks) => {
      if (shouldThrow) throw { name: 'SecondUpdateFailure', message: 'boom on update' }
      return blocks
    },
  ]

  const originalError = console.error
  console.error = () => {}
  try {
    const view = render(
      <ThrowBoundary>
        <MarkdownSessionContext value={tracker.acquire}>
          <Markdown text='**ok**' transforms={flakyTransforms} />
        </MarkdownSessionContext>
      </ThrowBoundary>,
    )
    expect(view.container.querySelector('strong')?.textContent).toBe('ok')
    expect(tracker.handles).toHaveLength(1)
    expect(tracker.handles[0]?.disposed).toBe(0)

    shouldThrow = true
    view.rerender(
      <ThrowBoundary>
        <MarkdownSessionContext value={tracker.acquire}>
          <Markdown text='**boom**' transforms={flakyTransforms} />
        </MarkdownSessionContext>
      </ThrowBoundary>,
    )
    expect(view.getByTestId('caught').textContent).toBe('caught')
    expect(tracker.handles[0]?.disposed).toBe(1)

    view.unmount()
    expect(tracker.handles[0]?.disposed).toBe(1)
  } finally {
    console.error = originalError
  }
})

test('superseded Suspense transition does not advance stateful transforms', async () => {
  const tracker = createTracker()
  let runs = 0
  const countingTransforms: readonly MarkdownTransform[] = [
    (blocks) => {
      runs += 1
      const currentRun = runs
      return mapBlockInlines(blocks, (inlines) =>
        mapInlineText(inlines, (value) => `${currentRun}:${value}`),
      )
    },
  ]
  const neverResolves = new Promise<void>(() => {})
  let updateState: ((next: { readonly text: string; readonly gate: boolean }) => void) | null = null

  function Gate({ active }: { readonly active: boolean }) {
    if (active) use(neverResolves)
    return null
  }

  function Harness() {
    const [state, setState] = useState({ text: 'initial', gate: false })
    updateState = setState
    return (
      <Suspense fallback={<div>loading</div>}>
        <MarkdownSessionContext value={tracker.acquire}>
          <Markdown text={state.text} transforms={countingTransforms} />
          <Gate active={state.gate} />
        </MarkdownSessionContext>
      </Suspense>
    )
  }

  const view = render(<Harness />)
  expect(view.container.textContent).toBe('1:initial')
  expect(runs).toBe(1)

  await act(async () => {
    startTransition(() => {
      updateState?.({ text: 'abandoned', gate: true })
    })
  })
  expect(view.container.textContent).toBe('1:initial')
  expect(runs).toBe(1)

  await act(async () => {
    updateState?.({ text: 'final', gate: false })
  })
  expect(view.container.textContent).toBe('2:final')
  expect(runs).toBe(2)

  view.unmount()
  expect(tracker.handles[0]?.disposed).toBe(1)
})

test('streaming updates with pureTransforms commit in a single render pass', () => {
  const tracker = createTracker()
  const upperTransforms: readonly MarkdownTransform[] = [
    (blocks) =>
      mapBlockInlines(blocks, (inlines) => mapInlineText(inlines, (value) => value.toUpperCase())),
  ]
  let commits = 0
  const onRender = () => {
    commits += 1
  }

  const view = render(
    <MarkdownSessionContext value={tracker.acquire}>
      <Profiler id='pure-stream' onRender={onRender}>
        <Markdown text='hello' transforms={upperTransforms} pureTransforms streaming />
      </Profiler>
    </MarkdownSessionContext>,
  )
  expect(view.container.textContent).toBe('HELLO')

  commits = 0
  view.rerender(
    <MarkdownSessionContext value={tracker.acquire}>
      <Profiler id='pure-stream' onRender={onRender}>
        <Markdown text='hello **world' transforms={upperTransforms} pureTransforms streaming />
      </Profiler>
    </MarkdownSessionContext>,
  )
  expect(commits).toBe(1)
  expect(view.container.querySelector('strong')?.textContent).toBe('WORLD')

  view.unmount()
  expect(tracker.handles[0]?.disposed).toBe(1)
})

test('replacing a session with an async acquirer clears stale rendered markdown until it resolves', async () => {
  const firstTracker = createTracker()
  const secondTracker = createTracker()
  const gate = deferred<MarkdownSession>()
  const asyncAcquire: MarkdownSessionAcquirer = () => gate.promise

  const view = render(
    <MarkdownSessionContext value={firstTracker.acquire}>
      <Markdown text='**stale**' />
    </MarkdownSessionContext>,
  )
  expect(view.container.querySelector('strong')?.textContent).toBe('stale')

  view.rerender(
    <MarkdownSessionContext value={asyncAcquire}>
      <Markdown text='**fresh**' />
    </MarkdownSessionContext>,
  )
  expect(firstTracker.handles[0]?.disposed).toBe(1)
  expect(view.container.textContent).toBe('')

  await act(async () => {
    gate.resolve(secondTracker.acquire())
    await Promise.resolve()
  })
  expect(view.container.querySelector('strong')?.textContent).toBe('fresh')

  view.unmount()
  expect(secondTracker.handles[0]?.disposed).toBe(1)
})

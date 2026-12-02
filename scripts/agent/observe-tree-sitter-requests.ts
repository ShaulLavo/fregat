export type ObservedTreeSitterWorkerRequest = {
  readonly at: number
  readonly type: string
  readonly runtimeSessionId?: string
  readonly themeName?: string
  readonly themeRevision?: string
}

/** Browser init script that records Tree-sitter worker document requests on `globalThis[storageKey]`. */
export function observeTreeSitterWorkerRequests(storageKey: string): void {
  const requests: ObservedTreeSitterWorkerRequest[] = []
  Reflect.set(globalThis, storageKey, requests)
  const NativeWorker = window.Worker
  const asRecord = (value: unknown): Record<string, unknown> =>
    value && typeof value === 'object' ? Object.fromEntries(Object.entries(value)) : {}
  const trackedTypes = new Set(['parse', 'edit', 'queryRange', 'disposeDocument'])

  window.Worker = class extends NativeWorker {
    override postMessage(message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
      const payload = asRecord(asRecord(message).payload)
      const type = typeof payload.type === 'string' ? payload.type : ''
      if (trackedTypes.has(type)) {
        const theme = asRecord(payload.theme)
        requests.push({
          at: performance.now(),
          type,
          runtimeSessionId:
            typeof payload.runtimeSessionId === 'string' ? payload.runtimeSessionId : undefined,
          themeName: typeof theme.themeName === 'string' ? theme.themeName : undefined,
          themeRevision: typeof theme.themeRevision === 'string' ? theme.themeRevision : undefined,
        })
      }
      if (Array.isArray(options)) return super.postMessage(message, options)
      super.postMessage(message, options)
    }
  }
}

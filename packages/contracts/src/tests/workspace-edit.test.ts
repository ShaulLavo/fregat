import { describe, expect, it } from 'vitest'

import type { BatchEditOperation, BatchEditRequest, BatchEditResult } from '../workspace-edit'

describe('batch edit contracts', () => {
  it('represents every readonly ordered batch operation', () => {
    const operations = [
      {
        expected: { kind: 'snapshot', mtimeMs: 1, version: 'sha256:before' },
        index: 0,
        kind: 'write',
        path: 'src/a.ts',
        text: 'after',
      },
      {
        destination: { kind: 'missing' },
        ignoreIfExists: false,
        index: 2,
        kind: 'create',
        overwrite: false,
        path: 'src/b.ts',
      },
      {
        destination: { kind: 'missing' },
        ignoreIfExists: false,
        index: 3,
        kind: 'rename',
        newPath: 'src/c.ts',
        oldPath: 'src/b.ts',
        overwrite: true,
        source: { kind: 'prior', operationIndex: 2 },
      },
      {
        destination: { kind: 'missing' },
        index: 4,
        kind: 'copy',
        newPath: 'src/d.ts',
        oldPath: 'src/c.ts',
        source: { kind: 'prior', operationIndex: 3 },
      },
      {
        expected: { kind: 'prior', operationIndex: 4 },
        ignoreIfNotExists: false,
        index: 5,
        kind: 'delete',
        path: 'src/d.ts',
        recursive: false,
      },
    ] as const satisfies readonly BatchEditOperation[]
    const request = {
      operations,
      workspace: 'project',
      writeId: 'd96f733e-61f8-42c4-b043-f18dc8cce052',
    } as const satisfies BatchEditRequest

    expect(request.operations.map((operation) => operation.kind)).toEqual([
      'write',
      'create',
      'rename',
      'copy',
      'delete',
    ])
  })

  it('represents applied and partial batch outcomes without file contents', () => {
    const applied = {
      applied: [
        {
          entries: [
            {
              exists: true,
              mtimeMs: 2,
              path: 'src/a.ts',
              size: 5,
              type: 'file',
              version: 'sha256:after',
            },
          ],
          index: 0,
          kind: 'write',
          path: 'src/a.ts',
        },
      ],
      entries: [
        {
          exists: true,
          mtimeMs: 2,
          path: 'src/a.ts',
          size: 5,
          type: 'file',
          version: 'sha256:after',
        },
      ],
      status: 'applied',
      writeId: 'write-1',
    } as const satisfies BatchEditResult

    const partial = {
      applied: applied.applied,
      entries: applied.entries,
      failed: {
        code: 'PERMISSION_DENIED',
        index: 1,
        kind: 'write',
        message: 'Access denied',
        path: 'src/b.ts',
      },
      status: 'partial',
      unattempted: [2],
      writeId: 'write-1',
    } as const satisfies BatchEditResult

    expect(applied.status).toBe('applied')
    expect(partial.status).toBe('partial')
    expect(partial.unattempted).toEqual([2])
  })
})

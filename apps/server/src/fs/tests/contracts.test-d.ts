import { expectTypeOf } from 'vitest'
import type * as v from 'valibot'
import type {
  BatchEditOperation,
  BatchEditRequest,
  WorkspaceResourcePrecondition,
} from '@workspace/contracts'
import type { BatchEditBody, batchEditOperationSchema } from '@workspace/contracts/transport'

type Operation = v.InferOutput<typeof batchEditOperationSchema>
type Precondition = Extract<Operation, { kind: 'delete' }>['expected']

expectTypeOf<BatchEditBody>().toExtend<BatchEditRequest>()
expectTypeOf<Operation>().toExtend<BatchEditOperation>()
expectTypeOf<Precondition>().toExtend<WorkspaceResourcePrecondition>()

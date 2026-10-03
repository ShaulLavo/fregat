import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarize } from './file-sync-capture.mjs'

const title =
  'recreates a deleted file after failed refetch and retained-data remount (dirty: false)'
const report = (status) => ({
  testResults: [
    {
      assertionResults: [
        { title, status, failureMessages: status === 'failed' ? ['5000ms timeout'] : [] },
      ],
    },
  ],
})

test('reports a passed baseline without inventing timing checkpoints', () => {
  const result = summarize('', report('passed'), { exitCode: 0 }, 'baseline')
  assert.equal(result.selectedCount, 1)
  assert.equal(result.selectedStatus, 'passed')
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.checkpoints, [])
})

test('retains a failed selected result and its first absent fixture boundary', () => {
  const result = summarize(
    '574 fixture {"step":"server fixture entered","elapsedMs":0}\n',
    report('failed'),
    { exitCode: 1 },
    'checkpoint',
  )
  assert.equal(result.selectedStatus, 'failed')
  assert.equal(result.exitCode, 1)
  assert.equal(result.firstMissingCheckpoint, 'factory imported')
  assert.deepEqual(result.failingTestMessages, ['5000ms timeout'])
})

test('classifies setup rejection and unselected tests as nonexecuted', () => {
  assert.equal(summarize('', null, null, 'checkpoint').selectedStatus, 'not-executed')
  assert.equal(summarize('', report('pending'), null, 'baseline').selectedCount, 0)
})

test('preserves process failures that do not produce a Vitest report', () => {
  const result = summarize(
    '',
    null,
    { exitCode: null, signal: 'SIGTERM', errorCode: 'ETIMEDOUT' },
    'checkpoint',
  )
  assert.equal(result.selectedStatus, 'result-unavailable')
  assert.equal(result.processStarted, true)
  assert.equal(result.signal, 'SIGTERM')
  assert.equal(result.errorCode, 'ETIMEDOUT')
  assert.equal(result.firstMissingCheckpoint, 'server fixture entered')
})

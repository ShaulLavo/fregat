import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { attachmentFilePath } from '../../attachments/store'
import { appendUserInputAttachmentPaths } from '../user-input-attachments'

const attachment = {
  type: 'image',
  id: 'answer-image',
  name: 'screenshot.png',
  mimeType: 'image/png',
  sizeBytes: 4,
} as const

let attachmentsDir = ''
let reference = ''

beforeEach(async () => {
  attachmentsDir = await mkdtemp(join(tmpdir(), 'user-input-attachments-'))
  const filePath = attachmentFilePath({ attachmentsDir, attachment })!
  await writeFile(filePath, 'blob')
  reference = `Attached image "screenshot.png": ${JSON.stringify(filePath)}`
})

afterEach(async () => {
  await rm(attachmentsDir, { recursive: true, force: true })
})

it('appends attachment references to each kind of answer', async () => {
  const attachments = {
    text: [attachment],
    list: [attachment],
    count: [attachment],
    none: [attachment],
  }
  const answers = { text: 'see image', list: ['a'], count: 3, none: '' }
  expect(await appendUserInputAttachmentPaths(answers, attachments, attachmentsDir)).toEqual({
    text: `see image\n\n${reference}`,
    list: ['a', reference],
    count: `3\n\n${reference}`,
    none: reference,
  })
})

import { chatCommandMetadata } from '@workspace/client-core/commands/chat'
import { workbenchCommandMetadata } from '@workspace/client-core/commands/workbench'
import {
  localCommandMetadata,
  questionCommandMetadata,
  terminalSendKeystrokeMetadata,
} from '@workspace/client-core/commands/node'

const baseMetadata = [
  chatCommandMetadata['chat.stashPrompt'],
  chatCommandMetadata['chat.sendMessage'],
  workbenchCommandMetadata['git.commit'],
  workbenchCommandMetadata['fileTree.rename'],
  workbenchCommandMetadata['terminal.close'],
  workbenchCommandMetadata['terminal.clear'],
  workbenchCommandMetadata['terminal.copy'],
  workbenchCommandMetadata['terminal.paste'],
  terminalSendKeystrokeMetadata,
]
type NodeCommandMetadata =
  | (typeof baseMetadata)[number]
  | (typeof questionCommandMetadata)[number]
  | (typeof localCommandMetadata)[number]
const selectedMetadata: readonly NodeCommandMetadata[] = baseMetadata
// The bus forwards these commands to mounted nodes synchronously.
export const nodeCommands = selectedMetadata
  .concat(questionCommandMetadata, localCommandMetadata)
  .map((command) => ({ ...command, execution: 'sync' as const }))

export const nodeCommandIds: ReadonlySet<string> = new Set(nodeCommands.map(({ id }) => id))

import { agentFixPrompt, type AgentErrorInput } from '@/lib/client-logging/agent-error-report'
import { copyTextToClipboard } from '@/lib/platform/clipboard'

type AgentDraftActions = {
  readonly canStartComposerDraftHere: () => boolean
  readonly startComposerDraftHere: (prompt: string) => Promise<boolean>
}

export function createAgentErrorActions(draft?: AgentDraftActions) {
  return {
    canOpenAgentChat: () => draft?.canStartComposerDraftHere() ?? false,
    async fixWithAgent(error: AgentErrorInput): Promise<'chat' | 'copied' | 'failed'> {
      const prompt = agentFixPrompt(error)
      if (await draft?.startComposerDraftHere(prompt)) return 'chat'

      return (await copyTextToClipboard(prompt, 'error report for an agent')) ? 'copied' : 'failed'
    },
  }
}

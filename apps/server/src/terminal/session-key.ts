import type { SessionId, WorktreeId } from '@workspace/contracts'

export function terminalSessionKey(
  worktreeId: WorktreeId,
  sessionId: string,
  agentSessionId?: SessionId,
) {
  return JSON.stringify([
    worktreeId,
    agentSessionId ? 'agent' : 'shell',
    agentSessionId ?? sessionId,
  ])
}

export function ownedByAgentSession(key: string, sessionId: SessionId) {
  const decoded = decodeSessionKey(key)
  return decoded?.kind === 'agent' && decoded.sessionId === sessionId
}

export function decodeSessionKey(
  key: string,
): { worktreeId: WorktreeId; kind: 'shell' | 'agent'; sessionId: string } | null {
  try {
    const parsed: unknown = JSON.parse(key)
    if (!Array.isArray(parsed) || parsed.length !== 3) return null
    const [worktreeId, kind, id] = parsed as unknown[]
    if (typeof worktreeId !== 'string' || typeof id !== 'string') return null
    if (kind !== 'shell' && kind !== 'agent') return null
    return { worktreeId: worktreeId as WorktreeId, kind, sessionId: id }
  } catch {
    return null
  }
}

const RECEIPT_BY_DECISION: Record<string, string> = {
  accept: 'Allowed once',
  acceptForSession: 'Allowed for this session',
  acceptAlwaysInProject: 'Always allowed in this project',
  acceptAlways: 'Always allowed',
  decline: 'Denied',
  cancel: 'Cancelled',
}

/** The transcript's record of what was decided for one approval. */
export function approvalReceiptTitle(payload: Record<string, unknown>) {
  if (payload.resolution === 'stale') return 'Answer not used'
  if (payload.resolution === 'ended') return 'Ended unanswered'
  if (typeof payload.decision !== 'string') return 'Ended unanswered'

  return RECEIPT_BY_DECISION[payload.decision] ?? 'Answered'
}

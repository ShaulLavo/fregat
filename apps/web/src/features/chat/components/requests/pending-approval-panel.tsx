import { WarningCircleIcon } from '@phosphor-icons/react'

import { PendingApprovalActions } from '@/features/chat/components/requests/pending-approval-actions'
import { PendingApprovalArgs } from '@/features/chat/components/requests/pending-approval-args'
import { usePendingRequests } from '@/features/chat/hooks/use-pending-requests'
import { approvalTitle, detailLabel } from '@/features/chat/utils/requests/approval-presentation'
import { nonEmpty } from '@workspace/utils/strings'

export function PendingApprovalPanel() {
  const { pendingApprovals } = usePendingRequests()
  const approval = pendingApprovals[0]
  if (!approval) return null

  return (
    <div
      aria-label='Pending approvals'
      className='shrink-0 px-(--density-control-padding-x) pb-(--density-section-gap)'
      role='alert'
    >
      <section
        aria-label={approvalTitle(approval.requestKind)}
        className='bg-card mx-auto flex max-w-3xl flex-col gap-(--density-control-gap) rounded-lg p-(--density-section-padding)'
      >
        <div className='flex min-w-0 items-center gap-2'>
          <WarningCircleIcon
            aria-hidden='true'
            className='text-warning size-(--icon-size-sm) shrink-0'
          />
          <span className='text-foreground flex-1 text-xs font-medium'>
            {approvalTitle(approval.requestKind)}
          </span>
          {pendingApprovals.length > 1 ? (
            <span className='text-muted-foreground text-3xs shrink-0 tabular-nums'>
              1/{pendingApprovals.length}
            </span>
          ) : null}
        </div>
        {approval.args.length > 0 ? (
          <PendingApprovalArgs args={approval.args} label={detailLabel(approval.requestKind)} />
        ) : (
          <pre
            aria-label={detailLabel(approval.requestKind)}
            className='focus-ring text-foreground text-2xs max-h-20 overflow-auto overscroll-contain rounded-md font-mono leading-relaxed whitespace-pre outline-none'
            tabIndex={0}
          >
            {nonEmpty(approval.detail) ?? approvalTitle(approval.requestKind)}
          </pre>
        )}
        <PendingApprovalActions requestId={approval.requestId} options={approval.options} />
      </section>
    </div>
  )
}

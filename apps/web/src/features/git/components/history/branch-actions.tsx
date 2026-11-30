import { PullRequestDiscussion } from '@/features/git/components/pull-request/pull-request-discussion'
import { Spinner } from '@workspace/ui/components/spinner'
import {
  ArrowSquareOutIcon,
  CloudArrowUpIcon,
  GitPullRequestIcon,
  UploadSimpleIcon,
} from '@phosphor-icons/react'
import { useMemo, useState } from 'react'
import type {
  GitBranchRemoteState,
  GitPullRequest,
  GitPullRequestState,
} from '@workspace/contracts'

import { useHeldUntilReady } from '@/hooks/use-held-until-ready'
import { useBranchRemoteState } from '@/features/git/hooks/use-branch-remote-state'
import { useCreatePullRequestMutation } from '@/features/git/hooks/use-create-pull-request-mutation'
import { usePullRequestState } from '@/features/git/hooks/pull-request/use-pull-request-state'
import { usePushAndOpenPullRequestMutation } from '@/features/git/hooks/use-push-and-open-pull-request-mutation'
import { usePushRemoteMutation } from '../../hooks/use-push-remote-mutation'
import { Button, buttonVariants } from '@workspace/ui/components/button'
import { cn } from '@workspace/ui/lib/utils'
import { changeRequestLabel } from '@/features/git/utils/forge-terms'
import { PublishRepositoryDialog } from '@/features/git/components/publish-repository-dialog'
import { PullRequestLookupRetry } from '@/features/git/components/pull-request/pull-request-lookup-retry'

/**
 * Publish, push and open-a-pull-request, in the header where the branch already
 * is. Everything here is conditional on what the branch actually needs: a branch
 * with nothing to push shows no push button, and Create is offered only when we
 * were able to ask the forge and it said there is none.
 */
export function BranchActions({
  pullRequestTitle: nextTitle,
  rootPath: nextRootPath,
}: {
  /** What a new pull request is called. The session's own title, not the branch. */
  readonly pullRequestTitle: string
  readonly rootPath: string
}) {
  const branch = useBranchRemoteState(nextRootPath)
  const pullRequest = usePullRequestState(nextRootPath)
  // Publishing a repository needs only local git; remote actions also need the forge's answer.
  const loading =
    branch.isPending ||
    (Boolean(branch.data?.branch && branch.data.hasRemote) && pullRequest.isPending)
  // useHeldUntilReady needs stable identity when React retries a render.
  const next = useMemo(
    () => ({
      rootPath: nextRootPath,
      pullRequestTitle: nextTitle,
      state: branch.data,
      pullRequestState: pullRequest.isSuccess ? pullRequest.data : undefined,
      requestLabel: changeRequestLabel(pullRequest.data?.forge),
    }),
    [nextRootPath, nextTitle, branch.data, pullRequest.data, pullRequest.isSuccess],
  )
  const { rootPath, pullRequestTitle, state, pullRequestState, requestLabel } = useHeldUntilReady(
    next,
    !loading,
  )
  const push = usePushRemoteMutation(rootPath)
  const createPullRequest = useCreatePullRequestMutation(rootPath)
  const ship = usePushAndOpenPullRequestMutation(rootPath, requestLabel)
  const [publishing, setPublishing] = useState<string | null>(null)
  const spinner = loading ? <Spinner label='Loading branch actions' size='xs' /> : null
  if (!state?.branch) return spinner
  if (!state.hasRemote)
    return (
      <span className='flex shrink-0 items-center gap-1' data-branch-actions={rootPath}>
        {spinner}
        <Button
          disabled={loading}
          className='text-2xs'
          size='sm'
          type='button'
          variant='ghost'
          onClick={() => setPublishing(rootPath)}
        >
          <CloudArrowUpIcon className='size-(--icon-size-sm)' />
          Publish repository
        </Button>
        <PublishRepositoryDialog
          open={publishing !== null}
          onOpenChange={(open) => setPublishing(open ? rootPath : null)}
          rootPath={publishing ?? rootPath}
        />
      </span>
    )

  return (
    <span className='flex shrink-0 items-center gap-1' data-branch-actions={rootPath}>
      {spinner}
      {pushLabel(state) ? (
        <Button
          className='text-2xs'
          disabled={loading || push.isPending}
          size='sm'
          type='button'
          variant='ghost'
          onClick={() => push.mutate()}
        >
          {push.isPending ? <Spinner /> : <UploadSimpleIcon className='size-(--icon-size-sm)' />}
          {pushLabel(state)}
        </Button>
      ) : null}
      {canShip(state, pullRequestState) ? (
        <Button
          className='text-2xs'
          disabled={loading || ship.isPending || push.isPending}
          size='sm'
          type='button'
          variant='ghost'
          onClick={() => ship.mutate({ title: pullRequestTitle })}
        >
          {ship.isPending ? <Spinner /> : <GitPullRequestIcon className='size-(--icon-size-sm)' />}
          Push and open {requestLabel.toLowerCase()}
        </Button>
      ) : null}
      {pullRequestState?.pullRequest ? (
        // buttonVariants rather than <Button render={<a />}>: Base UI's Button stamps
        // type/role onto whatever it renders, which would cost this link its link semantics.
        <a
          data-feedback='tap'
          className={cn(
            buttonVariants({ size: 'sm', variant: 'ghost' }),
            'text-2xs',
            pullRequestToneClass(pullRequestState.pullRequest.state),
          )}
          href={pullRequestState.pullRequest.url}
          rel='noreferrer'
          target='_blank'
        >
          <GitPullRequestIcon className='size-(--icon-size-sm)' />
          <span className='font-mono tabular-nums'>#{pullRequestState.pullRequest.number}</span>
          <ArrowSquareOutIcon className='size-(--icon-size-sm) opacity-60' />
        </a>
      ) : null}
      {pullRequestState?.pullRequest ? (
        <PullRequestDiscussion
          rootPath={rootPath}
          number={pullRequestState.pullRequest.number}
          url={pullRequestState.pullRequest.url}
        />
      ) : null}
      <PullRequestLookupRetry requestLabel={requestLabel} rootPath={rootPath} />
      {canCreatePullRequest(state, pullRequestState) ? (
        <Button
          className='text-2xs'
          disabled={loading || createPullRequest.isPending}
          size='sm'
          type='button'
          variant='ghost'
          onClick={() => createPullRequest.mutate({ title: pullRequestTitle })}
        >
          <GitPullRequestIcon className='size-(--icon-size-sm)' />
          {requestLabel}
        </Button>
      ) : null}
    </span>
  )
}

/**
 * A branch nobody has pushed needs publishing even with nothing ahead — its
 * upstream does not exist yet, which is a different job from sending commits.
 */
function pushLabel(state: GitBranchRemoteState) {
  if (!state.hasUpstream) return 'Push branch'
  if (state.ahead > 0) return `Push ${state.ahead}`

  return null
}

/**
 * Only when the forge actually answered. `support` short of `ready` means we could
 * not ask, and offering Create then is how someone ends up trying to open a
 * second pull request for a branch that already has one.
 */
function canCreatePullRequest(
  branch: GitBranchRemoteState,
  pullRequest: GitPullRequestState | undefined,
) {
  // Commits still to send make it Push and open's job.
  if (!branch.hasUpstream || pushLabel(branch)) return false

  return pullRequest?.support === 'ready' && !pullRequest.pullRequest
}

/** Commits to send and a forge that says there is no pull request yet: one click does both. */
function canShip(branch: GitBranchRemoteState, pullRequest: GitPullRequestState | undefined) {
  if (!pushLabel(branch)) return false

  return pullRequest?.support === 'ready' && !pullRequest.pullRequest
}

function pullRequestToneClass(state: GitPullRequest['state']) {
  if (state === 'merged') return 'text-info'
  if (state === 'closed') return 'text-muted-foreground'

  return 'text-success'
}

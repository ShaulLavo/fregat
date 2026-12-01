import type * as v from 'valibot'
import type { WorkspaceIndexReadiness } from '../fs-info'
import type { Drive, ProjectFolder, TextHeadResult, UserPlace } from '../fs-transport'
import type {
  GitBaseRefChoicesResult,
  GitBranchDiffResult,
  GitBranchRemoteState,
  GitBranchesResult,
  GitCommitDetails,
  GitCommitResult,
  GitFileDiff,
  GitHistoryPage,
  GitPublishResult,
  GitPullRequestActivity,
  GitPullRequestCommentResult,
  GitPullRequestComments,
  GitPullRequestCreateResult,
  GitPullRequestReviewResult,
  GitPullRequestState,
  GitPushResult,
  GitRepositoryInfo,
  GitShipResult,
  GitStatusResult,
  GitWorktree,
} from '../git'
import type { LspMatch, LspNegotiatedSemanticTokens } from '../lsp-protocol'
import type { NativePickerResult } from '../native-picker'
import type {
  TerminalClearInput,
  TerminalHostHello,
  TerminalKillInput,
  TerminalRestartInput,
} from '../terminal'
import type { FileSystemEntryMetadata, FileTreeResult, TreeEntry } from '../tree-entry'
import type { WorkspaceAddress, WorkspaceRootEntry } from '../workspace-address'
import type { BatchEditResult } from '../workspace-edit'
import type { lspMatchQuerySchema } from './domain-schemas'
import type {
  batchEditBodySchema,
  copyBodySchema,
  createFileBodySchema,
  createFolderBodySchema,
  deleteBodySchema,
  eventsQuerySchema,
  headQuerySchema,
  languageCensusQuerySchema,
  localPathQuerySchema,
  lookupWorkspaceAddressesBodySchema,
  openWorkspaceRootBodySchema,
  pathQuerySchema,
  readQuerySchema,
  readRangeQuerySchema,
  readSessionParamsSchema,
  recentsQuerySchema,
  recordRecentBodySchema,
  registerWorkspaceAddressBodySchema,
  renameBodySchema,
  searchQuerySchema,
  treeQuerySchema,
  workspaceAddressParamsSchema,
  writeQuerySchema,
} from './fs-schemas'
import type {
  GitCommitMessageResult,
  gitApplyPatchBodySchema,
  gitBlobDiffQuerySchema,
  gitBranchDiffQuerySchema,
  gitCheckoutBodySchema,
  gitCloneBodySchema,
  gitCommitBodySchema,
  gitCreateBranchBodySchema,
  gitCreatePullRequestBodySchema,
  gitDiffQuerySchema,
  gitFileQuerySchema,
  gitHistoryBodySchema,
  gitHistoryCommitQuerySchema,
  gitPathBodySchema,
  gitPathQuerySchema,
  gitPathsBodySchema,
  gitPublishBodySchema,
  gitPullRequestCommentBodySchema,
  gitPullRequestCommentsQuerySchema,
  gitPullRequestReviewBodySchema,
  gitStatusQuerySchema,
} from './git-schemas'
import type { RouteEndpoint, ValidatedResponse, WsEndpoint } from './schema'

type FsWriteResult = FileSystemEntryMetadata

export type FsTransportRoutes = {
  fs: {
    places: {
      get: RouteEndpoint<{
        response: ValidatedResponse<{
          drives: Drive[]
          places: UserPlace[]
          projects: ProjectFolder[]
        }>
      }>
    }
    stat: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof pathQuerySchema>
        response: ValidatedResponse<FileSystemEntryMetadata>
      }>
    }
    'stat-local': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof localPathQuerySchema>
        response: ValidatedResponse<FileSystemEntryMetadata>
      }>
    }
    tree: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof treeQuerySchema>
        response: ValidatedResponse<FileTreeResult>
      }>
    }
    head: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof headQuerySchema>
        response: ValidatedResponse<TextHeadResult>
      }>
    }
    read: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof readQuerySchema>
        response: ValidatedResponse<Response>
      }>
    }
    'read-session': {
      post: RouteEndpoint<{
        query: v.InferOutput<typeof pathQuerySchema>
        response: ValidatedResponse<{
          id: string
          revision: string
          byteLength: number
          maxRangeBytes: number
        }>
      }>
      ':id': {
        get: RouteEndpoint<{
          params: v.InferOutput<typeof readSessionParamsSchema>
          query: v.InferOutput<typeof readRangeQuerySchema>
          response: ValidatedResponse<Response>
        }>
        delete: RouteEndpoint<{
          params: v.InferOutput<typeof readSessionParamsSchema>
          response: ValidatedResponse<{ closed: boolean }>
        }>
      }
    }
    blob: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof pathQuerySchema>
        response: ValidatedResponse<Response>
      }>
    }
    search: {
      events: {
        get: RouteEndpoint<{
          query: v.InferOutput<typeof searchQuerySchema>
          response: ValidatedResponse<Response>
        }>
      }
    }
    events: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof eventsQuerySchema>
        response: ValidatedResponse<Response>
      }>
    }
    'workspace-index': {
      languages: {
        get: RouteEndpoint<{
          query: v.InferOutput<typeof languageCensusQuerySchema>
          response: ValidatedResponse<{
            counts: Record<string, number>
            readiness: WorkspaceIndexReadiness
            scanRoot: string | null
          }>
        }>
      }
    }
    recents: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof recentsQuerySchema>
        response: ValidatedResponse<{ entries: TreeEntry[] }>
      }>
      post: RouteEndpoint<{
        body: v.InferOutput<typeof recordRecentBodySchema>
        response: ValidatedResponse<TreeEntry>
      }>
    }
    'workspace-root': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof openWorkspaceRootBodySchema>
        response: ValidatedResponse<{ entry: WorkspaceRootEntry }>
      }>
    }
    'workspace-address': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof registerWorkspaceAddressBodySchema>
        response: ValidatedResponse<WorkspaceAddress>
      }>
      ':id': {
        get: RouteEndpoint<{
          params: v.InferOutput<typeof workspaceAddressParamsSchema>
          response: ValidatedResponse<WorkspaceAddress>
        }>
      }
    }
    'workspace-addresses': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof lookupWorkspaceAddressesBodySchema>
        response: ValidatedResponse<{
          entries: { path: string; address: WorkspaceAddress | null }[]
        }>
      }>
    }
    write: {
      post: RouteEndpoint<{
        query: v.InferOutput<typeof writeQuerySchema>
        response: ValidatedResponse<FsWriteResult>
      }>
    }
    'create-file': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof createFileBodySchema>
        response: ValidatedResponse<FsWriteResult>
      }>
    }
    'create-folder': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof createFolderBodySchema>
        response: ValidatedResponse<TreeEntry>
      }>
    }
    rename: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof renameBodySchema>
        response: ValidatedResponse<FileSystemEntryMetadata>
      }>
    }
    copy: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof copyBodySchema>
        response: ValidatedResponse<FileSystemEntryMetadata>
      }>
    }
    delete: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof deleteBodySchema>
        response: ValidatedResponse<{ path: string; deleted: true }>
      }>
    }
    'batch-edit': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof batchEditBodySchema>
        response: ValidatedResponse<BatchEditResult>
      }>
    }
    'native-picker': {
      post: RouteEndpoint<{
        response: { 200: NativePickerResult }
      }>
    }
  }
}

export type GitTransportRoutes = {
  git: {
    history: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitHistoryBodySchema>
        response: ValidatedResponse<GitHistoryPage>
      }>
      commit: {
        get: RouteEndpoint<{
          query: v.InferOutput<typeof gitHistoryCommitQuerySchema>
          response: ValidatedResponse<GitCommitDetails>
        }>
      }
    }
    repo: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof gitPathQuerySchema>
        response: ValidatedResponse<{ repository: GitRepositoryInfo | null }>
      }>
    }
    status: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof gitStatusQuerySchema>
        response: ValidatedResponse<GitStatusResult>
      }>
    }
    diff: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof gitDiffQuerySchema>
        response: ValidatedResponse<GitFileDiff[]>
      }>
      blob: {
        get: RouteEndpoint<{
          query: v.InferOutput<typeof gitBlobDiffQuerySchema>
          response: ValidatedResponse<GitFileDiff[]>
        }>
      }
    }
    file: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof gitFileQuerySchema>
        response: ValidatedResponse<{ content: string; path: string; ref: string }>
      }>
    }
    branches: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof gitPathQuerySchema>
        response: ValidatedResponse<GitBranchesResult>
      }>
    }
    'base-refs': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof gitPathQuerySchema>
        response: ValidatedResponse<GitBaseRefChoicesResult>
      }>
    }
    'branch-diff': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof gitBranchDiffQuerySchema>
        response: ValidatedResponse<GitBranchDiffResult>
      }>
    }
    'branch-remote-state': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof gitPathQuerySchema>
        response: ValidatedResponse<GitBranchRemoteState>
      }>
    }
    worktrees: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof gitPathQuerySchema>
        response: ValidatedResponse<(GitWorktree & { baseBranch: string | null })[]>
      }>
    }
    stage: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitPathsBodySchema>
        response: ValidatedResponse<GitStatusResult>
      }>
    }
    unstage: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitPathsBodySchema>
        response: ValidatedResponse<GitStatusResult>
      }>
    }
    discard: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitPathsBodySchema>
        response: ValidatedResponse<GitStatusResult>
      }>
    }
    'apply-patch': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitApplyPatchBodySchema>
        response: ValidatedResponse<GitStatusResult>
      }>
    }
    commit: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitCommitBodySchema>
        response: ValidatedResponse<GitCommitResult>
      }>
    }
    'commit-message': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitPathBodySchema>
        response: ValidatedResponse<GitCommitMessageResult>
      }>
    }
    'commit-stream': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitCommitBodySchema>
        response: ValidatedResponse<Response>
      }>
    }
    'clone-stream': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitCloneBodySchema>
        response: ValidatedResponse<Response>
      }>
    }
    checkout: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitCheckoutBodySchema>
        response: ValidatedResponse<GitStatusResult>
      }>
    }
    'create-branch': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitCreateBranchBodySchema>
        response: ValidatedResponse<GitBranchesResult>
      }>
    }
    fetch: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitPathBodySchema>
        response: ValidatedResponse<{ output: string; repository: GitRepositoryInfo }>
      }>
    }
    submodules: {
      init: {
        post: RouteEndpoint<{
          body: v.InferOutput<typeof gitPathBodySchema>
          response: ValidatedResponse<GitStatusResult>
        }>
      }
    }
    pull: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitPathBodySchema>
        response: ValidatedResponse<{ output: string; repository: GitRepositoryInfo }>
      }>
    }
    push: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitPathBodySchema>
        response: ValidatedResponse<GitPushResult>
      }>
    }
    publish: {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitPublishBodySchema>
        response: ValidatedResponse<GitPublishResult>
      }>
    }
    'pull-request': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof gitPathQuerySchema>
        response: ValidatedResponse<GitPullRequestState>
      }>
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitCreatePullRequestBodySchema>
        response: ValidatedResponse<GitPullRequestCreateResult>
      }>
      activity: {
        get: RouteEndpoint<{
          query: v.InferOutput<typeof gitPullRequestCommentsQuerySchema>
          response: ValidatedResponse<GitPullRequestActivity>
        }>
      }
      comments: {
        get: RouteEndpoint<{
          query: v.InferOutput<typeof gitPullRequestCommentsQuerySchema>
          response: ValidatedResponse<GitPullRequestComments>
        }>
      }
      comment: {
        post: RouteEndpoint<{
          body: v.InferOutput<typeof gitPullRequestCommentBodySchema>
          response: ValidatedResponse<GitPullRequestCommentResult>
        }>
      }
      review: {
        post: RouteEndpoint<{
          body: v.InferOutput<typeof gitPullRequestReviewBodySchema>
          response: ValidatedResponse<GitPullRequestReviewResult>
        }>
      }
    }
    'push-and-pull-request': {
      post: RouteEndpoint<{
        body: v.InferOutput<typeof gitCreatePullRequestBodySchema>
        response: ValidatedResponse<GitShipResult>
      }>
    }
  }
}

export type LspTransportRoutes = {
  lsp: {
    subscribe: WsEndpoint
    match: {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof lspMatchQuerySchema>
        response: ValidatedResponse<LspMatch[]>
      }>
    }
    'semantic-tokens': {
      get: RouteEndpoint<{
        query: v.InferOutput<typeof lspMatchQuerySchema>
        response: ValidatedResponse<{
          negotiated: LspNegotiatedSemanticTokens | null
          root: string
          serverId: string
        } | null>
      }>
    }
  }
}

export type TerminalTransportRoutes = {
  terminal: {
    subscribe: WsEndpoint
    health: {
      get: RouteEndpoint<{
        response: { 200: TerminalHostHello }
      }>
    }
    restart: {
      post: RouteEndpoint<{
        body: TerminalRestartInput
        response: ValidatedResponse<{ restarted: boolean }>
      }>
    }
    clear: {
      post: RouteEndpoint<{
        body: TerminalClearInput
        response: ValidatedResponse<{ cleared: boolean }>
      }>
    }
    kill: {
      post: RouteEndpoint<{
        body: TerminalKillInput
        response: ValidatedResponse<{ killed: boolean }>
      }>
    }
  }
}

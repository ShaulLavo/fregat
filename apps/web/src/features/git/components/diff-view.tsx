import { createStackedProjection } from '@singapore-editor/diff'
import { Alert } from '@workspace/ui/components/alert'
import { useDiffReloadView } from '@/features/git/hooks/use-diff-reload-view'
import { diffDocumentQueryKey } from '@/features/git/utils/diff-document-query'
import { filesystemPath } from '@/lib/documents/utils/identity'
import { useRef } from 'react'

import { DiffEditor } from '@/features/editor/components/diff-editor'
import { snapshotDiffAttachment } from '@/lib/comparisons/diff-attachment'
import { EditorTabPlaceholder } from '@/features/editor/components/tab-placeholder'
import { useDiffLanguageContext } from '@/features/editor/hooks/use-diff-language-context'
import { useTabPresentation } from '@/features/editor/hooks/use-tab-presentation'
import type { DiffLanguageHost } from '@/features/editor/utils/language/diff-language-context'
import type { FilesystemPath, GitComparison, TabId } from '@/lib/documents/utils/types'
import { useDiffDocumentDiffs } from '../hooks/use-diff-document-diffs'
import { useSnapshotComparison } from '@/features/git/hooks/use-snapshot-comparison'
import { diffFileNotice, emptyDiffNotice, unrenderableDiffNotice } from '../utils/diff-presentation'
import { renderableDiffFile } from '@workspace/client-core/git/diff-files'
import { DiffLineCommentAction } from './diff-line-comment-action'
import { DiffNotice } from './diff-notice'
import { DiffBanner } from './diff-banner'
import { useSettingValue } from '@/hooks/use-setting-value'
import { nonEmpty } from '@workspace/utils/strings'

/**
 * Renders a `git-diff:` document as real editors carrying the diff plugin, so a
 * diff gets the same tree-sitter highlighting, theming and virtualized scrolling
 * a file does. Snapshot ids (the git panel) resolve to one file; checkpoint ids
 * resolve to one file for a `file` scope and to every touched file for a `turn`
 * or `session` scope.
 */
export function DiffView({
  comparison,
  languageHost,
  rootPath,
  tabId,
}: {
  comparison: GitComparison
  languageHost: DiffLanguageHost
  rootPath: FilesystemPath
  tabId?: TabId
}) {
  const query = useDiffDocumentDiffs(comparison)
  const { diffs } = query
  const adoption = useSnapshotComparison(comparison, rootPath, diffs, query.pending, tabId)
  const source = adoption.read
  const failure = query.failure ?? adoption.failure
  const pending = query.pending || (!source && !failure)
  const mode = useSettingValue('editor.diff.viewMode')
  const containerRef = useRef<HTMLDivElement | null>(null)
  // One store, read by both split panes and by the comment layer. The layer does
  // not keep a copy of which regions are open — the mirror it used to keep was
  // keyed by hunk ordinal, which a trailing-tail region does not have.
  const presentation = useTabPresentation(tabId)
  const input =
    source?.input.kind === 'snapshot' || source?.input.kind === 'checkpoint' ? source.input : null
  const files = input?.display ?? []
  // A file with hunks wins; a hunkless one is drawn only when it carries whole-file text, which is
  // what a pure rename looks like once the server sends the blob. A binary entry has neither and
  // still falls through to a notice — "we got diffs" is not the same as "there is something to
  // draw".
  //
  // One pass over the whole list rather than a `some` beside a `files[0]`: those are two decisions
  // that have to agree and nothing made them. The file list is off either way for a multi-file
  // diff, so a checkpoint diff touching several files deliberately shows one.
  const file = renderableDiffFile(files)
  const attachment = snapshotDiffAttachment(source, file)
  const snapshotInput = input?.kind === 'snapshot' ? input : null
  const checkpointChild =
    input?.kind === 'checkpoint'
      ? (input.files.find(
          (entry) => entry.kind !== 'no-text' && file !== null && entry.display.includes(file),
        ) ?? null)
      : null
  const reloadIdentity =
    comparison.kind === 'snapshot'
      ? snapshotInput && {
          kind: 'snapshot' as const,
          target: snapshotInput.comparison.target,
          revision: snapshotInput.revision,
        }
      : checkpointChild && {
          kind: 'checkpoint' as const,
          identity: JSON.stringify([
            diffDocumentQueryKey(comparison),
            checkpointChild.path,
            checkpointChild.kind,
            checkpointChild.revision,
            checkpointChild.hunks.map((hunk) => hunk.id),
          ]),
        }
  useDiffReloadView(reloadIdentity, diffs, attachment, presentation)
  // What an editor tab currently holds for this path, if anything. That is the only text a
  // language server can be asked about, and comparing it to the diff's new side is what makes an
  // answer true — see `diffQueryTargetAt`. Called before the early returns below: hooks are not
  // conditional.
  // Only an unstaged working-tree diff draws the file as it is on disk; a staged diff draws the
  // index blob and a checkpoint a historical commit. That decides whether the new side may be
  // published to the language server under the file's own uri.
  const languagePath = nonEmpty(file?.newPath) ?? nonEmpty(file?.path)
  const languageServer = useDiffLanguageContext(
    languagePath === null ? null : filesystemPath(languagePath),
    rootPath,
    comparison.kind === 'snapshot' &&
      comparison.target.kind === 'moving' &&
      comparison.target.changeSource === 'worktree',
    languageHost,
  )

  if (!pending && !failure && (input?.files.length ?? diffs.length) === 0) {
    return (
      <EditorTabPlaceholder tabId={tabId}>
        <DiffNotice message={emptyDiffNotice(comparison, rootPath)} />
      </EditorTabPlaceholder>
    )
  }
  if (!pending && !failure && !file) {
    return (
      <EditorTabPlaceholder tabId={tabId}>
        <DiffNotice message={unrenderableDiffNotice(diffs, comparison, rootPath)} />
      </EditorTabPlaceholder>
    )
  }

  const notice = file ? diffFileNotice(file, rootPath) : null

  return (
    <div
      aria-busy={pending || undefined}
      className='relative flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden'
    >
      {failure ? (
        <Alert className='bg-popover-solid text-destructive absolute right-2 bottom-2 z-10 max-w-sm'>
          {failure}
        </Alert>
      ) : null}
      {notice ? <DiffBanner notice={notice} /> : null}
      {/* The ref is on the panes and not on the wrapper the toolbar shares: the
          comment layer listens for `mousedown` in capture, and a press on its own
          "Ask" button would otherwise clear the selection before the click landed. */}
      <div className='min-h-0 w-full min-w-0 flex-1' ref={containerRef}>
        <DiffEditor
          attachment={attachment}
          failure={failure}
          languageServer={file ? languageServer : null}
          mode={mode}
          presentation={presentation}
          tabId={tabId}
        />
      </div>
      {file ? (
        <DiffLineCommentAction
          file={file}
          hostRef={containerRef}
          key={file.path}
          getStackedRows={() => {
            const stacked = presentation.diffPanes.stacked.plugin?.getPaneProjection('modified')
            if (stacked) return stacked.rows
            const activeFile = presentation.diffFile ?? file
            return createStackedProjection(activeFile, {
              expandedRegions: presentation.regions.getExpandedRegions(),
            }).rows
          }}
          rootPath={rootPath}
        />
      ) : null}
    </div>
  )
}

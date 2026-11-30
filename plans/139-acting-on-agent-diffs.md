# Plan 139: Act on the agent's diff

## Status and authorization

- Status: DONE except as noted, 2026-09-25 (completion wave, lane L8): phases 1, 2, 3 and 6
  landed; review mode and second-model review moved to Plan 169; comment re-anchoring is left
  (Phase 3 note). Delete this plan once the owner checks pass.
- Priority: P1. `.internal/product-vision.md` makes the diff the reviewable artifact under every
  harness, and today it ends in a view the user cannot act on.
- Effort: L overall. Risk: MED — per-hunk undo writes to a worktree an agent may still be
  writing to.
- Planned at: Platform `c2af88b4`, 2026-09-24. Origin: the 2026-09-24 reference survey (VS Code
  chat editing, Void, Orca, Codex app-server, OpenCode, Copilot review, pstack `interrogate`).
- Work in the current checkout; no branches, worktrees, commits, pushes or PRs unless separately
  requested.

## Outcome

After a turn, the user steps through what the agent changed and undoes any single hunk or file
without reverting the whole turn. They leave several line-anchored comments across the diff and
send them to the agent as one message. They can ask an agent — the same one or a second model —
to review a change, and the findings land as comments on the diff lines they refer to. A proposed
plan takes the same line comments before it is approved.

## What exists today

- Checkpoints are git refs per turn: `refs/platform/checkpoints/<session>/turn/<n>`
  (`apps/server/src/orchestration/checkpoint-refs.ts`). Turn diffs are read through
  `orchestration/checkpoint-diff-query.ts` and `apps/web/src/features/chat/utils/checkpoint-diff-query.ts`.
- Turn files are a read-only list: `apps/web/src/features/chat-mode/components/stage/turn-files.tsx`
  renders `GitFileRow`s; `features/chat/hooks/use-open-checkpoint-diff-document.ts` opens the
  diff.
- Undo is whole-turn only: `features/chat/components/checkpoint-revert-dialog.tsx` →
  `session.checkpoint-revert-requested` → `revertCheckpoint` in
  `apps/server/src/orchestration/provider-command-reactor.ts:536`, which runs
  `assertRewindIsolation` and `git.restoreRef`.
- A reverse-patch primitive exists with no client caller: `POST /git/apply-patch`
  (`apps/server/src/git/routes.ts:94`) → `GitService.applyPatch` (`git/service.ts:467`) runs
  `git apply [--cached] [--reverse]`.
- Diff line comments attach one range at a time:
  `features/git/components/diff-line-comment-action.tsx` calls `attachText` from
  `features/chat/hooks/use-attach-to-composer.ts`. That cross-feature import is frozen in
  `scripts/lint/web-feature-allow.json` with a "move to lib" reason.
- Plans: `features/chat/components/proposed-plan-card.tsx` offers copy and download;
  `plan-follow-up-banner.tsx` offers implementation. No line feedback.
- Review: Codex `review/start` is not in the generated method list
  (`apps/server/src/provider/adapters/codex-protocol/generate.ts`). A second model is used only
  for commit messages, via `apps/server/src/provider/text-generation.ts`.
- Scenarios to extend: `checkpoint-rewind`, `checkpoint-states`, `git-diff-line-comment`
  (`scripts/agent/scenarios/`).

## What the references do

| Reference | Feature                                                       | Paths                                                                                                               |
| --------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| VS Code   | Keep/undo per hunk and file, "n of m" stepping, overlay       | `src/vs/workbench/contrib/chat/browser/chatEditing/` (`chatEditingEditorOverlay.ts`, `chatEditingEditorActions.ts`) |
| VS Code   | Line-anchored feedback on a plan                              | `src/vs/workbench/contrib/chat/browser/planReviewFeedback/`                                                         |
| Void      | Accept/reject diff zones and a command bar                    | `src/vs/workbench/contrib/void/browser/editCodeService.ts`, `voidCommandBarService.ts`                              |
| Orca      | Batched diff comments that follow their line, then send       | `src/renderer/src/components/diff-comments/` (`diff-comment-line-range.ts`)                                         |
| Codex     | `review/start` over uncommitted, base branch, commit, custom  | `codex-rs/app-server-protocol/src/protocol/v2/review.rs`                                                            |
| Copilot   | Review with applicable comments                               | `extensions/copilot/src/extension/review/node/doReview.ts`                                                          |
| pstack    | Adversarial review by other models, judged by a lead          | `skills/interrogate/` (`references/rubric.md`, `lead-judgment.md`)                                                  |
| Mischief  | Pick some hunks of a change: "3/7 hunks +12 -4", apply staged | `references/mischief-ui/registry/default/reviewable-diff/reviewable-diff.tsx`                                       |
| Scrim UI  | Per-hunk accept on a streaming diff, keyed by hunk id         | `references/scrim-ui/src/showcase/edit-diff-view/` (`edit-diff-view.tsx`, `page-config.tsx` "mistakes")             |
| Extend UI | Review panel: item focuses its source, per-item undo, tabs    | `references/extend-ui/apps/v4/components/extend/bounding-box-citations.tsx` (`HumanReviewPanel`)                    |

Added 2026-09-25 from the UI library survey (`.internal/ui-research/tinkerers-ui.md` item 4,
`scrimui.md` "edit-diff-view", `extend-ui.md` item 7). What they teach about per-hunk action:

- **Key every decision by hunk id, never by index.** A diff that is still arriving re-splits
  itself, and index 2 stops being the hunk the reader was looking at (`page-config.tsx:18`).
  Mischief keys by index but stores the chosen set beside the hunk list it was chosen from, so a
  new diff starts fresh instead of inheriting stale indexes (`reviewable-diff.tsx:82-98`). Ids are
  the stronger form; the hunk id should come from the checkpoint diff, not the render.
- **An incomplete hunk cannot be acted on.** Scrim renders a hunk marked `complete: false` with its
  buttons disabled and titled "Still arriving" (`edit-diff-view.tsx:210-271`). For us, that means
  hunks of a turn that is still running.
- **Render the structured hunks you already have; do not re-diff snapshots on the client.** A second
  diff algorithm disagrees with the first (`page-config.tsx:21`). Our source is the checkpoint diff.
- **The result is a function of the decisions.** Scrim's `buildMergedDocument` (`edit-diff-view.tsx:72`)
  builds the merged text from the decisions, so a rejected edit cannot leak into "copy result".
  For us: any "copy" or "apply" derives from the undo set, never from the raw hunks.
- **A running tally and one batch action.** Mischief's header reads "3/7 hunks" with added and
  removed totals, and "Apply staged" acts on the chosen set in one step. Here that is "undo
  selected", beside per-hunk undo.
- **Review mode shape.** Extend UI's `HumanReviewPanel` links each reviewed item to a source
  location (`onFieldFocus` highlights it), gives each item its own undo (`onUndo`, line 1832), and
  lets a form tab and a diff tab share one state. Mapped here: each finding or hunk focuses its
  `file:line` range in the editor, carries its own undo, and the list and diff views share one
  decision state.

## Scope

1. Undo one hunk or one file of a turn's diff, from the turn view and from the diff itself.
2. Step through a turn's changes hunk by hunk ("n of m"), with the undo action on each.
3. A review draft: many line-anchored comments across files, sent to the agent as one message.
4. Comments keep their line while the diff shifts, and can be resolved.
5. Review mode: ask a provider to review uncommitted changes, a turn, a branch or a commit.
6. Review findings render as comments on the diff lines they cite.
7. Second-model review: run the review on a different provider or model than the one that wrote the change.
8. Line comments on a proposed plan, sent with "refine".
9. Move `useAttachToComposer` out of `features/chat` so git, terminal, editor and this plan stop importing across features.

## Decisions

- **D1 — What "keep" means.** The agent's edits are already on disk, so VS Code's accept has no
  equivalent. Recommended: no keep action; a hunk is either left alone or undone, and stepping
  tracks position only. Alternative: persist per-hunk "reviewed" marks. Either way the marks and
  undo choices are keyed by hunk id (see the 2026-09-25 notes above).
- **D2 — Undo against which base.** Recommended: reverse-apply the hunk from the turn's
  checkpoint diff to the working tree, and refuse with a named reason when later edits overlap
  (git apply fails) rather than forcing it.
- **D3 — Where findings live.** Recommended: findings are comments in the same review-draft
  model as the user's own (scope 3), marked by author, so one surface serves both directions.
- **D4 — Second-model default.** Recommended: the user picks the reviewer per request; a
  remembered default is a setting (application scope) only after the flow is used.

D1–D4: Decided 2026-09-25: recommendation (completion wave). D4 moves to Plan 169 with review mode.

## Research phase

Answer, then rewrite "Phases" (and split review mode into its own plan if it is larger than
M):

1. Hunk addressing: what the diff plugin (`@singapore-editor/diff`, `diffRowAtEvent`) exposes
   per hunk, and whether a hunk can be turned into a patch the server applies in reverse without
   re-diffing.
2. Safety: does `assertRewindIsolation` cover a per-hunk write, or does a running turn need a
   different guard? Read `provider-command-reactor.ts` and the checkpoint reactor.
3. After a hunk undo, what the next checkpoint captures, and whether the turn diff view must
   invalidate (`checkpoint-diff-query`) or re-read.
4. Comment anchoring: read Orca's `diff-comment-line-range.ts`; pick an anchor (path, side, line
   range, content hash) that survives a re-render and a new turn.
5. Review mode per provider: wire Codex `review/start` (inline delivery; detached is
   deprecated); find what Claude Code offers (its `/review` command in our command catalog, or a
   prompt contract) and how findings can be parsed back to file and line.
6. Second-model review: can `text-generation.ts` carry a diff-sized review, or does it need a
   full session turn? Measure the prompt size on a real turn.
7. Plan comments: how `proposed-plan-card.tsx` renders markdown lines, and whether the diff
   comment model can anchor to plan lines.
8. Hunk identity (added 2026-09-25): give each checkpoint-diff hunk a stable id that survives a
   re-render and a re-read of the same turn, and decide what "incomplete" means while the turn is
   still running (disable undo for its hunks, or for the whole turn until it settles).

Deliverable: rewritten Phases with named files, mutations and mutation keys, scenarios, and the
list of settings (if any) with their scopes.

## Research answers (2026-09-25, lane L8)

1. **Hunk addressing.** `DiffHunk` has no id, only an index; rows carry `hunkIndex` and the
   projections return `hunkRows` (Editor `packages/diff/src/types.ts:30-87`, `projection.ts:3-12`).
   The server already sends per-hunk patch text: `GitDiffHunk.patch` is the `@@` header plus body,
   and the file header is `GitFileDiff.patch` up to the first `@@` (`contracts/src/git.ts:45-67`,
   `server/src/git/diff.ts:45-166`). But the single-file view re-diffs on the client with jsdiff
   (`client-core/src/git/diff-files.ts:23-33`), and every display diff uses
   `--ignore-all-space`. So the server builds the reverse patch itself from the turn's refs
   without `-w`, found by hunk id; the client never sends patch text.
2. **Safety.** `assertRewindIsolation` checks only where the session lives
   (`orchestration/rewind-isolation.ts:10-63`); the mid-turn block is `requireSettleable`
   (`command-invariants.ts:150-185`). `/git/apply-patch` bypasses both. Hunk undo is therefore an
   orchestration command that reuses `requireSettleable`, the pending-rewind check, SDK ownership
   and the overlapping-runtime loop, without the linked-worktree rule (`git apply` refuses on
   mismatch rather than overwriting).
3. **After an undo.** Checkpoint refs never change; the next turn diffs `turn/N..turn/N+1`, so
   the undo shows up inside the next turn (the same gap any user edit between turns has today).
   Turn N's diff is pinned, so "undone" is a record per `(session, turn)` in the projection. The
   mutation settles `gitKeys.status` with the returned status and invalidates `gitKeys.diffs()`,
   `fileSystemKeys.fileSnapshots()` and `fileSystemKeys.trees()`.
4. **Anchoring.** Orca stores a new-side line only. Anchor = `{ path, oldPath?, DiffLineAddress,
oldObjectId, newObjectId, excerpt + hash, origin { sessionId, toTurnCount } }`: exact while the
   blob ids match, else re-found by excerpt nearest the old line, else "outdated" (kept, never
   dropped).
5. **Review mode.** Codex `review/start` is missing from our generated methods and its review
   items map to `unknown`; Claude's `/code-review` output has no contract. Both runtimes can force
   a JSON output schema. Bigger than M, so review mode moves to **Plan 169**.
6. **Second model.** `generateText` runs an ephemeral turn in an empty directory; measured turn
   diffs stay under 160 KB, a 20-commit branch is 1.27 MB. Plan 169 carries the budget and the
   `review` usage purpose.
7. **Plan comments.** `toJsxRuntime` runs with `passNode: true`, so a component override sees
   each block's `position` (`packages/markdown/src/hooks/use-markdown-elements.ts:40-49`); the
   displayed plan is stripped (`client-core/src/chat/proposed-plan.ts:31-45`), so lines need an
   offset back to `planMarkdown`. Comments live in the expanded view only.
8. **Hunk identity.** The server stamps `GitDiffHunk.id = sha256(path \0 oldPath \0
hunk.patch)` (16 hex), scoped by session, turns and whitespace mode. A hunk is actionable only
   when its turn summary is `ready` and `!isChatSessionBusy(session)`; otherwise undo is disabled
   with "Agent is working".

## Phases

1. Shared attach with workspace identity. **Done 2026-09-25 (lane L8)**, see Plan 140 P1.
2. **Hunk and file undo.** Server: hunk ids in `git/diff.ts`; command
   `session.checkpoint.hunk-revert { sessionId, turnCount, path, hunkId | null }` (null = whole
   file) guarded as in answer 2; the reactor reverse-applies the hunk built from the turn's refs
   and records `session.checkpoint.hunk-reverted` with the ids, or refuses with a named reason on
   overlap (D2). Client: the turn's diff renders git's hunks; each hunk and file gets Undo, with
   "n of m" stepping; the mutation (key in `features/chat/utils/mutation-keys.ts`) settles the
   keys in answer 3. Scenario: hunk undo on a real temp repo, including the overlap refusal.
   **Done 2026-09-25 (lane L8)** with two changes from the sketch: a guarded route
   (`/orchestration/checkpoint-hunks`, `…/revert`) over the read model rather than an event-sourced
   command, and "undone" read from the worktree with `git apply --check` rather than stored.
   The Turn tab lists each file's changes with Undo / Reapply, whole-file undo, `Mod+Backspace` on
   the active row and "n of m"; the single-file diff view still shows the whitespace-free diff.
   Proof: server test on a real repo (`checkpoint-hunks.test.ts`) and a DOM test through the real
   server (`turn-files.test.tsx`). `agent:browser` cannot reach a turn's changes without a real
   provider turn, which spends credit: **owner check** — undo one change in the Turn tab.
3. **Review draft.** Many comments across files with the anchor from answer 4, resolve, one send
   (the prompt lists each comment under its path and lines). Replaces the single-range line
   comment. Findings from Plan 169 land in the same model, marked by author (D3).
   **Done 2026-09-25 (lane L8), anchoring partly:** the diff selection bar gains Comment (the
   single-range Ask stays beside it); comments live in `lib/review-draft` per workspace, show as a
   Review bar in that workspace's composer with remove and discard, and go out with the next
   message, numbered, each quote followed by its comment. Each comment stores the anchor from
   answer 4 (path, old and new ranges, blob ids); re-finding a moved comment and marking it
   outdated is **left** for when comments are drawn inline in the diff. Scenario
   `git-diff-line-comment`.
4. Review mode on Codex, then Claude: **moved to Plan 169**.
5. Second-model review: **moved to Plan 169**.
6. **Plan line comments.** Block-level comments on an expanded proposed plan, stored in the review
   draft with `target: { kind: 'plan', planId, planHash }`, sent with "refine".
   **Done 2026-09-25 (lane L8)** by selection rather than per block: selecting text in an
   expanded plan offers "Comment on the selection"; the selection is matched back to the plan's
   own lines (`features/chat/utils/plan-comment.ts`), quoted, and joins the same review draft
   (anchor `{ kind: 'plan', planId, lines }`), going out with the next message. DOM test in
   `proposed-plan-card.test.tsx`. A plan needs a provider turn, so the in-app look is an
   **owner check**.

## Verification

- Each phase: `bun run agent:browser look` on the changed surface; extend `checkpoint-rewind`
  and `git-diff-line-comment`, and add a scenario for hunk undo on a real temp repo.
- Hunk undo: server test driving `applyPatch` through real routes on a `git init` repo,
  including the overlap refusal.
- Logs: one wide event per undo and per review send (hunk count, outcome, refusal reason); no
  diff text in logs.
- Deploy with `bun run install-release --server` for phases that change the server.

## Out of scope and not copied

- Streaming model edits into open editors (Void diff zones): the agent already writes to disk,
  and a second writer would conflict.
- Chat-only revert that leaves files changed (Codex `thread/revert`).
- LLM-judged risk scores on changes.
- Side-by-side compare of several agents' results: held in reserve by `.internal/product-vision.md`.

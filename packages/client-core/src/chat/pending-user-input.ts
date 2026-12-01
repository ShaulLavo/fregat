import { nonEmptyText as normalizeCustomAnswer } from '@workspace/utils/strings'
import type { OrchestrationPendingUserInput, UserInputQuestion } from '@workspace/contracts'

export type PendingUserInput = OrchestrationPendingUserInput

/**
 * One question's in-progress answer. `selectedValues` holds option `value`s —
 * what goes back to the provider — never the display labels.
 */
export type UserInputAnswerDraft = {
  readonly attachmentCount?: number
  readonly attachmentsBlocked?: boolean
  readonly customAnswer?: string
  readonly selectedValues?: readonly string[]
}

/** Drafts keyed by question id, exactly how the respond command keys answers. */
export type UserInputAnswerDrafts = Readonly<Record<string, UserInputAnswerDraft>>

export type UserInputAnswers = Record<string, string | string[]>

/**
 * What the draft currently amounts to, or null while the question is
 * unanswered. Typed text only counts for a select when the question allows an
 * "other" answer; on a multi-select it rides along as one more value.
 */
export function resolveUserInputAnswer(
  question: UserInputQuestion,
  draft: UserInputAnswerDraft | undefined,
): string | string[] | null {
  if (draft?.attachmentsBlocked) return null
  const attachmentAnswer =
    draft?.attachmentCount && (question.allowOther || question.answerKind === 'text') ? '' : null
  if (question.answerKind === 'text')
    return normalizeCustomAnswer(draft?.customAnswer) ?? attachmentAnswer

  const customAnswer = otherAnswer(question, draft)
  const selected = normalizeSelectedValues(draft?.selectedValues)
  if (question.answerKind === 'single-select')
    return customAnswer ?? selected[0] ?? attachmentAnswer

  const values = customAnswer ? selected.concat([customAnswer]) : selected

  return values.length > 0 ? values : attachmentAnswer
}

/**
 * Adds or removes a value on a multi-select, replaces the pick on anything
 * else. A single-select also drops the typed "other" text, which would
 * otherwise keep winning over the option the user just clicked.
 */
export function toggleUserInputOption(
  question: UserInputQuestion,
  draft: UserInputAnswerDraft | undefined,
  optionValue: string,
): UserInputAnswerDraft {
  if (question.answerKind !== 'multi-select')
    return { customAnswer: '', selectedValues: [optionValue] }

  const selected = normalizeSelectedValues(draft?.selectedValues)
  const next = selected.includes(optionValue)
    ? selected.filter((value) => value !== optionValue)
    : selected.concat([optionValue])

  return { customAnswer: draft?.customAnswer ?? '', selectedValues: next }
}

export function setUserInputCustomAnswer(
  draft: UserInputAnswerDraft | undefined,
  customAnswer: string,
): UserInputAnswerDraft {
  return { customAnswer, selectedValues: normalizeSelectedValues(draft?.selectedValues) }
}

/** Where the panel should sit. Falls back to the last question once all are answered. */
export function firstUnansweredUserInputIndex(
  questions: readonly UserInputQuestion[],
  drafts: UserInputAnswerDrafts,
): number {
  const index = questions.findIndex(
    (question) => resolveUserInputAnswer(question, drafts[question.id]) === null,
  )
  if (index !== -1) return index

  return Math.max(questions.length - 1, 0)
}

export function isUserInputDraftComplete(
  questions: readonly UserInputQuestion[],
  drafts: UserInputAnswerDrafts,
): boolean {
  return buildUserInputAnswers(questions, drafts) !== null
}

/**
 * The `answers` record for `session.user-input.respond`, or null while any
 * question is unanswered — a partial record would let the provider answer the
 * rest on the user's behalf.
 */
export function buildUserInputAnswers(
  questions: readonly UserInputQuestion[],
  drafts: UserInputAnswerDrafts,
): UserInputAnswers | null {
  const answers: UserInputAnswers = {}

  for (const question of questions) {
    const answer = resolveUserInputAnswer(question, drafts[question.id])
    if (answer === null) return null

    answers[question.id] = answer
  }

  return answers
}

function otherAnswer(question: UserInputQuestion, draft: UserInputAnswerDraft | undefined) {
  if (!question.allowOther) return null

  return normalizeCustomAnswer(draft?.customAnswer)
}

function normalizeSelectedValues(value: readonly string[] | undefined): string[] {
  const values = new Set<string>()

  for (const entry of value ?? []) {
    const trimmed = entry.trim()
    if (!trimmed) continue

    values.add(trimmed)
  }

  return Array.from(values)
}

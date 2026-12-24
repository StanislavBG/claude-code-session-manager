/**
 * questionReply.ts — builds the single reply prompt the Epic question card
 * sends back once the human has resolved every question.
 *
 * Flow: the agent ends a turn with `<<<SM_NEEDS_INPUT>>>` + `{"questions":[...]}`
 * (see `STOP_SIGNAL_INSTRUCTION` in `src/main/chatRunner.cjs`). The Epic
 * "NEEDS YOUR DECISION" card lets the human resolve each question on its own —
 * a typed answer, "You decide" or "Approve" (the last two optionally with a
 * note). When all are resolved, this module turns the questions + resolutions into one prompt,
 * which the card sends through `useChat.send`.
 *
 * Pure: no imports from state or components.
 */

export type QuestionResolution =
  | { kind: 'answer'; text: string }
  | { kind: 'delegate'; note?: string }
  | { kind: 'approve'; note?: string }

/** What the agent reads for each one-click choice; the free-form card sends it bare. */
export const CHOICE_TEXT: Record<'delegate' | 'approve', string> = {
  delegate: 'You decide — make the call you judge best and tell me what you chose.',
  approve: 'Approved. Go ahead with what you proposed.',
}

export function choiceReply(resolution: Exclude<QuestionResolution, { kind: 'answer' }>): string {
  const note = (resolution.note ?? '').trim()
  const text = CHOICE_TEXT[resolution.kind]
  return note ? `${text} My note: ${note}` : text
}

function answerLine(resolution: QuestionResolution, index: number): string {
  if (resolution.kind === 'answer') {
    const text = resolution.text.trim()
    if (!text) throw new Error(`composeQuestionReply: answer ${index + 1} is empty`)
    return `Answer: ${text}`
  }
  return `Answer: ${choiceReply(resolution)}`
}

export function composeQuestionReply(
  questions: string[],
  resolutions: QuestionResolution[],
): string {
  if (questions.length === 0) {
    throw new Error('composeQuestionReply: no questions')
  }
  if (resolutions.length !== questions.length) {
    throw new Error(
      `composeQuestionReply: ${resolutions.length} resolutions for ${questions.length} questions`,
    )
  }
  const lines: string[] = [
    questions.length === 1 ? 'Answer to your question:' : 'Answers to your questions:',
  ]
  questions.forEach((question, i) => {
    lines.push('', `${i + 1}. ${question}`, answerLine(resolutions[i], i))
  })
  return lines.join('\n')
}

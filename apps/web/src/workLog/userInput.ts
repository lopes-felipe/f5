import type { OrchestrationThreadActivity, TurnId, UserInputQuestion } from "@t3tools/contracts";
import { parseAnswerDeliveryRecord } from "@t3tools/shared/answerDelivery";

import { collapseWhitespace, workLogPayload } from "./payload";
import type { WorkLogUserInput } from "./types";

export function parseUserInputQuestions(
  payload: Record<string, unknown> | null,
): ReadonlyArray<UserInputQuestion> | null {
  const questions = payload?.questions;
  if (!Array.isArray(questions)) {
    return null;
  }
  const parsed = questions
    .map<UserInputQuestion | null>((entry) => {
      if (!entry || typeof entry !== "object") return null;
      const question = entry as Record<string, unknown>;
      if (
        typeof question.id !== "string" ||
        typeof question.header !== "string" ||
        typeof question.question !== "string" ||
        !Array.isArray(question.options)
      ) {
        return null;
      }
      const options = question.options
        .map<UserInputQuestion["options"][number] | null>((option) => {
          if (!option || typeof option !== "object") return null;
          const optionRecord = option as Record<string, unknown>;
          if (
            typeof optionRecord.label !== "string" ||
            typeof optionRecord.description !== "string"
          ) {
            return null;
          }
          return {
            label: optionRecord.label,
            description: optionRecord.description,
            ...(typeof optionRecord.value === "string" ? { value: optionRecord.value } : {}),
          };
        })
        .filter((option): option is UserInputQuestion["options"][number] => option !== null);
      if (question.options.length > 0 && options.length === 0) return null;
      const parsedQuestion: {
        id: string;
        header: string;
        question: string;
        options: UserInputQuestion["options"];
        multiSelect?: boolean;
        optional?: boolean;
        allowCustomAnswer?: boolean;
        initialAnswer?: string;
      } = {
        id: question.id,
        header: question.header,
        question: question.question,
        options,
      };
      if (typeof question.initialAnswer === "string" && question.initialAnswer.length <= 64 * 1024)
        parsedQuestion.initialAnswer = question.initialAnswer;
      if (typeof question.optional === "boolean") parsedQuestion.optional = question.optional;
      if (typeof question.allowCustomAnswer === "boolean")
        parsedQuestion.allowCustomAnswer = question.allowCustomAnswer;
      if (typeof question.multiSelect === "boolean") {
        parsedQuestion.multiSelect = question.multiSelect;
      }
      return parsedQuestion as UserInputQuestion;
    })
    .filter((question): question is UserInputQuestion => question !== null);
  return parsed.length > 0 ? parsed : null;
}

/** Each user-input request's parsed questions; form-only elicitations have none. */
export function userInputQuestionsByRequestId(
  activities: ReadonlyArray<OrchestrationThreadActivity>,
): ReadonlyMap<string, ReadonlyArray<UserInputQuestion>> {
  const questions = new Map<string, ReadonlyArray<UserInputQuestion>>();
  for (const activity of activities) {
    if (activity.kind !== "user-input.requested") continue;
    const payload = workLogPayload(activity);
    if (typeof payload?.requestId !== "string") continue;
    const parsed = parseUserInputQuestions(payload);
    if (parsed) questions.set(payload.requestId, parsed);
  }
  return questions;
}

/** The question text, joined with " · " when the request asked several. */
export function userInputQuestionText(
  questions: ReadonlyArray<UserInputQuestion> | undefined,
): string {
  return (questions ?? [])
    .map((question) => collapseWhitespace(question.question))
    .filter(Boolean)
    .join(" · ");
}

/** One question's answers: a string, a string array, or Codex's `{ answers }` record. */
function userInputAnswerTexts(value: unknown): string[] {
  const answer =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as { answers?: unknown }).answers
      : value;
  return (Array.isArray(answer) ? answer : [answer])
    .filter((item): item is string => typeof item === "string")
    .map(collapseWhitespace)
    .filter(Boolean);
}

/** The submitted answers as one line; empty when nothing was answered. */
export function userInputAnswerPreview(answers: unknown): string {
  if (!answers || typeof answers !== "object") return "";
  return Object.values(answers as Record<string, unknown>)
    .flatMap(userInputAnswerTexts)
    .join(" · ");
}

/**
 * An unresolved request is open while the composer still offers it. Callers without that
 * projection fall back to "it belongs to the latest turn".
 */
export function isUserInputStillPending(
  requestId: string,
  turnId: TurnId | null,
  latestTurnId: TurnId | undefined,
  pendingRequestIds: ReadonlySet<string> | undefined,
): boolean {
  if (pendingRequestIds) return pendingRequestIds.has(requestId);
  return (turnId ?? undefined) === latestTurnId;
}

/**
 * A resolved row's card. Answers render as pills; a value-free receipt (Muse, Pi) still
 * says whether the questions were answered. An indeterminate receipt, or a receipt
 * following a resolution that already carried the answers, keeps its own row.
 */
export function userInputResolution(
  payload: Record<string, unknown> | null,
  answeredRequestIds: ReadonlySet<string>,
  questions: ReadonlyArray<UserInputQuestion>,
): WorkLogUserInput | undefined {
  const receipt = payload?.receipt;
  if (receipt === undefined) {
    const userInput = workLogUserInput(questions, payload?.answers, "unanswered");
    const answerMessageId = payload?.answerMessageId;
    return userInput.state === "answered" && typeof answerMessageId === "string"
      ? { ...userInput, answerMessageId }
      : userInput;
  }
  if (receipt === "indeterminate") return undefined;
  if (typeof payload?.requestId === "string" && answeredRequestIds.has(payload.requestId)) {
    return undefined;
  }
  return workLogUserInput(questions, undefined, receipt === "resolved" ? "answered" : "unanswered");
}

export function workLogUserInput(
  questions: ReadonlyArray<UserInputQuestion>,
  answers: unknown,
  /** The state when no answer values are known. */
  fallbackState: WorkLogUserInput["state"],
): WorkLogUserInput {
  const answerRecord =
    answers && typeof answers === "object" && !Array.isArray(answers)
      ? (answers as Record<string, unknown>)
      : {};
  const items = questions.map((question) => {
    const optionLabels = new Set(
      question.options.map((option) => collapseWhitespace(option.label)),
    );
    return {
      id: question.id,
      header: question.header,
      question: question.question,
      answers: userInputAnswerTexts(answerRecord[question.id]).map((text) => ({
        text,
        custom: !optionLabels.has(text),
      })),
    };
  });
  return {
    state: items.some((item) => item.answers.length > 0) ? "answered" : fallbackState,
    questions: items,
  };
}

/**
 * A message-mode card with the answers its delivered message actually carried; the
 * queued answer may have been edited after it was submitted. Answers that were not one
 * of the answers originally chosen are typed text. A reply rewritten into free text
 * carries no answers record, so the card keeps only the questions.
 */
export function withDeliveredAnswers(
  userInput: WorkLogUserInput,
  deliveredText: string,
): WorkLogUserInput {
  const record = parseAnswerDeliveryRecord(deliveredText) ?? {};
  return {
    ...userInput,
    state: "answered",
    questions: userInput.questions.map((question) => {
      const chosen = new Set(
        question.answers.filter((answer) => !answer.custom).map((answer) => answer.text),
      );
      return {
        ...question,
        answers: (record[question.id] ?? [])
          .map(collapseWhitespace)
          .filter(Boolean)
          .map((text) => ({ text, custom: !chosen.has(text) })),
      };
    }),
  };
}

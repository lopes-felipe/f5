import type { ProviderUserInputAnswers, UserInputQuestion } from "@t3tools/contracts";
import type { ElicitationRequest, ElicitationResponse } from "effect-acp/schema";

export const isDroidAcpCommand = (command: string): boolean =>
  /^droid(?:\.exe|\.cmd|\.cjs)?$/iu.test(command.split(/[/\\]/u).at(-1) ?? "");

/** Droid's AskUser sends a required choice with one optional companion per question. */
export function droidElicitation(request: ElicitationRequest) {
  if (request.mode !== "form") return;
  const { properties = {}, required = [] } = request.requestedSchema;
  const questions: UserInputQuestion[] = [];
  for (const [id, field] of Object.entries(properties)) {
    if (!/^question_[1-9]\d*$/.test(id)) continue;
    const companion = properties[id + "_other"];
    if (
      field.type !== "string" ||
      !field.title?.trim() ||
      !field.description?.trim() ||
      companion?.type !== "string" ||
      !field.oneOf?.some((option) => option.const === "other")
    )
      return;
    const options = field.oneOf.filter((option) => option.const !== "other");
    if (
      options.length === 0 ||
      options.some((option) => !/^option_\d+$/.test(option.const) || !option.title?.trim())
    )
      return;
    questions.push({
      id,
      header: field.title.trim(),
      question: field.description.trim(),
      allowCustomAnswer: true,
      options: options.map((option) => ({
        label: option.title!.trim(),
        description: option.title!.trim(),
        value: option.const,
      })),
    });
  }
  const requiredIds = new Set(required ?? []);
  if (
    questions.length === 0 ||
    Object.keys(properties).length !== questions.length * 2 ||
    requiredIds.size !== questions.length ||
    questions.some((question) => !requiredIds.has(question.id))
  )
    return;

  return {
    questions,
    respond(answers: ProviderUserInputAnswers): ElicitationResponse {
      const content: Record<string, string> = {};
      for (const question of questions) {
        const answer = Object.hasOwn(answers, question.id) ? answers[question.id] : undefined;
        if (typeof answer !== "string" || !answer.trim()) return { action: { action: "cancel" } };
        if (question.options.some((option) => option.value === answer)) {
          content[question.id] = answer;
        } else {
          const attachmentStart = answer.indexOf("\n\n");
          const selected =
            attachmentStart < 0
              ? undefined
              : question.options.find(
                  (option) =>
                    option.value === answer.slice(0, attachmentStart) &&
                    /^\n\nAttached (?:image|file) "(?:\\.|[^"\\\r\n])*": "/.test(
                      answer.slice(attachmentStart),
                    ),
                );
          content[question.id] = "other";
          content[question.id + "_other"] = selected
            ? selected.label + answer.slice(attachmentStart)
            : answer;
        }
      }
      return { action: { action: "accept", content } };
    },
  };
}

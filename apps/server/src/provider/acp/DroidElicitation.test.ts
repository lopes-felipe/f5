import { expect, it } from "vitest";
import { Schema } from "effect";
import { ElicitationRequest } from "effect-acp/schema";
import { droidElicitation } from "./DroidElicitation";

const choice = {
  type: "string",
  title: "Format",
  description: "Which format?",
  oneOf: [
    { const: "option_1", title: "JSON" },
    { const: "other", title: "Other" },
  ],
};
const request = (properties: Record<string, unknown>, required: string[]) =>
  Schema.decodeUnknownSync(ElicitationRequest)({
    mode: "form",
    sessionId: "session",
    message: "Choose",
    requestedSchema: { type: "object", properties, required },
  });

it("preserves choice IDs and sends custom text in Droid's companion fields", () => {
  const form = droidElicitation(
    request(
      {
        question_1: choice,
        question_1_other: { type: "string" },
        question_2: choice,
        question_2_other: { type: "string" },
      },
      ["question_1", "question_2"],
    ),
  )!;
  expect(form.questions.map((question) => question.options)).toEqual([
    [{ label: "JSON", description: "JSON", value: "option_1" }],
    [{ label: "JSON", description: "JSON", value: "option_1" }],
  ]);
  expect(form.respond({ question_1: "option_1", question_2: "YAML" })).toEqual({
    action: {
      action: "accept",
      content: {
        question_1: "option_1",
        question_2: "other",
        question_2_other: "YAML",
      },
    },
  });
  expect(
    form.respond({
      question_1: 'option_1\n\nAttached file "example.txt": "/tmp/example.txt"',
      question_2: "YAML",
    }).action,
  ).toMatchObject({
    content: {
      question_1: "other",
      question_1_other: 'JSON\n\nAttached file "example.txt": "/tmp/example.txt"',
    },
  });
  expect(form.respond({}).action).toEqual({ action: "cancel" });
});

it("leaves an incomplete pair to the general ACP form path", () => {
  expect(droidElicitation(request({ question_1: choice }, ["question_1"]))).toBeUndefined();
});

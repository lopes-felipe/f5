import { describe, expect, it } from "vitest";

import { parseUserInputQuestions, userInputAnswerPreview, workLogUserInput } from "./userInput";

const question = {
  id: "q1",
  header: "Scope",
  question: "Which files?",
  options: [{ label: "All", description: "Every file" }],
};

describe("parseUserInputQuestions", () => {
  it("keeps well-formed questions and rejects malformed ones", () => {
    expect(parseUserInputQuestions({ questions: [question] })).toEqual([question]);
    expect(parseUserInputQuestions({ questions: [{ ...question, options: [{}] }] })).toBeNull();
    expect(parseUserInputQuestions({ questions: "nope" })).toBeNull();
    expect(parseUserInputQuestions(null)).toBeNull();
  });
});

describe("workLogUserInput", () => {
  const [parsed] = parseUserInputQuestions({ questions: [question] })!;

  it("marks answers outside the options as typed text", () => {
    expect(workLogUserInput([parsed!], { q1: ["All", "Only src"] }, "unanswered")).toEqual({
      state: "answered",
      questions: [
        {
          id: "q1",
          header: "Scope",
          question: "Which files?",
          answers: [
            { text: "All", custom: false },
            { text: "Only src", custom: true },
          ],
        },
      ],
    });
  });

  it("reads Codex's answers record and falls back when nothing was answered", () => {
    expect(workLogUserInput([parsed!], { q1: { answers: ["All"] } }, "pending").state).toBe(
      "answered",
    );
    expect(workLogUserInput([parsed!], undefined, "pending").state).toBe("pending");
  });
});

describe("userInputAnswerPreview", () => {
  it("joins every answer on one line", () => {
    expect(userInputAnswerPreview({ q1: ["All"], q2: { answers: ["  a\nb "] } })).toBe("All · a b");
    expect(userInputAnswerPreview(undefined)).toBe("");
  });
});

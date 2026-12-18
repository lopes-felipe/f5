import { describe, expect, it } from "vitest";

import {
  ANTIGRAVITY_INTERACTION_GUIDANCE,
  antigravityInteractionAnswers,
  antigravitySessionMeta,
  antigravityInteractionTool,
  isAntigravityInteractionToolCall,
} from "./AntigravityInteraction.ts";

const questions = [
  {
    question: "Which database?",
    header: "Database",
    options: [
      { label: "Postgres", description: "Relational" },
      { label: "SQLite", description: "Embedded" },
    ],
    multiSelect: false,
  },
  {
    question: "Which features?",
    header: "Features",
    options: [
      { label: "Auth", description: "Sign-in" },
      { label: "Billing", description: "Payments" },
    ],
    multiSelect: true,
  },
];

describe("isAntigravityInteractionToolCall", () => {
  it("matches the exact tool of the session's own server", () => {
    const server = "f5_interaction_1a2b3c4d";
    expect(
      isAntigravityInteractionToolCall({ title: `Run mcp_${server}_ask_user_question` }, server),
    ).toBe(true);
    expect(
      isAntigravityInteractionToolCall({ title: `mcp_${server}_ask_user_question` }, server),
    ).toBe(true);
    expect(
      isAntigravityInteractionToolCall(
        { title: "Run something", name: `mcp_${server}_ask_user_question` } as never,
        server,
      ),
    ).toBe(true);
    for (const title of [
      `Run mcp_${server}_ask_user_question_and_delete`,
      `Run mcp_f5_interaction_ffffffff_ask_user_question`,
      `Run mcp_${server}_other`,
      "Run mcp_f5_interaction",
    ])
      expect(isAntigravityInteractionToolCall({ title }, server)).toBe(false);
    expect(
      isAntigravityInteractionToolCall({ title: `Run mcp_${server}_ask_user_question` }, undefined),
    ).toBe(false);
    expect(
      antigravityInteractionTool({ title: `Run mcp_${server}_wait_for_user_answer` }, server),
    ).toBe("wait_for_user_answer");
    expect(
      antigravityInteractionTool({ title: `Run mcp_${server}_ask_user_question` }, server),
    ).toBe("ask_user_question");
  });
});

describe("antigravityInteractionAnswers", () => {
  it("keys answers by question text and drops empty ones", () => {
    expect(
      antigravityInteractionAnswers(questions, {
        "Which database?": "SQLite",
        "Which features?": ["Auth", "", 3],
        "Not asked": "x",
      }),
    ).toEqual({ "Which database?": "SQLite", "Which features?": ["Auth"] });
    expect(antigravityInteractionAnswers(questions, { "Which database?": "  " })).toEqual({});
  });

  it("keeps a question named __proto__", () => {
    const reserved = [{ ...questions[0]!, question: "__proto__" }];
    const answers = antigravityInteractionAnswers(reserved, JSON.parse('{"__proto__":"SQLite"}'));
    expect(Object.keys(answers)).toEqual(["__proto__"]);
    expect(JSON.stringify(answers)).toBe('{"__proto__":"SQLite"}');
    // An inherited property is no answer.
    expect(Object.keys(antigravityInteractionAnswers(reserved, {}))).toEqual([]);
  });
});

describe("antigravitySessionMeta", () => {
  it("keeps F5 servers eager independently of system prompt support", () => {
    const init = { protocolVersion: 1, agentCapabilities: {} };
    const names = ["f5_thread_123"];
    expect(antigravitySessionMeta(init, false, names, "1.5.26")).toEqual({
      antigravity: { eagerMcpServers: names },
    });
    expect(antigravitySessionMeta(init, true, names, "1.5.25")).toBeUndefined();
    expect(antigravitySessionMeta(init, true, names)).toBeUndefined();
    for (const version of ["dev", "unknown", "v1.5.13", "1.5.26-beta.1"])
      expect(antigravitySessionMeta(init, false, names, version)).toBeUndefined();
    expect(antigravitySessionMeta(init, false, [], "1.5.32")).toBeUndefined();
    const both = {
      protocolVersion: 1,
      agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
    };
    expect(antigravitySessionMeta(both, true, names, "1.5.32")).toEqual({
      antigravity: {
        eagerMcpServers: names,
        systemPrompt: { append: ANTIGRAVITY_INTERACTION_GUIDANCE },
      },
    });
  });
  it("appends the guidance only for an agent that advertises it", () => {
    expect(
      antigravitySessionMeta(
        {
          protocolVersion: 1,
          agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } },
        },
        true,
        [],
      ),
    ).toEqual({ antigravity: { systemPrompt: { append: ANTIGRAVITY_INTERACTION_GUIDANCE } } });
    expect(
      antigravitySessionMeta({ protocolVersion: 1, agentCapabilities: {} }, true, []),
    ).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import {
  checkProtocolCompat,
  decodes,
  internSnapshot,
  type ProtocolSnapshot,
  type Shape,
} from "./protocol-compat.ts";

const str: Shape = { t: "str" };
const num: Shape = { t: "num" };
const obj = (properties: Record<string, [Shape, boolean]>): Shape => ({
  t: "obj",
  p: Object.fromEntries(Object.entries(properties).map(([k, [s, r]]) => [k, { s, r }])),
});
const literal = (...values: string[]): Shape => ({
  t: "enum",
  v: values.map((value) => JSON.stringify(value)),
});
const event = (type: string, extra: Record<string, [Shape, boolean]> = {}) =>
  obj({ type: [literal(type), true], ...extra });

const snapshot = (
  protocolVersion: number,
  parts: Partial<Omit<ProtocolSnapshot, "protocolVersion">> = {},
): ProtocolSnapshot => ({
  protocolVersion,
  requests: parts.requests ?? { "thread.read": obj({ threadId: [str, true] }) },
  pushes: parts.pushes ?? {
    "orchestration.domainEvent": { t: "union", m: [event("thread.created")] },
  },
  responses: parts.responses ?? {},
  definitions: parts.definitions ?? {},
});

const context = { decoderDefinitions: {}, encoderDefinitions: {} };

describe("decodes", () => {
  it("ignores properties only the sender knows and requires what the decoder requires", () => {
    expect(decodes(obj({ a: [str, true] }), obj({ a: [str, true], b: [num, true] }), context)).toBe(
      undefined,
    );
    expect(decodes(obj({ a: [str, true] }), obj({ a: [str, false] }), context)).toMatch(
      /required but optional/,
    );
    expect(decodes(obj({ a: [str, true] }), obj({}), context)).toMatch(/required but not sent/);
    expect(decodes(obj({ a: [str, false] }), obj({}), context)).toBe(undefined);
  });

  it("rejects literals and union variants the decoder does not know", () => {
    expect(decodes(literal("a", "b"), literal("a"), context)).toBe(undefined);
    expect(decodes(literal("a"), literal("a", "b"), context)).toMatch(/literal "b"/);
    const known: Shape = { t: "union", m: [event("x")] };
    const widened: Shape = { t: "union", m: [event("x"), event("y")] };
    expect(decodes(widened, known, context)).toBe(undefined);
    expect(decodes(known, widened, context)).toMatch(/variant type="y"/);
  });

  it("follows references through both definition tables and stops on cycles", () => {
    const list: Shape = obj({ next: [{ t: "ref", n: "List" }, false], value: [str, true] });
    const definitions = { List: list };
    expect(
      decodes(
        { t: "ref", n: "List" },
        { t: "ref", n: "List" },
        {
          decoderDefinitions: definitions,
          encoderDefinitions: definitions,
        },
      ),
    ).toBe(undefined);
  });
});

describe("checkProtocolCompat", () => {
  const base = { minClient: 55, minServer: 55, sinceProtocol: {} };

  it("passes an added optional request field", () => {
    const current = snapshot(56, {
      requests: { "thread.read": obj({ threadId: [str, true], verbose: [str, false] }) },
    });
    expect(checkProtocolCompat({ ...base, current, snapshots: [snapshot(55)] })).toEqual([]);
  });

  it("fails a removed or newly required request field for older clients", () => {
    const removed = snapshot(56, { requests: { "thread.read": obj({}) } });
    const required = snapshot(56, {
      requests: { "thread.read": obj({ threadId: [str, true], scope: [str, true] }) },
    });
    // A removed field breaks older servers that still require it; a new required one breaks
    // older clients that never send it.
    expect(
      checkProtocolCompat({ ...base, current: removed, snapshots: [snapshot(55)] }).join("\n"),
    ).toMatch(/Protocol 55 servers reject thread\.read.*F5_PROTOCOL_MIN_SERVER/);
    expect(
      checkProtocolCompat({ ...base, current: required, snapshots: [snapshot(55)] }).join("\n"),
    ).toMatch(/thread\.read from protocol 55 clients no longer decode.*F5_PROTOCOL_MIN_CLIENT/);
  });

  it("fails a removed method until older clients leave the window", () => {
    const current = snapshot(56, { requests: {} });
    expect(checkProtocolCompat({ ...base, current, snapshots: [snapshot(55)] }).join("\n")).toMatch(
      /removed/,
    );
    expect(
      checkProtocolCompat({ ...base, minClient: 56, current, snapshots: [snapshot(55)] }),
    ).toEqual([]);
  });

  it("lets a new push variant raise only the client floor", () => {
    const current = snapshot(56, {
      pushes: {
        "orchestration.domainEvent": {
          t: "union",
          m: [event("thread.created"), event("thread.archived")],
        },
      },
    });
    expect(checkProtocolCompat({ ...base, current, snapshots: [snapshot(55)] }).join("\n")).toMatch(
      /Protocol 55 clients cannot decode push orchestration\.domainEvent/,
    );
    // Newer clients still read older servers, so the server floor can stay.
    expect(
      checkProtocolCompat({ ...base, minClient: 56, current, snapshots: [snapshot(55)] }),
    ).toEqual([]);
  });

  it("requires optional push fields so newer clients read older servers", () => {
    const current = snapshot(56, {
      pushes: {
        "orchestration.domainEvent": {
          t: "union",
          m: [event("thread.created", { title: [str, true] })],
        },
      },
    });
    expect(
      checkProtocolCompat({ ...base, minClient: 56, current, snapshots: [snapshot(55)] }).join(
        "\n",
      ),
    ).toMatch(/cannot decode push orchestration\.domainEvent from protocol 55 servers/);
  });

  it("requires a since entry for a method older servers lack", () => {
    const current = snapshot(56, {
      requests: {
        "thread.read": obj({ threadId: [str, true] }),
        "thread.share": obj({ threadId: [str, true] }),
      },
    });
    expect(checkProtocolCompat({ ...base, current, snapshots: [snapshot(55)] }).join("\n")).toMatch(
      /WS_METHOD_SINCE_PROTOCOL\["thread\.share"\] = 56/,
    );
    expect(
      checkProtocolCompat({
        ...base,
        sinceProtocol: { "thread.share": 56 },
        current,
        snapshots: [snapshot(55)],
      }),
    ).toEqual([]);
  });
});

describe("internSnapshot", () => {
  it("shares repeated subtrees without changing compatibility", () => {
    const big = obj(
      Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`field${i}`, [str, true]])),
    );
    const raw = snapshot(55, {
      requests: { a: obj({ x: [big, true] }), b: obj({ y: [big, true] }) },
    });
    const interned = internSnapshot(raw);
    expect(Object.keys(interned.definitions)).toHaveLength(1);
    expect(JSON.stringify(interned).length).toBeLessThan(JSON.stringify(raw).length);
    expect(
      checkProtocolCompat({
        current: { ...interned, protocolVersion: 56 },
        snapshots: [raw],
        minClient: 55,
        minServer: 55,
        sinceProtocol: {},
      }),
    ).toEqual([]);
  });
});

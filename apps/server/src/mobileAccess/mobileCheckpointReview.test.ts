import { ThreadId } from "@t3tools/contracts";
import { Effect } from "effect";
import { expect, it } from "vitest";
import { readMobileCheckpointReview } from "./mobileCheckpointReview.ts";

const range = { threadId: ThreadId.makeUnsafe("thread"), fromTurnCount: 0, toTurnCount: 3 };
const shortPatch = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-A\n+B\n";

it("keeps complete files after an oversized streamed section", async () => {
  const result = await readMobileCheckpointReview(
    (input, write) =>
      Effect.sync(() => {
        expect(input).toEqual(range);
        write?.("diff --git a/big b/big\n");
        for (let index = 0; index < 2048; index++) write?.("+" + "a".repeat(1024) + "\n");
        write?.(shortPatch);
        return { ...input, diff: "" };
      }),
    range,
    () => true,
  );
  expect(result).toEqual({ patch: shortPatch, truncated: true });
});

it("withholds the patch after device revocation during the read", async () => {
  let allowed = true;
  await expect(
    readMobileCheckpointReview(
      (input, write) =>
        Effect.sync(() => {
          write?.(shortPatch);
          allowed = false;
          return { ...input, diff: "" };
        }),
      range,
      () => allowed,
    ),
  ).rejects.toMatchObject({ code: "forbidden" });
});

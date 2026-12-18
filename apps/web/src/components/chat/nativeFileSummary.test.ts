import { expect, it } from "vitest";
import { nativeFileSummary } from "./nativeFileSummary";

it("keeps backup and unsafe link counts separate in the dry run", () => {
  expect(
    nativeFileSummary({ canRewind: true, skippedLinks: 1, skippedForFailedBackup: 1 }),
  ).toContain("1 unsafe link skipped · 1 file skipped because backup failed");
  expect(nativeFileSummary({ canRewind: true })).not.toContain("skipped");
});

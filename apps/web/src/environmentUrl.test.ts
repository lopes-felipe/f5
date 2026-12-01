import { expect, it, vi } from "vitest";
import { environmentUrl } from "./environmentUrl";
import { localPathBridge } from "./localPathBridge";

it("keeps relative assets on their environment's gateway", () => {
  const id = "b".repeat(32);
  expect(environmentUrl(id, "/attachments/abc?download=1", "")).toBe(
    "/env/" + id + "/attachments/abc?download=1",
  );
  expect(environmentUrl("local", "/attachments/abc", "")).toBe("/attachments/abc");
  expect(() => environmentUrl(id, "/%2e%2e/%2e%2e/auth/status", "")).toThrow(
    "URL leaves its environment.",
  );
});

it("refuses a remote path before invoking the desktop bridge", () => {
  const open = vi.fn();
  expect(() =>
    localPathBridge({ environmentId: "b".repeat(32), path: "/repo/file" }, open),
  ).toThrow("requires a path on this computer");
  expect(open).not.toHaveBeenCalled();
});

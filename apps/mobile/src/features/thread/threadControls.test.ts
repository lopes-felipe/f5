import { expect, it, vi } from "vitest";

vi.mock("../../core/sync", () => ({ mobileSync: {} }));
vi.mock("../security/AppLock", () => ({ confirmWithDevice: async () => true }));
vi.mock("react-native", () => ({ ActionSheetIOS: {} }));
vi.mock("../../design/haptics", () => ({ haptic: {} }));
vi.mock("../../design/toast", () => ({ showToast: () => {} }));
const { raisesAccess } = await import("./threadControls");

const controls = {
  revision: "r",
  current: { model: "m", interactionMode: "default" as const, runtimeMode: "approval-required" },
  models: [],
  runtimeModes: [
    { id: "read-only", label: "Read only" },
    { id: "approval-required", label: "Ask" },
    { id: "full-access", label: "Full access" },
  ],
  canChangeModel: true,
};

it("treats a later runtime mode as more access", () => {
  expect(raisesAccess(controls, "full-access")).toBe(true);
  expect(raisesAccess(controls, "read-only")).toBe(false);
  expect(raisesAccess(controls, "approval-required")).toBe(false);
  expect(raisesAccess(controls, "unknown")).toBe(false);
  expect(
    raisesAccess(
      { ...controls, current: { ...controls.current, runtimeMode: "legacy" } },
      "read-only",
    ),
  ).toBe(true);
});

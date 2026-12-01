import { expect, it, vi } from "vitest";

vi.mock("expo-file-system/legacy", () => ({}));
const { decodeAppPreferences, defaultAppPreferences } = await import("./appPreferences");

it("keeps valid stored preferences and defaults the rest", () => {
  expect(decodeAppPreferences(null)).toEqual(defaultAppPreferences);
  expect(
    decodeAppPreferences({
      appearance: "dark",
      lockEnabled: true,
      lockAfterMinutes: 15,
      confirmApprovals: "yes",
      useHostTheme: true,
    }),
  ).toEqual({
    ...defaultAppPreferences,
    appearance: "dark",
    lockEnabled: true,
    lockAfterMinutes: 15,
    useHostTheme: true,
  });
  expect(decodeAppPreferences({ appearance: "sepia", lockAfterMinutes: 7 })).toEqual(
    defaultAppPreferences,
  );
});

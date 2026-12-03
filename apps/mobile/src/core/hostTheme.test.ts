import { expect, it } from "vitest";
import { graphite } from "../design/tokens";
import { hostTokensFrom } from "./hostTheme";

const core = {
  background: "#101010",
  foreground: "#fafafa",
  card: "#151515",
  primary: "#ff5500",
  "primary-foreground": "#ffffff",
};

it("fills tokens the host leaves out from Graphite", () => {
  const tokens = hostTokensFrom({ revision: "1", themeId: "t", light: core, dark: core })!;
  expect(tokens.dark.primary).toBe("#ff5500");
  expect(tokens.dark.chrome).toBe(graphite.dark.chrome);
  expect(tokens.light.attention).toBe(graphite.light.attention);
});

it("ignores a theme without its core surface tokens", () => {
  const { primary: _primary, ...partial } = core;
  expect(hostTokensFrom({ revision: "1", themeId: "t", light: partial, dark: core })).toBeNull();
});

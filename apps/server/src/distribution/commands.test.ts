import { expect, it } from "vitest";
import { runDistributionCommand } from "./commands";

const sha = "a".repeat(64);

it("validates staged and directory installs before taking the install lock", async () => {
  await expect(runDistributionCommand(["stage"])).rejects.toThrow(
    "f5 stage requires --archive-dir and --sha256.",
  );
  await expect(runDistributionCommand(["install", "--archive-dir", "/runtime"])).rejects.toThrow(
    "Use --archive-dir with --sha256.",
  );
  await expect(runDistributionCommand(["update", "--sha256", sha])).rejects.toThrow(
    "--sha256 requires --archive or --archive-dir.",
  );
  await expect(
    runDistributionCommand(["update", "--staged", "1.0.0", "--archive-dir", "/runtime"]),
  ).rejects.toThrow("Use only one of");
  await expect(runDistributionCommand(["install", "--staged", "1.0.0"])).rejects.toThrow(
    "Unknown install option: --staged",
  );
  await expect(runDistributionCommand(["stage", "--manifest", "https://x"])).rejects.toThrow(
    "Unknown stage option: --manifest",
  );
});

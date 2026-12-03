import { expect, it } from "vitest";
import { blockingIgnoredEntries, type IgnoredFilesRemovalPolicy } from "./worktreeIgnoredFiles.ts";
import { blockingIgnoredEntriesOnDisk } from "./worktreeIgnoredFiles.ts";
import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";

it("recognizes only the explicit F5 desktop outputs", () => {
  expect(
    blockingIgnoredEntries(
      [
        "apps/desktop/dist-electron/",
        "apps/desktop/dist-native/",
        "apps/desktop/.electron-runtime/",
        "custom/dist-native/",
        "secrets/",
      ],
      { kind: "rebuildable" },
    ),
  ).toEqual(["custom/dist-native/", "secrets/"]);
});

it("rechecks empty ignored directories, protects newly written secrets and environment paths", async () => {
  const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-empty-ignored-"));
  try {
    for (const name of ["secrets", ".env.private", "unknown"])
      await FS.mkdir(Path.join(root, name));
    const policy = { kind: "rebuildable" } as const;
    expect(
      await blockingIgnoredEntriesOnDisk(root, ["secrets/", ".env.private/", "unknown/"], policy),
    ).toEqual([".env.private/"]);
    await FS.writeFile(Path.join(root, "secrets", "credentials.json"), "{}");
    expect(await blockingIgnoredEntriesOnDisk(root, ["secrets/"], policy)).toEqual(["secrets/"]);
  } finally {
    await FS.rm(root, { recursive: true, force: true });
  }
});

it("looks inside a build directory before trusting it by name", async () => {
  const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-build-ignored-"));
  try {
    const policy = { kind: "rebuildable" } as const;
    const entries = ["dist/", "build/", "out/", "target/", "coverage/", "node_modules/"];
    for (const entry of entries) {
      await FS.mkdir(Path.join(root, entry, "nested", "deeper"), { recursive: true });
      await FS.writeFile(Path.join(root, entry, "nested", "bundle.js"), "built");
    }
    // Nothing but build output: every directory goes, as before.
    expect(await blockingIgnoredEntriesOnDisk(root, entries, policy)).toEqual([]);

    // Local files nobody can rebuild, wherever they sit in the directory.
    await FS.writeFile(Path.join(root, "dist", ".env"), "TOKEN=1");
    await FS.writeFile(Path.join(root, "build", "nested", "deeper", "dev.sqlite"), "data");
    await FS.writeFile(Path.join(root, "out", "nested", "credentials.json"), "{}");
    await FS.symlink("/somewhere/else", Path.join(root, "target", "nested", "server.pem"));
    // Installed packages are a registry's content: their `.env` files are not the user's.
    await FS.writeFile(Path.join(root, "node_modules", "nested", ".env"), "EXAMPLE=1");
    expect((await blockingIgnoredEntriesOnDisk(root, entries, policy)).toSorted()).toEqual([
      "build/",
      "dist/",
      "out/",
      "target/",
    ]);
    // The name-only answer has not changed: it is the disk check that refuses.
    expect(blockingIgnoredEntries(entries, policy)).toEqual([]);
    // A directory that went away since it was listed holds nothing to lose.
    await FS.rm(Path.join(root, "dist"), { recursive: true });
    expect(await blockingIgnoredEntriesOnDisk(root, ["dist/"], policy)).toEqual([]);
  } finally {
    await FS.rm(root, { recursive: true, force: true });
  }
});

it("keeps a build directory that holds a nested Git repository", async () => {
  const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-nested-repo-ignored-"));
  try {
    const policy = { kind: "rebuildable" } as const;
    const entries = ["dist/", "build/", "out/"];
    for (const entry of entries) await FS.mkdir(Path.join(root, entry), { recursive: true });
    // A clone inside a build directory: Git status reports neither it nor its work.
    await FS.mkdir(Path.join(root, "dist", "vendor", "lib", ".git"), { recursive: true });
    // A bare repository, recognized by its layout.
    for (const name of ["HEAD", "objects", "refs"])
      if (name === "HEAD") await FS.writeFile(Path.join(root, "build", name), "ref: x\n");
      else await FS.mkdir(Path.join(root, "build", name));
    await FS.writeFile(Path.join(root, "out", "bundle.js"), "built");

    expect((await blockingIgnoredEntriesOnDisk(root, entries, policy)).toSorted()).toEqual([
      "build/",
      "dist/",
    ]);
  } finally {
    await FS.rm(root, { recursive: true, force: true });
  }
});

it("keeps installed packages that are Git clones without reading node_modules in full", async () => {
  const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "f5-node-modules-repo-"));
  try {
    const policy = { kind: "rebuildable" } as const;
    const entries = ["node_modules/", "dist/", "packages/app/node_modules/"];
    await FS.mkdir(Path.join(root, "node_modules", "registry-pkg", "lib"), { recursive: true });
    await FS.writeFile(Path.join(root, "node_modules", "registry-pkg", ".env"), "EXAMPLE=1");
    await FS.mkdir(Path.join(root, "dist", "node_modules", "@scope", "linked", ".git"), {
      recursive: true,
    });
    await FS.mkdir(Path.join(root, "packages", "app", "node_modules", "cloned", ".git"), {
      recursive: true,
    });
    // Deeper than a package folder is not read: transitive contents are the registry's.
    await FS.mkdir(Path.join(root, "node_modules", "registry-pkg", "lib", "vendor", ".git"), {
      recursive: true,
    });

    expect((await blockingIgnoredEntriesOnDisk(root, entries, policy)).toSorted()).toEqual([
      "dist/",
      "packages/app/node_modules/",
    ]);
  } finally {
    await FS.rm(root, { recursive: true, force: true });
  }
});

it("keeps the conservative default node_modules exception without approving other ignored paths", () => {
  expect(
    blockingIgnoredEntries(["node_modules/", "apps/web/node_modules/", ".env", "dist/"]),
  ).toEqual([".env", "dist/"]);
});

it("requires explicit approval of every ignored path for manual removal", () => {
  const entries = ["node_modules/", "dist/", ".env"];
  expect(blockingIgnoredEntries(entries, { kind: "manual" })).toEqual(entries);
  expect(blockingIgnoredEntries(entries, { kind: "manual", approvedEntries: entries })).toEqual([]);
  expect(
    blockingIgnoredEntries([...entries, ".env.local"], {
      kind: "manual",
      approvedEntries: entries,
    }),
  ).toEqual([".env.local"]);
});

it("does not treat parent, wildcard, or similar directory names as approval", () => {
  expect(
    blockingIgnoredEntries(["dist/", "dist-private/", ".env"], {
      kind: "manual",
      approvedEntries: ["dist", "*", "../.env"],
    }),
  ).toEqual(["dist/", "dist-private/", ".env"]);
});

it("rejects newly appearing node_modules after a manual review", () => {
  expect(
    blockingIgnoredEntries([".env", "node_modules/"], {
      kind: "manual",
      approvedEntries: [".env"],
    }),
  ).toEqual(["node_modules/"]);
});

it("lets storage cleanup delete rebuildable outputs but keeps other ignored files protected", () => {
  expect(
    blockingIgnoredEntries(
      [
        "apps/web/dist/",
        ".turbo/",
        "apps/server/tsconfig.tsbuildinfo",
        "apps/desktop/native/macos/.build/",
        "node_modules/",
        ".DS_Store",
        ".env",
        "data.sqlite",
        "foo/",
        "dist-private/",
      ],
      { kind: "rebuildable" },
    ),
  ).toEqual([".env", "data.sqlite", "foo/", "dist-private/"]);
});

it("ignores approval data in protection mode and retains the node_modules exemption", () => {
  const policy = { kind: "protect", approvedEntries: [".env"] } as IgnoredFilesRemovalPolicy;
  expect(blockingIgnoredEntries([".env", "node_modules/"], policy)).toEqual([".env"]);
});

it("lets automatic cleanup delete build output but never local files", () => {
  const entries = [
    "dist/",
    "private.db",
    ".envrc",
    "node_modules/",
    ".env",
    "nested/.env.production",
  ];
  expect(
    blockingIgnoredEntries([...entries, "id_rsa", "terraform.tfstate"], { kind: "rebuildable" }),
  ).toEqual([
    "private.db",
    ".envrc",
    ".env",
    "nested/.env.production",
    "id_rsa",
    "terraform.tfstate",
  ]);
  expect(blockingIgnoredEntries(entries, { kind: "manual" })).toEqual(entries);
  expect(blockingIgnoredEntries(entries, { kind: "protect" })).toEqual(
    entries.filter((entry) => entry !== "node_modules/"),
  );
});

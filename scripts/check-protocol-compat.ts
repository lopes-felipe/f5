#!/usr/bin/env bun
/**
 * Keeps the remote-environment protocol window honest.
 *
 *   bun scripts/check-protocol-compat.ts          check the contracts against the snapshots
 *   bun scripts/check-protocol-compat.ts --write  record the current protocol's snapshot and
 *                                                 drop snapshots below the window
 *
 * `<N>.json` is the latest snapshot at protocol N. `<N>.base.json` keeps the first snapshot
 * recorded at N, because two-way compatibility is not transitive: dropping an optional field
 * and re-adding it with another type passes each step but breaks builds released in between.
 *
 * See docs/protocol-compatibility.md for the rules.
 */
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import {
  F5_PROTOCOL_MIN_CLIENT,
  F5_PROTOCOL_MIN_SERVER,
  F5_PROTOCOL_VERSION,
  OrchestrationGetStartupSnapshotResult,
  ServerConfig,
  WebSocketRequest,
  WS_METHOD_SINCE_PROTOCOL,
  WsPush,
} from "@t3tools/contracts";
import {
  checkFloorSnapshot,
  checkProtocolCompat,
  decodes,
  SINGULAR,
  internSnapshot,
  shapeOf,
  type ProtocolSnapshot,
  type Shape,
} from "./lib/protocol-compat.ts";

const SNAPSHOT_DIR = join(import.meta.dirname, "..", "packages", "contracts", "protocol-snapshots");

type SchemaLike = Schema.Top & { readonly members?: readonly SchemaLike[] };
const flatten = (schema: SchemaLike): SchemaLike[] =>
  schema.members ? schema.members.flatMap(flatten) : [schema];

export function buildSnapshot(): ProtocolSnapshot {
  const definitions: Record<string, Shape> = {};
  type Root = { $ref?: string; properties?: Record<string, { enum?: unknown[] }> };
  const toShape = (schema: Schema.Top) => {
    const document = Schema.toJsonSchemaDocument(schema);
    const sources = (document.definitions ?? {}) as Record<string, Root>;
    let root = document.schema as Root;
    for (let depth = 0; root.$ref && depth < 8; depth++)
      root = sources[root.$ref.split("/").pop()!] ?? {};
    return { shape: shapeOf(document.schema, sources, definitions, ""), root };
  };
  const literal = (root: { properties?: Record<string, { enum?: unknown[] }> }, key: string) => {
    const value = root.properties?.[key]?.enum?.[0];
    if (typeof value !== "string") throw new Error(`A protocol schema has no literal ${key}.`);
    return value;
  };
  const requests: Record<string, Shape> = {};
  for (const member of flatten((WebSocketRequest.fields as { body: SchemaLike }).body)) {
    const { shape, root } = toShape(member);
    requests[literal(root, "_tag")] = shape;
  }
  const pushes: Record<string, Shape> = {};
  for (const member of flatten(WsPush as SchemaLike)) {
    const { shape, root } = toShape(member);
    const channel = literal(root, "channel");
    const envelope = shape.t === "ref" ? definitions[shape.n] : shape;
    pushes[channel] = envelope?.t === "obj" ? (envelope.p.data?.s ?? { t: "any" }) : shape;
  }
  const responses: Record<string, Shape> = {
    "orchestration.getStartupSnapshot": toShape(OrchestrationGetStartupSnapshotResult).shape,
    "server.getConfig": toShape(ServerConfig).shape,
  };
  return internSnapshot({
    protocolVersion: F5_PROTOCOL_VERSION,
    requests: sortKeys(requests),
    pushes: sortKeys(pushes),
    responses: sortKeys(responses),
    definitions: sortKeys(definitions),
  });
}

function sortKeys<T>(record: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));
}

/** One entry per line keeps diffs readable and stays stable under the JSON formatter. */
export function serializeSnapshot(snapshot: ProtocolSnapshot): string {
  const section = (record: Readonly<Record<string, Shape>>) =>
    "{\n" +
    Object.entries(record)
      .map(([key, value]) => `    ${JSON.stringify(key)}: ${JSON.stringify(value)}`)
      .join(",\n") +
    "\n  }";
  return (
    "{\n" +
    `  "protocolVersion": ${snapshot.protocolVersion},\n` +
    `  "requests": ${section(snapshot.requests)},\n` +
    `  "pushes": ${section(snapshot.pushes)},\n` +
    `  "responses": ${section(snapshot.responses)},\n` +
    `  "definitions": ${section(snapshot.definitions)}\n` +
    "}\n"
  );
}

interface StoredSnapshot {
  readonly name: string;
  readonly base: boolean;
  readonly snapshot: ProtocolSnapshot;
}

async function readSnapshots(): Promise<StoredSnapshot[]> {
  const names = await readdir(SNAPSHOT_DIR);
  const stored = await Promise.all(
    names
      .filter((name) => /^\d+(?:\.base)?\.json$/u.test(name))
      .map(async (name) => ({
        name,
        base: name.endsWith(".base.json"),
        snapshot: JSON.parse(await readFile(join(SNAPSHOT_DIR, name), "utf8")) as ProtocolSnapshot,
      })),
  );
  return stored.sort((a, b) => a.snapshot.protocolVersion - b.snapshot.protocolVersion);
}

/** Changes at the same protocol number must stay compatible both ways and add nothing new. */
export function checkSameVersion(previous: ProtocolSnapshot, current: ProtocolSnapshot): string[] {
  const problems: string[] = [];
  const both = (a: ProtocolSnapshot, b: ProtocolSnapshot) => ({
    decoderDefinitions: a.definitions,
    encoderDefinitions: b.definitions,
  });
  for (const kind of ["requests", "pushes", "responses"] as const) {
    for (const [name, shape] of Object.entries(current[kind])) {
      const before = previous[kind][name];
      if (!before) {
        if (kind === "requests")
          problems.push(
            `${name} is new. Bump F5_PROTOCOL_VERSION so clients can tell which servers serve it.`,
          );
        continue;
      }
      const forward = decodes(before, shape, both(previous, current));
      const backward = decodes(shape, before, both(current, previous));
      if (forward || backward)
        problems.push(
          `${SINGULAR[kind]} ${name} changed incompatibly without a protocol bump (${forward ?? backward}).`,
        );
    }
    if (kind === "requests")
      for (const name of Object.keys(previous.requests))
        if (!current.requests[name])
          problems.push(
            `${name} was removed. Bump F5_PROTOCOL_VERSION and F5_PROTOCOL_MIN_CLIENT.`,
          );
  }
  return problems;
}

async function main() {
  const write = process.argv.includes("--write");
  const current = buildSnapshot();
  const stored = await readSnapshots();
  const snapshots = stored.map((entry) => entry.snapshot);
  const atCurrent = stored.filter(
    (entry) => entry.snapshot.protocolVersion === current.protocolVersion,
  );
  const sameVersion = atCurrent.find((entry) => !entry.base)?.snapshot;
  const base = atCurrent.find((entry) => entry.base)?.snapshot;
  const problems = [
    ...checkFloorSnapshot(
      snapshots.map((snapshot) => snapshot.protocolVersion),
      current.protocolVersion,
      F5_PROTOCOL_MIN_CLIENT,
      F5_PROTOCOL_MIN_SERVER,
    ),
    ...checkProtocolCompat({
      current,
      snapshots,
      minClient: F5_PROTOCOL_MIN_CLIENT,
      minServer: F5_PROTOCOL_MIN_SERVER,
      sinceProtocol: WS_METHOD_SINCE_PROTOCOL,
    }),
    ...(sameVersion ? checkSameVersion(sameVersion, current) : []),
    ...(base
      ? checkSameVersion(base, current).map((problem) => problem + " (first recorded)")
      : []),
  ];
  if (problems.length > 0) {
    console.error(
      "Protocol compatibility check failed:\n" + problems.map((p) => "- " + p).join("\n"),
    );
    process.exitCode = 1;
    return;
  }
  const serialized = serializeSnapshot(current);
  const file = join(SNAPSHOT_DIR, `${current.protocolVersion}.json`);
  if (write) {
    await mkdir(SNAPSHOT_DIR, { recursive: true });
    // The first snapshot at this protocol stays as the base for later same-version changes.
    if (sameVersion && !base && serializeSnapshot(sameVersion) !== serialized)
      await writeFile(
        join(SNAPSHOT_DIR, `${current.protocolVersion}.base.json`),
        serializeSnapshot(sameVersion),
      );
    await writeFile(file, serialized);
    const floor = Math.min(F5_PROTOCOL_MIN_CLIENT, F5_PROTOCOL_MIN_SERVER);
    for (const old of stored)
      if (old.snapshot.protocolVersion < floor) await rm(join(SNAPSHOT_DIR, old.name));
    console.log(`Wrote ${file}.`);
    return;
  }
  if (!sameVersion || serializeSnapshot(sameVersion) !== serialized) {
    console.error(
      `The protocol ${current.protocolVersion} snapshot is ${sameVersion ? "out of date" : "missing"}. ` +
        "Run `bun scripts/check-protocol-compat.ts --write` and commit the result.",
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    `Protocol ${current.protocolVersion} is compatible with clients from ${F5_PROTOCOL_MIN_CLIENT} and servers from ${F5_PROTOCOL_MIN_SERVER}.`,
  );
}

if (import.meta.main) await main();

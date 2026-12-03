/**
 * Structural protocol snapshots and the compatibility rules for the remote-environment window.
 *
 * A snapshot reduces every RPC request body and push payload to a compact shape: objects with
 * required and optional properties, unions, enums, arrays, records and primitives. Value checks
 * such as patterns and lengths are ignored; they rarely change and never change decodability of
 * the values a peer actually sends.
 *
 * `decodes(decoder, encoder)` answers whether every value the encoder shape can produce is
 * accepted by the decoder shape. Effect structs ignore excess properties, so a property only the
 * encoder knows is fine; a property the decoder requires must be required by the encoder.
 */

export type Shape =
  | { readonly t: "any" }
  | { readonly t: "str" | "num" | "bool" | "null" }
  | { readonly t: "enum"; readonly v: readonly string[] }
  | { readonly t: "arr"; readonly i: Shape }
  | { readonly t: "tup"; readonly i: readonly Shape[] }
  | { readonly t: "rec"; readonly v: Shape }
  | {
      readonly t: "obj";
      readonly p: Readonly<Record<string, { readonly s: Shape; readonly r: boolean }>>;
      readonly x?: Shape;
    }
  | { readonly t: "union"; readonly m: readonly Shape[] }
  | { readonly t: "ref"; readonly n: string };

export interface ProtocolSnapshot {
  readonly protocolVersion: number;
  readonly requests: Readonly<Record<string, Shape>>;
  readonly pushes: Readonly<Record<string, Shape>>;
  readonly responses: Readonly<Record<string, Shape>>;
  readonly definitions: Readonly<Record<string, Shape>>;
}

type JsonNode = Record<string, unknown>;

const isNode = (value: unknown): value is JsonNode =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const STRUCTURAL_KEYWORDS = [
  "$ref",
  "anyOf",
  "oneOf",
  "allOf",
  "const",
  "enum",
  "type",
  "properties",
  "items",
  "prefixItems",
  "additionalProperties",
  "patternProperties",
];

const isStructural = (value: unknown): value is JsonNode =>
  isNode(value) && STRUCTURAL_KEYWORDS.some((keyword) => keyword in value);

/** Normalizes one JSON Schema node, collecting referenced definitions into `definitions`. */
export function shapeOf(
  node: unknown,
  sourceDefinitions: Readonly<Record<string, unknown>>,
  definitions: Record<string, Shape>,
  prefix: string,
): Shape {
  if (node === true || !isNode(node)) return { t: "any" };
  if (typeof node.$ref === "string") {
    const local = node.$ref.split("/").pop()!;
    const name = prefix + local;
    if (!(name in definitions)) {
      definitions[name] = { t: "any" };
      definitions[name] = shapeOf(sourceDefinitions[local], sourceDefinitions, definitions, prefix);
    }
    return { t: "ref", n: name };
  }
  if (Array.isArray(node.allOf)) {
    // Effect puts value refinements (minimum, pattern, lengths) in allOf next to the type, so
    // only members that describe structure take part in the shape.
    const { allOf, ...base } = node;
    const parts = [...(isStructural(base) ? [base] : []), ...allOf.filter(isStructural)];
    if (parts.length === 1) return shapeOf(parts[0], sourceDefinitions, definitions, prefix);
    // An intersection of several structural schemas is not modelled.
    return { t: "any" };
  }
  const members = (node.anyOf ?? node.oneOf) as unknown[] | undefined;
  if (Array.isArray(members)) {
    const shapes = members.flatMap((member) => {
      const shape = shapeOf(member, sourceDefinitions, definitions, prefix);
      return shape.t === "union" ? shape.m : [shape];
    });
    return shapes.length === 1 ? shapes[0]! : { t: "union", m: shapes };
  }
  if ("const" in node) return { t: "enum", v: [JSON.stringify(node.const)] };
  if (Array.isArray(node.enum))
    return { t: "enum", v: node.enum.map((value) => JSON.stringify(value)).sort() };
  if (Array.isArray(node.type)) {
    return {
      t: "union",
      m: node.type.map((type) =>
        shapeOf({ ...node, type }, sourceDefinitions, definitions, prefix),
      ),
    };
  }
  switch (node.type) {
    case "string":
      return { t: "str" };
    case "number":
    case "integer":
      return { t: "num" };
    case "boolean":
      return { t: "bool" };
    case "null":
      return { t: "null" };
    case "array":
      if (Array.isArray(node.prefixItems)) {
        return {
          t: "tup",
          i: node.prefixItems.map((item) => shapeOf(item, sourceDefinitions, definitions, prefix)),
        };
      }
      return { t: "arr", i: shapeOf(node.items, sourceDefinitions, definitions, prefix) };
    case "object": {
      const properties = isNode(node.properties) ? node.properties : {};
      const required = new Set(Array.isArray(node.required) ? (node.required as string[]) : []);
      const extra =
        isNode(node.additionalProperties) || node.additionalProperties === true
          ? shapeOf(node.additionalProperties, sourceDefinitions, definitions, prefix)
          : isNode(node.patternProperties)
            ? shapeOf(
                { anyOf: Object.values(node.patternProperties) },
                sourceDefinitions,
                definitions,
                prefix,
              )
            : undefined;
      const keys = Object.keys(properties).sort();
      if (keys.length === 0 && extra) return { t: "rec", v: extra };
      return {
        t: "obj",
        p: Object.fromEntries(
          keys.map((key) => [
            key,
            {
              s: shapeOf(properties[key], sourceDefinitions, definitions, prefix),
              r: required.has(key),
            },
          ]),
        ),
        ...(extra ? { x: extra } : {}),
      };
    }
    default:
      return { t: "any" };
  }
}

/**
 * Replaces repeated subtrees with content-addressed definitions. Effect inlines most schemas, so
 * large unions such as domain events would otherwise repeat in every place that embeds them.
 */
export function internSnapshot(snapshot: ProtocolSnapshot, minBytes = 160): ProtocolSnapshot {
  const counts = new Map<string, number>();
  const children = (shape: Shape): Shape[] => {
    switch (shape.t) {
      case "arr":
        return [shape.i];
      case "tup":
        return [...shape.i];
      case "rec":
        return [shape.v];
      case "union":
        return [...shape.m];
      case "obj":
        return [...Object.values(shape.p).map((p) => p.s), ...(shape.x ? [shape.x] : [])];
      default:
        return [];
    }
  };
  const count = (shape: Shape) => {
    const key = JSON.stringify(shape);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if ((counts.get(key) ?? 0) === 1) for (const child of children(shape)) count(child);
  };
  const roots = [
    ...Object.values(snapshot.requests),
    ...Object.values(snapshot.pushes),
    ...Object.values(snapshot.responses),
    ...Object.values(snapshot.definitions),
  ];
  for (const root of roots) count(root);
  const definitions: Record<string, Shape> = {};
  const names = new Map<string, string>();
  const hash = (text: string) => {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let index = 0; index < text.length; index++) {
      const code = text.charCodeAt(index);
      h1 = Math.imul(h1 ^ code, 16777619) >>> 0;
      h2 = Math.imul(h2 + code, 2246822519) >>> 0;
    }
    return "#" + h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
  };
  const rewrite = (shape: Shape, root = false): Shape => {
    const key = JSON.stringify(shape);
    if (!root && (counts.get(key) ?? 0) > 1 && key.length >= minBytes) {
      let name = names.get(key);
      if (!name) {
        name = hash(key);
        names.set(key, name);
        definitions[name] = rewrite(shape, true);
      }
      return { t: "ref", n: name };
    }
    switch (shape.t) {
      case "arr":
        return { t: "arr", i: rewrite(shape.i) };
      case "tup":
        return { t: "tup", i: shape.i.map((item) => rewrite(item)) };
      case "rec":
        return { t: "rec", v: rewrite(shape.v) };
      case "union":
        return { t: "union", m: shape.m.map((member) => rewrite(member)) };
      case "obj":
        return {
          t: "obj",
          p: Object.fromEntries(
            Object.entries(shape.p).map(([name, property]) => [
              name,
              { s: rewrite(property.s), r: property.r },
            ]),
          ),
          ...(shape.x ? { x: rewrite(shape.x) } : {}),
        };
      default:
        return shape;
    }
  };
  const map = (record: Readonly<Record<string, Shape>>) =>
    Object.fromEntries(Object.entries(record).map(([name, shape]) => [name, rewrite(shape)]));
  const requests = map(snapshot.requests);
  const pushes = map(snapshot.pushes);
  const responses = map(snapshot.responses);
  const named = map(snapshot.definitions);
  return {
    protocolVersion: snapshot.protocolVersion,
    requests,
    pushes,
    responses,
    definitions: Object.fromEntries(
      Object.entries({ ...named, ...definitions }).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
}

/** Reads a stable member key for union matching: a single-literal discriminator when present. */
function memberKey(shape: Shape, resolve: (shape: Shape) => Shape): string {
  const resolved = resolve(shape);
  if (resolved.t === "obj") {
    for (const name of ["_tag", "type", "channel", "kind", "status"]) {
      const property = resolved.p[name];
      if (!property) continue;
      const value = resolve(property.s);
      if (value.t === "enum" && value.v.length === 1) return name + "=" + value.v[0];
    }
  }
  if (resolved.t === "enum") return "enum";
  return resolved.t;
}

export interface CompatContext {
  readonly decoderDefinitions: Readonly<Record<string, Shape>>;
  readonly encoderDefinitions: Readonly<Record<string, Shape>>;
}

/** Returns the first reason the decoder rejects some encoder value, or undefined if compatible. */
export function decodes(
  decoder: Shape,
  encoder: Shape,
  context: CompatContext,
  path = "",
  inProgress = new Set<string>(),
): string | undefined {
  // `inProgress` holds the ref pairs on the current recursion path: a pair met again is
  // assumed compatible (coinduction). A pair leaves the set once decided, so a union branch
  // that rejects a pair cannot make a later branch skip it.
  if (decoder.t === "ref" && encoder.t === "ref") {
    const key = decoder.n + "|" + encoder.n;
    if (inProgress.has(key)) return undefined;
    inProgress.add(key);
    try {
      return decodesResolved(decoder, encoder, context, path, inProgress);
    } finally {
      inProgress.delete(key);
    }
  }
  return decodesResolved(decoder, encoder, context, path, inProgress);
}

function decodesResolved(
  decoder: Shape,
  encoder: Shape,
  context: CompatContext,
  path: string,
  inProgress: Set<string>,
): string | undefined {
  const resolveDecoder = (shape: Shape): Shape =>
    shape.t === "ref" ? resolveDecoder(context.decoderDefinitions[shape.n] ?? { t: "any" }) : shape;
  const resolveEncoder = (shape: Shape): Shape =>
    shape.t === "ref" ? resolveEncoder(context.encoderDefinitions[shape.n] ?? { t: "any" }) : shape;
  const d = decoder.t === "ref" ? resolveDecoder(decoder) : decoder;
  const e = encoder.t === "ref" ? resolveEncoder(encoder) : encoder;
  const recurse = (nextDecoder: Shape, nextEncoder: Shape, nextPath: string) =>
    decodes(nextDecoder, nextEncoder, context, nextPath, inProgress);

  if (d.t === "any") return undefined;
  if (e.t === "union") {
    for (const member of e.m) {
      const reason = recurse(d, member, path);
      if (reason) return reason;
    }
    return undefined;
  }
  if (d.t === "union") {
    const key = memberKey(e, resolveEncoder);
    const keyed = d.m.find((member) => memberKey(member, resolveDecoder) === key);
    if (keyed && key.includes("=")) return recurse(keyed, e, path + "[" + key + "]");
    for (const member of d.m) if (!recurse(member, e, path)) return undefined;
    return `${path || "value"}: variant ${key} is not accepted`;
  }
  if (e.t === "any") return `${path || "value"}: became untyped`;
  if (d.t === "enum") {
    if (e.t !== "enum") return `${path || "value"}: expects literals, receives ${e.t}`;
    const missing = e.v.filter((value) => !d.v.includes(value));
    return missing.length
      ? `${path || "value"}: literal ${missing.join(", ")} is not accepted`
      : undefined;
  }
  if (d.t === "str")
    return e.t === "str" || (e.t === "enum" && e.v.every((v) => v.startsWith('"')))
      ? undefined
      : `${path || "value"}: expects a string`;
  if (d.t === "num")
    return e.t === "num" || (e.t === "enum" && e.v.every((v) => !Number.isNaN(Number(v))))
      ? undefined
      : `${path || "value"}: expects a number`;
  if (d.t === "bool")
    return e.t === "bool" || (e.t === "enum" && e.v.every((v) => v === "true" || v === "false"))
      ? undefined
      : `${path || "value"}: expects a boolean`;
  if (d.t === "null")
    return e.t === "null" || (e.t === "enum" && e.v.every((v) => v === "null"))
      ? undefined
      : `${path || "value"}: expects null`;
  if (d.t === "arr") {
    if (e.t === "arr") return recurse(d.i, e.i, path + "[]");
    if (e.t === "tup") {
      for (const [index, item] of e.i.entries()) {
        const reason = recurse(d.i, item, path + "[" + index + "]");
        if (reason) return reason;
      }
      return undefined;
    }
    return `${path || "value"}: expects an array`;
  }
  if (d.t === "tup") {
    if (e.t !== "tup" || e.i.length !== d.i.length) return `${path || "value"}: tuple changed`;
    for (const [index, item] of d.i.entries()) {
      const reason = recurse(item, e.i[index]!, path + "[" + index + "]");
      if (reason) return reason;
    }
    return undefined;
  }
  if (d.t === "rec") {
    if (e.t === "rec") return recurse(d.v, e.v, path + "{}");
    if (e.t === "obj") {
      for (const [name, property] of Object.entries(e.p)) {
        const reason = recurse(d.v, property.s, path + "." + name);
        if (reason) return reason;
      }
      return undefined;
    }
    return `${path || "value"}: expects a record`;
  }
  if (d.t === "obj") {
    if (e.t === "rec")
      return Object.values(d.p).some((p) => p.r)
        ? `${path || "value"}: required properties may be absent`
        : undefined;
    if (e.t !== "obj") return `${path || "value"}: expects an object`;
    for (const [name, property] of Object.entries(d.p)) {
      const sent = e.p[name];
      if (!sent) {
        if (property.r) return `${path}.${name}: is required but not sent`;
        continue;
      }
      if (property.r && !sent.r) return `${path}.${name}: is required but optional for the sender`;
      const reason = recurse(property.s, sent.s, path + "." + name);
      if (reason) return reason;
    }
    return undefined;
  }
  return undefined;
}

export const SINGULAR = { requests: "request", pushes: "push", responses: "response" } as const;

/** The window cannot be checked without a snapshot at its floor. */
export function checkFloorSnapshot(
  versions: readonly number[],
  current: number,
  minClient: number,
  minServer: number,
): string[] {
  const floor = Math.min(minClient, minServer);
  return floor < current && !versions.includes(floor)
    ? [
        `The protocol ${floor} snapshot is missing, so the window from ${floor} cannot be checked. Restore packages/contracts/protocol-snapshots/${floor}.json or raise the floors.`,
      ]
    : [];
}

export interface CompatInput {
  readonly current: ProtocolSnapshot;
  readonly snapshots: readonly ProtocolSnapshot[];
  readonly minClient: number;
  readonly minServer: number;
  readonly sinceProtocol: Readonly<Record<string, number>>;
}

/** Lists every rule the current contracts break against the snapshots inside the window. */
export function checkProtocolCompat(input: CompatInput): string[] {
  const problems: string[] = [];
  const { current } = input;
  if (input.minClient > current.protocolVersion || input.minServer > current.protocolVersion)
    problems.push("The minimum client and server protocols cannot exceed F5_PROTOCOL_VERSION.");
  for (const old of input.snapshots) {
    const v = old.protocolVersion;
    if (v >= current.protocolVersion) continue;
    const oldDecodes: CompatContext = {
      decoderDefinitions: old.definitions,
      encoderDefinitions: current.definitions,
    };
    const currentDecodes: CompatContext = {
      decoderDefinitions: current.definitions,
      encoderDefinitions: old.definitions,
    };
    if (v >= input.minClient) {
      // A client at v talks to this server: the server must accept its requests and the
      // client must decode this server's pushes and responses.
      for (const [method, shape] of Object.entries(old.requests)) {
        const now = current.requests[method];
        if (!now) {
          problems.push(
            `Protocol ${v} clients call ${method}, which this server removed. Raise F5_PROTOCOL_MIN_CLIENT.`,
          );
          continue;
        }
        const reason = decodes(now, shape, currentDecodes);
        if (reason)
          problems.push(
            `Requests ${method} from protocol ${v} clients no longer decode (${reason}). Raise F5_PROTOCOL_MIN_CLIENT.`,
          );
      }
      for (const kind of ["pushes", "responses"] as const) {
        for (const [name, shape] of Object.entries(current[kind])) {
          const before = old[kind][name];
          if (!before) continue;
          const reason = decodes(before, shape, oldDecodes);
          if (reason)
            problems.push(
              `Protocol ${v} clients cannot decode ${SINGULAR[kind]} ${name} (${reason}). Raise F5_PROTOCOL_MIN_CLIENT.`,
            );
        }
      }
    }
    if (v >= input.minServer) {
      // This client talks to a server at v: new methods need a since entry, and this client
      // must decode that server's pushes and responses.
      for (const [method, shape] of Object.entries(current.requests)) {
        const before = old.requests[method];
        const since = input.sinceProtocol[method];
        if (!before) {
          if (since === undefined || since <= v)
            problems.push(
              `${method} is new since protocol ${v}. Add WS_METHOD_SINCE_PROTOCOL["${method}"] = ${current.protocolVersion}.`,
            );
          continue;
        }
        if (since !== undefined && since > v) continue;
        const reason = decodes(before, shape, oldDecodes);
        if (reason)
          problems.push(
            `Protocol ${v} servers reject ${method} from this client (${reason}). Gate it with WS_METHOD_SINCE_PROTOCOL or raise F5_PROTOCOL_MIN_SERVER.`,
          );
      }
      for (const kind of ["pushes", "responses"] as const) {
        for (const [name, shape] of Object.entries(old[kind])) {
          const now = current[kind][name];
          if (!now) continue;
          const reason = decodes(now, shape, currentDecodes);
          if (reason)
            problems.push(
              `This client cannot decode ${SINGULAR[kind]} ${name} from protocol ${v} servers (${reason}). Make it optional or raise F5_PROTOCOL_MIN_SERVER.`,
            );
        }
      }
    }
  }
  return problems;
}

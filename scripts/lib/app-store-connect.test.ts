// @effect-diagnostics nodeBuiltinImport:off
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ascToken,
  createAscClient,
  distributeBuild,
  findBuild,
  type AscClient,
  type AscCredentials,
  type DistributeInput,
} from "./app-store-connect.ts";

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const credentials: AscCredentials = {
  keyId: "KEY123",
  issuerId: "issuer-uuid",
  privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};

interface Call {
  method: string;
  path: string;
  body?: unknown;
}
type Reply = { status: number; json?: unknown; text?: string; headers?: Record<string, string> };

/** In-memory App Store Connect with a fake clock. */
class FakeAsc {
  clock = 1_800_000_000_000;
  slept: number[] = [];
  calls: Call[] = [];
  processing: string[] = ["VALID"];
  buildExists = true;
  usesNonExemptEncryption: boolean | null = false;
  group = { isInternalGroup: true, hasAccessToAllBuilds: false, appId: "app-1" };
  members = new Set<string>();
  assignStatus = 204;
  assignJoins = true;
  localizations: { id: string; locale: string; whatsNew: string }[] = [];
  /** Successive internal build states; the last one repeats. */
  internalStates: string[] = ["IN_BETA_TESTING"];
  /** Replies consumed before normal routing, e.g. rate limits. */
  queued: Reply[] = [];
  client: AscClient;

  constructor() {
    this.client = createAscClient(credentials, {
      now: () => this.clock,
      sleep: async (ms) => {
        this.slept.push(ms);
        this.clock += ms;
      },
      fetch: async (url, init) => {
        const path = url.replace("https://api.appstoreconnect.apple.com", "");
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        this.calls.push({ method: init.method ?? "GET", path, body });
        const reply = this.queued.shift() ?? this.route(init.method ?? "GET", path, body);
        const payload =
          reply.text ?? (reply.json === undefined ? null : JSON.stringify(reply.json));
        return new Response(payload, {
          status: reply.status,
          headers: reply.headers ?? {},
        });
      },
    });
  }

  route(method: string, path: string, body: unknown): Reply {
    const url = new URL("https://x" + path);
    if (method === "GET" && url.pathname === "/v1/apps")
      return {
        status: 200,
        json: { data: [{ id: "app-1", type: "apps", attributes: { bundleId: "b" } }] },
      };
    if (
      method === "GET" &&
      url.pathname === "/v1/builds" &&
      url.searchParams.has("filter[betaGroups]")
    )
      return {
        status: 200,
        json: {
          data: this.members.has(url.searchParams.get("filter[id]")!)
            ? [{ id: url.searchParams.get("filter[id]"), type: "builds" }]
            : [],
        },
      };
    if (method === "GET" && url.pathname === "/v1/builds") {
      if (!this.buildExists) return { status: 200, json: { data: [] } };
      const state = this.processing.length > 1 ? this.processing.shift()! : this.processing[0]!;
      return {
        status: 200,
        json: {
          data: [
            {
              id: "build-1",
              type: "builds",
              attributes: {
                version: url.searchParams.get("filter[version]"),
                processingState: state,
                usesNonExemptEncryption: state === "VALID" ? this.usesNonExemptEncryption : null,
              },
            },
          ],
        },
      };
    }
    if (method === "GET" && url.pathname === "/v1/betaGroups/group-1")
      return {
        status: 200,
        json: {
          data: {
            id: "group-1",
            type: "betaGroups",
            attributes: {
              name: "F5 M0",
              isInternalGroup: this.group.isInternalGroup,
              hasAccessToAllBuilds: this.group.hasAccessToAllBuilds,
            },
            relationships: { app: { data: { id: this.group.appId, type: "apps" } } },
          },
        },
      };
    if (method === "GET" && url.pathname.startsWith("/v1/betaGroups/"))
      return { status: 404, json: { errors: [{ code: "NOT_FOUND", detail: "no group" }] } };
    if (method === "POST" && url.pathname === "/v1/betaGroups/group-1/relationships/builds") {
      if (this.assignJoins)
        for (const item of (body as { data: { id: string }[] }).data) this.members.add(item.id);
      return {
        status: this.assignStatus,
        json: this.assignStatus === 204 ? undefined : { errors: [{ detail: "x" }] },
      };
    }
    if (method === "GET" && url.pathname === "/v1/builds/build-1/betaBuildLocalizations")
      return {
        status: 200,
        json: {
          data: this.localizations.map((l) => ({
            id: l.id,
            type: "betaBuildLocalizations",
            attributes: l,
          })),
        },
      };
    if (method === "PATCH" && url.pathname.startsWith("/v1/betaBuildLocalizations/")) {
      const id = url.pathname.split("/").at(-1);
      const target = this.localizations.find((l) => l.id === id)!;
      target.whatsNew = (
        body as { data: { attributes: { whatsNew: string } } }
      ).data.attributes.whatsNew;
      return { status: 200, json: { data: { id, type: "betaBuildLocalizations" } } };
    }
    if (method === "POST" && url.pathname === "/v1/betaBuildLocalizations") {
      const attributes = (body as { data: { attributes: { locale: string; whatsNew: string } } })
        .data.attributes;
      this.localizations.push({ id: "loc-new", ...attributes });
      return { status: 201, json: { data: { id: "loc-new", type: "betaBuildLocalizations" } } };
    }
    if (method === "GET" && url.pathname === "/v1/builds/build-1/buildBetaDetail")
      return {
        status: 200,
        json: {
          data: {
            id: "d",
            type: "buildBetaDetails",
            attributes: {
              internalBuildState:
                this.internalStates.length > 1
                  ? this.internalStates.shift()
                  : this.internalStates[0],
            },
          },
        },
      };
    return { status: 500, json: { errors: [{ detail: `unrouted ${method} ${path}` }] } };
  }

  posts(pathPart: string) {
    return this.calls.filter((c) => c.method === "POST" && c.path.includes(pathPart));
  }
}

const input: DistributeInput = {
  appId: "app-1",
  version: "0.1.0",
  buildNumber: 12,
  groupId: "group-1",
  whatsNew: "Host v0.1.2-beta.3 (abc1234)",
};
let asc: FakeAsc;
beforeEach(() => {
  asc = new FakeAsc();
});

describe("ascToken", () => {
  it("signs an ES256 JWT with the expected header and claims", () => {
    const token = ascToken(credentials, 1000);
    const [header, payload, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({
      alg: "ES256",
      kid: "KEY123",
      typ: "JWT",
    });
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toEqual({
      iss: "issuer-uuid",
      iat: 1000,
      exp: 1900,
      aud: "appstoreconnect-v1",
    });
    expect(
      verify(
        "sha256",
        Buffer.from(`${header}.${payload}`),
        { key: createPublicKey(credentials.privateKey), dsaEncoding: "ieee-p1363" },
        Buffer.from(signature!, "base64url"),
      ),
    ).toBe(true);
  });
});

describe("distributeBuild", () => {
  it("waits through processing, assigns the build and verifies membership", async () => {
    asc.processing = ["PROCESSING", "PROCESSING", "VALID"];
    const result = await distributeBuild(asc.client, input);
    expect(result).toMatchObject({
      build: { id: "build-1", processingState: "VALID" },
      group: { id: "group-1", name: "F5 M0" },
      assignment: "assigned",
      whatToTest: "set",
      internalBuildState: "IN_BETA_TESTING",
    });
    expect(asc.slept).toEqual([30_000, 30_000]);
    expect(asc.posts("/relationships/builds")).toEqual([
      expect.objectContaining({ body: { data: [{ type: "builds", id: "build-1" }] } }),
    ]);
    expect(asc.localizations).toEqual([
      { id: "loc-new", locale: "en-US", whatsNew: input.whatsNew },
    ]);
  });

  it("updates an existing What to Test note in place", async () => {
    asc.localizations = [{ id: "loc-1", locale: "en-US", whatsNew: "old" }];
    await distributeBuild(asc.client, input);
    expect(asc.localizations).toEqual([{ id: "loc-1", locale: "en-US", whatsNew: input.whatsNew }]);
  });

  it("fails with the processing state when Apple rejects the build", async () => {
    asc.processing = ["PROCESSING", "FAILED"];
    await expect(distributeBuild(asc.client, input)).rejects.toThrow(
      "Apple processing of build 0.1.0 (12) ended in FAILED; dispatch the workflow with this tag and force_build",
    );
  });

  it("never sleeps past the processing deadline", async () => {
    asc.processing = ["PROCESSING"];
    await expect(
      distributeBuild(asc.client, input, { timeoutMs: 45_000, intervalMs: 30_000 }),
    ).rejects.toThrow("is still PROCESSING");
    expect(asc.slept).toEqual([30_000, 15_000]);
  });

  it("waits until the build is available to internal testers", async () => {
    asc.internalStates = ["READY_FOR_BETA_TESTING", "READY_FOR_BETA_TESTING", "IN_BETA_TESTING"];
    const result = await distributeBuild(asc.client, input);
    expect(result.internalBuildState).toBe("IN_BETA_TESTING");
    expect(asc.slept).toEqual([20_000, 20_000]);
  });

  it("fails when the build is in the group but not available to testers", async () => {
    asc.internalStates = ["MISSING_EXPORT_COMPLIANCE"];
    await expect(distributeBuild(asc.client, input)).rejects.toThrow(
      "Build build-1 is in the group but not available to testers (MISSING_EXPORT_COMPLIANCE)",
    );
    asc.internalStates = ["READY_FOR_BETA_TESTING"];
    await expect(
      distributeBuild(asc.client, input, undefined, { timeoutMs: 40_000, intervalMs: 20_000 }),
    ).rejects.toThrow("Build build-1 is in the group but still READY_FOR_BETA_TESTING");
  });

  it("keeps the HTTP status of non-JSON error pages", async () => {
    asc.queued = [{ status: 404, text: "<html>Not Found</html>" }];
    await expect(distributeBuild(asc.client, input)).rejects.toThrow(
      "Beta group group-1 is not an internal F5 group (not found)",
    );
  });

  it("times out when the build never appears", async () => {
    asc.buildExists = false;
    await expect(distributeBuild(asc.client, input)).rejects.toThrow(
      "build 0.1.0 (12) did not appear in App Store Connect within 30 minutes",
    );
    expect(asc.slept.length).toBe(60);
  });

  it("times out when processing never finishes", async () => {
    asc.processing = ["PROCESSING"];
    await expect(distributeBuild(asc.client, input, { timeoutMs: 60_000 })).rejects.toThrow(
      "build 0.1.0 (12) is still PROCESSING after 1 minutes; rerun the distribute job",
    );
  });

  it("refuses builds that report non-exempt encryption", async () => {
    asc.usesNonExemptEncryption = null;
    await expect(distributeBuild(asc.client, input)).rejects.toThrow(
      "usesNonExemptEncryption=null",
    );
    asc.usesNonExemptEncryption = true;
    await expect(distributeBuild(asc.client, input)).rejects.toThrow(
      "usesNonExemptEncryption=true",
    );
  });

  it("honors Retry-After on rate limits", async () => {
    asc.queued = [{ status: 429, headers: { "retry-after": "7" } }, { status: 503 }];
    await distributeBuild(asc.client, input);
    expect(asc.slept.slice(0, 2)).toEqual([7_000, 4_000]);
  });

  it("treats existing membership as success without posting", async () => {
    asc.members.add("build-1");
    const result = await distributeBuild(asc.client, input);
    expect(result.assignment).toBe("already-member");
    expect(asc.posts("/relationships/builds")).toEqual([]);
  });

  it("treats a 409 as success once membership reads back", async () => {
    asc.assignStatus = 409;
    const result = await distributeBuild(asc.client, input);
    expect(result.assignment).toBe("already-member");
  });

  it("skips the POST for a group that distributes every build automatically", async () => {
    asc.group.hasAccessToAllBuilds = true;
    asc.members.add("build-1");
    const result = await distributeBuild(asc.client, input);
    expect(result.assignment).toBe("automatic");
    expect(asc.posts("/relationships/builds")).toEqual([]);
  });

  it("rejects external groups and groups of another app", async () => {
    asc.group.isInternalGroup = false;
    await expect(distributeBuild(asc.client, input)).rejects.toThrow(
      "Beta group group-1 is not an internal F5 group (external group)",
    );
    asc.group = { isInternalGroup: true, hasAccessToAllBuilds: false, appId: "app-2" };
    await expect(distributeBuild(asc.client, input)).rejects.toThrow(
      "Beta group group-1 is not an internal F5 group (belongs to app app-2)",
    );
    await expect(distributeBuild(asc.client, { ...input, groupId: "nope" })).rejects.toThrow(
      "Beta group nope is not an internal F5 group (not found)",
    );
  });

  it("fails when membership does not read back after assignment", async () => {
    asc.assignJoins = false;
    await expect(distributeBuild(asc.client, input)).rejects.toThrow(
      "Build build-1 is not in beta group F5 M0 (group-1) after assignment",
    );
  });

  it("maps permission errors to the API key role", async () => {
    asc.queued = [{ status: 403, json: { errors: [{ code: "FORBIDDEN_ERROR", detail: "nope" }] } }];
    await expect(distributeBuild(asc.client, input)).rejects.toThrow(
      /^App Store Connect API key lacks App Manager\/Admin access \(HTTP 403 on GET \/v1\/betaGroups\/group-1.*FORBIDDEN_ERROR: nope$/,
    );
  });

  it("keeps distributing when the What to Test note cannot be written", async () => {
    const route = asc.route.bind(asc);
    asc.route = (method, path, body) =>
      path.includes("betaBuildLocalizations")
        ? { status: 422, json: { errors: [{ detail: "bad" }] } }
        : route(method, path, body);
    const result = await distributeBuild(asc.client, input);
    expect(result.assignment).toBe("assigned");
    expect(result.whatToTest).toMatch(/^not set/);
  });
});

describe("rerun idempotency", () => {
  it("finds the uploaded build and distributes it on a rerun after a failure", async () => {
    // The upload job's pre-check sees the build from the first attempt and skips the archive.
    expect(await findBuild(asc.client, input)).toMatchObject({ id: "build-1" });
    asc.assignStatus = 500;
    asc.assignJoins = false;
    await expect(distributeBuild(asc.client, input)).rejects.toThrow("HTTP 500");
    asc.assignStatus = 204;
    asc.assignJoins = true;
    const rerun = await distributeBuild(asc.client, input);
    expect(rerun).toMatchObject({ build: { id: "build-1" }, assignment: "assigned" });
    expect(asc.members).toEqual(new Set(["build-1"]));
  });

  it("reports a missing upload so the upload job archives", async () => {
    asc.buildExists = false;
    expect(await findBuild(asc.client, input)).toBeNull();
  });
});

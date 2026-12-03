import { createServer } from "node:http";
import { ConfigProvider, Effect, Layer, Metric } from "effect";
import { describe, expect, it, vi } from "vitest";
import { resolveOtlpConfiguration } from "@t3tools/shared/observability";
import { makeOtlpTraceSink, otlpMetricsLayer, otlpResource } from "./OtlpExport.ts";
import type { TraceRecord } from "./TraceRecord.ts";

const record: TraceRecord = {
  type: "effect-span",
  name: "bounded-trace",
  traceId: "a".repeat(32),
  spanId: "b".repeat(16),
  sampled: true,
  kind: "server",
  startTimeUnixNano: "1",
  endTimeUnixNano: "2",
  durationMs: 1,
  attributes: { fixture: true },
  events: [],
  links: [],
  exit: { _tag: "Success" },
};

// The OTLP resource envelopes and string attributes use length-delimited fields.
// Varints can also appear in Resource as the dropped attribute count.
function protobufFields(message: Buffer, fieldNumber: number): Buffer[] {
  let offset = 0;
  const readVarint = () => {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = message.readUInt8(offset++);
      value += (byte & 0x7f) * 2 ** shift;
      if (byte < 0x80) return value;
    }
    throw new Error("Unexpected OTLP varint");
  };
  const fields: Buffer[] = [];
  while (offset < message.length) {
    const tag = readVarint();
    const wireType = tag & 7;
    if (wireType === 0) {
      readVarint();
      continue;
    }
    if (wireType !== 2) throw new Error("Unexpected OTLP wire type");
    const size = readVarint();
    const end = offset + size;
    if (end > message.length) throw new Error("Truncated OTLP message");
    if (tag >>> 3 === fieldNumber) fields.push(message.subarray(offset, end));
    offset = end;
  }
  return fields;
}

function resourceAttributes(body: Buffer, format: string, signal: "traces" | "metrics") {
  if (format === "http/json") {
    const payload = JSON.parse(body.toString()) as Record<
      "resourceSpans" | "resourceMetrics",
      Array<{ resource: { attributes: Array<{ key: string; value: { stringValue: string } }> } }>
    >;
    return payload[signal === "traces" ? "resourceSpans" : "resourceMetrics"].flatMap((envelope) =>
      envelope.resource.attributes.map(({ key, value }) => [key, value.stringValue] as const),
    );
  }
  // Field 1 at each level is resourceSpans/resourceMetrics, then resource, then attributes.
  return protobufFields(body, 1)
    .flatMap((envelope) => protobufFields(envelope, 1))
    .flatMap((resource) => protobufFields(resource, 1))
    .map((attribute) => {
      const [key] = protobufFields(attribute, 1);
      const [anyValue] = protobufFields(attribute, 2);
      const [value] = anyValue ? protobufFields(anyValue, 1) : [];
      return [key?.toString(), value?.toString()] as const;
    });
}

describe("otlpResource", () => {
  it("names the host and build, unless the given attributes already name the host", () => {
    const resource = (attributes: Record<string, string>) =>
      otlpResource("1.2.3", "profile", attributes, "box-1");
    expect(resource({})).toMatchObject({
      serviceName: "f5-server",
      serviceVersion: "1.2.3",
      attributes: { "service.namespace": "f5", "host.name": "box-1", "f5.profile.id": "profile" },
    });
    expect(resource({ "host.name": "from-env" }).attributes["host.name"]).toBe("from-env");
    expect(resource({ "host.name": "" }).attributes["host.name"]).toBe("box-1");
  });

  it("uses the application identity when resource attributes specify another service", () => {
    const resource = otlpResource("1.2.3", undefined, {
      "service.name": "renamed-service",
      "service.namespace": "renamed-namespace",
    });
    expect(resource.serviceName).toBe("f5-server");
    expect(resource.attributes["service.namespace"]).toBe("f5");
    expect(resource.attributes).not.toHaveProperty(["service.name"]);
  });
});
describe("OTLP export", () => {
  it.each(["http/json", "http/protobuf"])(
    "sends %s traces and metrics with a fixed service identity and custom resource labels",
    async (protocol) => {
      const received: {
        body: Buffer;
        type?: string | undefined;
        authorization?: string | undefined;
        path?: string | undefined;
      }[] = [];
      const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          received.push({
            body: Buffer.concat(chunks),
            path: request.url,
            type: request.headers["content-type"],
            authorization: request.headers.authorization,
          });
          response.writeHead(200).end();
        });
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("No collector address");
        const env = {
          OTEL_EXPORTER_OTLP_PROTOCOL: protocol,
          OTEL_SERVICE_NAME: "renamed-service",
          OTEL_RESOURCE_ATTRIBUTES:
            "service.name=renamed-service,service.namespace=renamed-namespace,deployment.environment.name=development",
        };
        const configuration = resolveOtlpConfiguration(
          {
            otlpTracesUrl: `http://127.0.0.1:${address.port}/v1/traces`,
            otlpMetricsUrl: `http://127.0.0.1:${address.port}/v1/metrics`,
            otlpHeaders: [{ name: "Authorization", value: "Bearer private" }],
          },
          env,
        );
        const resource = otlpResource("test", "profile", configuration.attributes);
        await Effect.runPromise(
          Effect.gen(function* () {
            const sink = yield* makeOtlpTraceSink(configuration.traces, resource);
            sink.push(record);
            yield* sink.flush;
            expect(sink.statistics().writeFailures).toBe(0);
            yield* Metric.update(Metric.counter("f5_collector_fixture"), 1);
            yield* Effect.promise(() =>
              vi.waitFor(() =>
                expect(
                  received.some(
                    (entry) =>
                      entry.path === "/v1/metrics" && entry.body.includes("f5_collector_fixture"),
                  ),
                ).toBe(true),
              ),
            );
          }).pipe(
            Effect.provide(
              otlpMetricsLayer(configuration.metrics, resource, {
                exportInterval: "10 millis",
              }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))),
            ),
            Effect.scoped,
          ),
        );
        const traces = received.filter((entry) => entry.path === "/v1/traces");
        const metrics = received.filter((entry) => entry.path === "/v1/metrics");
        expect(traces).toHaveLength(1);
        expect(metrics.length).toBeGreaterThan(0);
        expect(traces[0]?.body.includes("bounded-trace")).toBe(true);
        for (const [signal, requests] of [
          ["traces", traces],
          ["metrics", metrics],
        ] as const) {
          for (const { body, type, authorization } of requests) {
            expect(type).toContain(
              protocol === "http/json" ? "application/json" : "application/x-protobuf",
            );
            expect(authorization).toBe("Bearer private");
            const attributes = resourceAttributes(body, protocol, signal);
            for (const [key, value] of [
              ["service.name", "f5-server"],
              ["service.namespace", "f5"],
              ["f5.profile.id", "profile"],
              ["deployment.environment.name", "development"],
            ] as const) {
              expect(attributes.filter(([attribute]) => attribute === key)).toEqual([[key, value]]);
            }
          }
        }
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
  it("bounds the queue during a blocked request and aborts that request on close", async () => {
    let active = 0;
    let maximum = 0;
    const fetcher = vi.fn<typeof fetch>().mockImplementation(
      (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          maximum = Math.max(maximum, ++active);
          options?.signal?.addEventListener(
            "abort",
            () => {
              active--;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
    );
    await Effect.runPromise(
      Effect.gen(function* () {
        const sink = yield* makeOtlpTraceSink(
          resolveOtlpConfiguration({ otlpTracesUrl: "https://collector.test" }).traces,
          otlpResource("test", undefined, {}),
          fetcher,
        );
        sink.push(record);
        const flushing = Effect.runPromise(sink.flush);
        yield* Effect.promise(() => vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce()));
        for (let i = 0; i < 5000; i++) sink.push(record);
        expect(sink.statistics().bufferedRecords).toBeLessThanOrEqual(4096);
        expect(sink.statistics().droppedRecords).toBeGreaterThan(0);
        yield* sink.close();
        yield* Effect.promise(() => flushing);
      }).pipe(Effect.scoped),
    );
    expect(maximum).toBe(1);
    expect(active).toBe(0);
  });
});

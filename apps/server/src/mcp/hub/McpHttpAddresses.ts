import { lookup } from "node:dns";
import { lookup as lookupAddresses } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";
import type { Dispatcher } from "undici";
import { requireUndici } from "../../outboundHttp.ts";

const forbidden = new BlockList();
forbidden.addSubnet("169.254.0.0", 16, "ipv4");
forbidden.addSubnet("fe80::", 10, "ipv6");
forbidden.addAddress("100.100.100.200", "ipv4");
forbidden.addAddress("168.63.129.16", "ipv4");
forbidden.addAddress("fd00:ec2::254", "ipv6");
forbidden.addSubnet("::", 96, "ipv6");
forbidden.addSubnet("64:ff9b::", 96, "ipv6");
forbidden.addSubnet("64:ff9b:1::", 48, "ipv6");
forbidden.addSubnet("2002::", 16, "ipv6");
forbidden.addSubnet("2001::", 32, "ipv6");
forbidden.addSubnet("fec0::", 10, "ipv6");
forbidden.addSubnet("198.18.0.0", 15, "ipv4");
forbidden.addSubnet("192.0.0.0", 24, "ipv4");
forbidden.addSubnet("240.0.0.0", 4, "ipv4");
const mappedAddresses = new BlockList();
mappedAddresses.addSubnet("::ffff:0:0", 96, "ipv6");

const privateAddresses = new BlockList();
privateAddresses.addSubnet("0.0.0.0", 8, "ipv4");
privateAddresses.addSubnet("10.0.0.0", 8, "ipv4");
privateAddresses.addSubnet("100.64.0.0", 10, "ipv4");
privateAddresses.addSubnet("127.0.0.0", 8, "ipv4");
privateAddresses.addSubnet("172.16.0.0", 12, "ipv4");
privateAddresses.addSubnet("192.168.0.0", 16, "ipv4");
privateAddresses.addSubnet("224.0.0.0", 4, "ipv4");
privateAddresses.addAddress("255.255.255.255", "ipv4");
privateAddresses.addAddress("::", "ipv6");
privateAddresses.addAddress("::1", "ipv6");
privateAddresses.addSubnet("fc00::", 7, "ipv6");
privateAddresses.addSubnet("ff00::", 8, "ipv6");

function addressIn(list: BlockList, address: string): boolean {
  const family = isIP(address);
  return family !== 0 && list.check(address, family === 4 ? "ipv4" : "ipv6");
}

function hostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
}

export function isMcpLocalAddress(url: URL): boolean {
  const name = hostname(url);
  return name === "localhost" || name.endsWith(".localhost") || addressIn(privateAddresses, name);
}

function allowsAddress(address: string, allowPrivate: boolean): boolean {
  return (
    !(isIP(address) === 6 && addressIn(mappedAddresses, address)) &&
    (address === "::1" || !addressIn(forbidden, address)) &&
    (allowPrivate || !addressIn(privateAddresses, address))
  );
}

function vettedLookup(allowPrivate: boolean): LookupFunction {
  return (name, options, callback) => {
    lookup(name, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, []);
      const allowed = addresses.filter(({ address }) => allowsAddress(address, allowPrivate));
      const first = allowed[0];
      if (!first) return callback(new Error("MCP connection blocked by address policy."), []);
      if (options.all) return callback(null, allowed);
      return callback(null, first.address, first.family);
    });
  };
}

let publicAgent: Dispatcher | undefined;
let privateAgent: Dispatcher | undefined;
let localAgent: Dispatcher | undefined;

function makeMcpDispatcher(allowPrivate: boolean): Dispatcher {
  const undici = requireUndici();
  const httpProxy = process.env.http_proxy ?? process.env.HTTP_PROXY ?? "";
  const httpsProxy = process.env.https_proxy ?? process.env.HTTPS_PROXY ?? "";
  if ([httpProxy, httpsProxy].some((value) => value && !/^https?:\/\//iu.test(value)))
    throw new Error("MCP address policy requires an HTTP(S) CONNECT proxy.");
  return new undici.EnvHttpProxyAgent({
    httpProxy,
    httpsProxy,
    allowH2: false,
    connect: { lookup: vettedLookup(allowPrivate) },
    proxyTunnel: true,
    clientFactory: (proxy, options) => {
      const client = new undici.Pool(proxy, { ...options, allowH2: false });
      const connect = client.connect.bind(client);
      return Object.assign(client, {
        async connect(request: Dispatcher.ConnectOptions) {
          // Give the proxy a vetted IP to prevent a second, unchecked DNS lookup.
          // The outer ProxyAgent still uses the original hostname for TLS and HTTP.
          const target = new URL("http://" + request.path);
          const port = /:(\d+)$/u.exec(request.path)?.[1];
          const name = hostname(target);
          const addresses = isIP(name)
            ? [{ address: name }]
            : await lookupAddresses(name, { all: true });
          const address = addresses.find((candidate) =>
            allowsAddress(candidate.address, allowPrivate),
          )?.address;
          if (!address || !port) throw new Error("MCP connection blocked by address policy.");
          const authority = (isIP(address) === 6 ? "[" + address + "]" : address) + ":" + port;
          return connect({
            ...request,
            path: authority,
            headers: { ...request.headers, host: authority },
          });
        },
      });
    },
  });
}

export async function fetchMcpAddress(
  url: URL,
  init: RequestInit,
  allowPrivate: boolean,
): Promise<Response> {
  // Node skips DNS lookup for IP literals.
  if (!allowsAddress(hostname(url), allowPrivate))
    throw new Error("MCP connection blocked by address policy.");
  const undici = requireUndici();
  const name = hostname(url);
  const local =
    name === "localhost" ||
    name.endsWith(".localhost") ||
    name === "::1" ||
    (/^127\./u.test(name) && isIP(name) === 4);
  const dispatcher =
    allowPrivate && local
      ? (localAgent ??= new undici.Agent({
          allowH2: false,
          connect: { lookup: vettedLookup(true) },
        }))
      : allowPrivate
        ? (privateAgent ??= makeMcpDispatcher(true))
        : (publicAgent ??= makeMcpDispatcher(false));
  const response = await undici.fetch(url, { ...init, dispatcher } as Parameters<
    typeof undici.fetch
  >[1]);
  const result = new Response(response.body as ReadableStream | null, {
    status: response.status,
    statusText: response.statusText,
    headers: [...response.headers],
  });
  Object.defineProperty(result, "url", { value: response.url });
  return result;
}

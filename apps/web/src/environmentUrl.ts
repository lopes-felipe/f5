import { getServerHttpOrigin } from "./lib/serverHttpOrigin";

export function environmentUrl(
  environmentId: string | undefined,
  path: string,
  origin = getServerHttpOrigin(),
) {
  if (!path.startsWith("/") || path.startsWith("//"))
    throw new Error("Expected a server-relative URL.");
  if (environmentId === undefined || environmentId === "local") return origin + path;
  if (!/^[a-f0-9]{32}$/u.test(environmentId)) throw new Error("Invalid environment id.");
  const prefix = "/env/" + environmentId + "/";
  const url = new URL(prefix + path.slice(1), "http://localhost");
  if (!url.pathname.startsWith(prefix)) throw new Error("URL leaves its environment.");
  return origin + url.pathname + url.search + url.hash;
}

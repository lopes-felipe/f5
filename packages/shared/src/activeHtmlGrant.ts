import { createHmac, timingSafeEqual } from "node:crypto";

export function activeHtmlGrantProof(
  key: string,
  operation: "open" | "revoke",
  url: string,
  projectId?: string,
): string {
  return createHmac("sha256", key)
    .update(JSON.stringify(["f5-active-html-v1", operation, url, projectId]))
    .digest("base64url");
}

export function validActiveHtmlGrantProof(
  key: string,
  operation: "open" | "revoke",
  url: string,
  provided: unknown,
  projectId?: string,
): boolean {
  return (
    typeof provided === "string" &&
    /^[A-Za-z0-9_-]{43}$/u.test(provided) &&
    timingSafeEqual(
      Buffer.from(activeHtmlGrantProof(key, operation, url, projectId)),
      Buffer.from(provided),
    )
  );
}

import * as OS from "node:os";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function replaceHomePrefix(text: string, homeVariant: string, caseInsensitive: boolean): string {
  if (homeVariant.length <= 1) return text;
  // Require a path/token boundary before and after the home prefix so `/Users/al`
  // never rewrites `/Users/alice` into `~ice`.
  const pattern = new RegExp(
    `(^|[\\s"'(\`=,;:])${escapeRegExp(homeVariant)}(?=$|[\\\\/\\s"')\\]\`,;:])`,
    caseInsensitive ? "giu" : "gu",
  );
  return text.replace(pattern, "$1~");
}

/**
 * Scrubs inline URL credentials, credential query parameters, common bearer/API
 * tokens, email addresses, and user home-directory prefixes from diagnostic text.
 */
export function redactDiagnosticText(
  value: string,
  homeDir = OS.homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  // 1. Inline URL credentials (`scheme://user:pass@host`)
  let result = value.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/giu, "$1***@");

  // 2. Credential query parameters (`?token=...`, `&api_key=...`, etc.)
  result = result.replace(
    /([?&](?:access_token|api_key|apikey|auth|bearer|key|passwd|password|secret|sig|signature|token)=)[^&\s"'<>#]+/giu,
    "$1***",
  );

  // 3. Bearer / Authorization tokens
  result = result.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/giu, "$1***");

  // 4. Common provider / forge API token prefixes
  result = result.replace(
    /\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza)[A-Za-z0-9_-]{8,}\b/gu,
    "[REDACTED_TOKEN]",
  );

  // 5. Email addresses
  result = result.replace(
    /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b(?!:)/gu,
    "[REDACTED_EMAIL]",
  );

  // 6. User home directory prefixes (case-insensitive on macOS and Windows)
  const trimmedHome = homeDir.replace(/[\\/]+$/u, "");
  const caseInsensitive = platform === "darwin" || platform === "win32";
  if (trimmedHome.length > 1 && /[/\\]/u.test(result)) {
    result = replaceHomePrefix(result, trimmedHome, caseInsensitive);
    const posixHome = trimmedHome.replace(/\\/gu, "/");
    if (posixHome !== trimmedHome) {
      result = replaceHomePrefix(result, posixHome, caseInsensitive);
    }
  }

  return result;
}

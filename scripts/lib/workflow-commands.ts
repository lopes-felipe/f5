// GitHub Actions workflow commands (`::error ...::message`). Test names, paths and error
// text are untrusted for this format: a newline would end the annotation early.

export const escapeData = (text: string) =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

export const escapeProperty = (text: string) =>
  escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

/** `::level key=value,...::message`, with every part escaped. */
export function annotation(
  level: "error" | "warning" | "notice",
  message: string,
  properties: Record<string, string> = {},
): string {
  const props = Object.entries(properties)
    .map(([key, value]) => `${key}=${escapeProperty(value)}`)
    .join(",");
  return `::${level}${props ? ` ${props}` : ""}::${escapeData(message)}`;
}

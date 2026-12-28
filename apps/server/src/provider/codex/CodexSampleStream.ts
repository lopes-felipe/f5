/** Provisional output is connection-local. Never emit it as a provider event. */
export function codexSampleStream(publish: (text: string) => void) {
  let text = "",
    bytes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const encoder = new TextEncoder();
  let closed = false;
  return {
    append(delta: string) {
      if (closed || bytes >= 32_000 || !delta) return;
      const remaining = 32_000 - bytes;
      const fragment = new Uint8Array(Math.min(delta.length * 3, remaining));
      const { read, written } = encoder.encodeInto(delta, fragment);
      bytes = read < delta.length ? 32_000 : bytes + written;
      if (!written) return;
      text += Buffer.from(fragment.buffer, 0, written).toString();
      timer ??= setTimeout(() => {
        timer = undefined;
        publish(text);
      }, 100);
    },
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}

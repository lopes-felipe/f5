import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { ProcessProbeRunner } from "./processResources";

/** One CIM helper serves successive requests. A broken frame invalidates the helper. */
export function createWindowsProcessProbe(query: string): {
  run: ProcessProbeRunner;
  close: () => void;
} {
  let helper: ChildProcessWithoutNullStreams | undefined;
  let nextStartAt = 0;
  let cancel: (() => void) | undefined;
  let closed = false;
  const close = () => {
    closed = true;
    cancel?.();
    helper?.kill();
    helper = undefined;
  };
  const run: ProcessProbeRunner = (_command, _args, options) =>
    new Promise((resolve, reject) => {
      if (closed || options.signal?.aborted || cancel || Date.now() < nextStartAt) {
        reject(new Error("Process helper unavailable"));
        return;
      }
      const child =
        helper ??
        spawn(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            '$ErrorActionPreference="Stop"; [Console]::OutputEncoding = [Text.Encoding]::UTF8; ' +
              "while ($null -ne [Console]::ReadLine()) { " +
              query +
              " }",
          ],
          { windowsHide: true, env: options.env, stdio: "pipe" },
        );
      if (!helper) {
        helper = child;
        child.stderr.resume();
        child.stdin.on("error", () => {
          if (helper === child) cancel?.();
        });
        child.on("error", () => {
          if (helper === child) cancel?.();
        });
        child.once("exit", () => {
          if (helper !== child) return;
          cancel?.();
          helper = undefined;
          nextStartAt = Date.now() + 30_000;
        });
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      let tail = "";
      const finish = (error?: Error) => {
        clearTimeout(timer);
        cancel = undefined;
        options.signal?.removeEventListener("abort", abort);
        child.stdout.off("data", onData);
        if (error) {
          helper = undefined;
          child.kill();
          nextStartAt = Date.now() + 30_000;
          reject(error);
        } else {
          resolve({
            stdout: Buffer.concat(chunks).toString("utf8"),
            code: 0,
            ...(child.pid === undefined ? {} : { pid: child.pid }),
          });
        }
      };
      const abort = () => finish(new Error("Process helper interrupted"));
      const onData = (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > options.maxBufferBytes) {
          finish(new Error("Process helper exceeded its output limit"));
          return;
        }
        chunks.push(chunk);
        const frameEnd = tail + chunk.toString("ascii");
        if (/(?:^|\n)END\r?\n$/.test(frameEnd)) finish();
        else tail = frameEnd.slice(-6);
      };
      const timer = setTimeout(
        () => finish(new Error("Process helper expired")),
        options.timeoutMs,
      );
      cancel = abort;
      options.signal?.addEventListener("abort", abort, { once: true });
      child.stdout.on("data", onData);
      child.stdin.write("sample\n");
    });
  return { run, close };
}

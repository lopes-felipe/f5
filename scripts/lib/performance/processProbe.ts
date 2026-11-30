import { spawn } from "node:child_process";
import type { ProcessProbeRunner } from "@t3tools/shared/processResources";

export const runProcessProbe: ProcessProbeRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: options.env,
      signal: options.signal,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const chunks: Buffer[] = [];
    let bytes = 0;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Process probe expired"));
    }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= options.maxBufferBytes) chunks.push(chunk);
      else {
        child.kill("SIGKILL");
        reject(new Error("Process probe exceeded its output limit"));
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(chunks).toString("utf8"),
        code,
        ...(child.pid === undefined ? {} : { pid: child.pid }),
      });
    });
  });

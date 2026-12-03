import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";

/** Run internal .NET operations without inheriting PowerShell 7's module search path. */
export async function runWindowsPowerShell(
  script: string,
  options: { timeoutMs: number; maxBuffer?: number },
) {
  const environment = { ...process.env };
  for (const key of Object.keys(environment))
    if (key.toLowerCase() === "psmodulepath") delete environment[key];
  const program = path.win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const source =
    "$PSModuleAutoLoadingPreference = 'None'; $ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; " +
    script;
  const pending = promisify(execFile)(
    program,
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(source, "utf16le").toString("base64"),
    ],
    {
      env: environment,
      windowsHide: true,
      timeout: options.timeoutMs,
      ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
    },
  );
  pending.child.stdin?.end();
  return await pending;
}

/** JavaScriptSerializer is available in Windows PowerShell's .NET Framework. */
export const WINDOWS_JSON_SERIALIZER =
  "$null = [System.Reflection.Assembly]::LoadWithPartialName('System.Web.Extensions'); $json = [System.Web.Script.Serialization.JavaScriptSerializer]::new(); ";

/** Audit a sensitive path without changing its ownership or inherited permissions. */
export async function assertPrivateWindowsAcl(file: string, directory: boolean): Promise<void> {
  const encodedPath = Buffer.from(file, "utf8").toString("base64");
  const type = directory ? "DirectoryInfo" : "FileInfo";
  try {
    await runWindowsPowerShell(
      `$path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}')); ` +
        `$item = [System.IO.${type}]::new($path); ` +
        "if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw 'Required a real path' }; " +
        "$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; " +
        "$acl = $item.GetAccessControl(); " +
        "$raw = [System.Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0); " +
        "if ($null -eq $raw.DiscretionaryAcl) { throw 'Unrestricted discretionary ACL' }; " +
        "if (!($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Equals($sid))) { throw 'Unexpected owner' }; " +
        "$trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-3-0'); " +
        "foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) { " +
        "if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference.Value) { throw 'Unexpected allow rule' }; " +
        "if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -eq 'S-1-3-0' -and !($rule.PropagationFlags -band [System.Security.AccessControl.PropagationFlags]::InheritOnly)) { throw 'Unexpected owner rule' } }",
      { timeoutMs: 30_000 },
    );
  } catch {
    throw new Error(
      `F5 cannot verify a private Windows ACL for ${file}. Use a path owned by your account and accessible only to your account, SYSTEM, and local administrators.`,
    );
  }
}

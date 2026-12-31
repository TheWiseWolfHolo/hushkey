import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { findNativeWindow } from "./native.js";

let currentClearTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * Windows PowerShell script that writes UTF-8 text from stdin to the clipboard while marking it
 * excluded from Windows Clipboard Monitor, Clipboard History (Win+V), and Cloud Clipboard Sync.
 * Exits non-zero on any failure (never silently falls back to unprotected clipboard APIs).
 */
const WIN_SECURE_CLIPBOARD_PS = `
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
try {
  $text = [Console]::In.ReadToEnd()
  Add-Type -AssemblyName System.Windows.Forms
  $data = New-Object System.Windows.Forms.DataObject
  $data.SetData([System.Windows.Forms.DataFormats]::UnicodeText, $true, $text)
  $z1 = New-Object System.IO.MemoryStream (,[byte[]]@(0,0,0,0))
  $z2 = New-Object System.IO.MemoryStream (,[byte[]]@(0,0,0,0))
  $z3 = New-Object System.IO.MemoryStream (,[byte[]]@(0,0,0,0))
  $data.SetData('ExcludeClipboardContentFromMonitorProcessing', $false, $z1)
  $data.SetData('CanIncludeInClipboardHistory', $false, $z2)
  $data.SetData('CanUploadToCloudClipboard', $false, $z3)
  [System.Windows.Forms.Clipboard]::SetDataObject($data, $true, 10, 50)
} catch {
  exit 1
}
`.trim();

/** Windows PowerShell script for non-sensitive UTF-8 clipboard writes via Set-Clipboard. */
const WIN_PLAIN_CLIPBOARD_PS = `
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$text = [Console]::In.ReadToEnd()
if ($text.Length -eq 0) {
  Set-Clipboard -Value $null
} else {
  Set-Clipboard -Value $text
}
`.trim();

/** Clears the Windows clipboard only if the SHA-256 (UTF-8) of its current text matches stdin. */
const WIN_CONDITIONAL_CLEAR_PS = `
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
$ErrorActionPreference = 'Stop'
$expectedHash = ([Console]::In.ReadToEnd()).Trim().ToLowerInvariant()
if ([string]::IsNullOrEmpty($expectedHash)) { exit 0 }
Add-Type -AssemblyName System.Windows.Forms
for ($i = 0; $i -lt 5; $i++) {
  try {
    if (-not [System.Windows.Forms.Clipboard]::ContainsText()) { break }
    $current = [System.Windows.Forms.Clipboard]::GetText()
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      $bytes = [System.Text.Encoding]::UTF8.GetBytes($current)
      $hashBytes = $sha.ComputeHash($bytes)
      $currentHash = ([System.BitConverter]::ToString($hashBytes) -replace '-', '').ToLowerInvariant()
    } finally {
      $sha.Dispose()
    }
    if ($currentHash -ceq $expectedHash) {
      [System.Windows.Forms.Clipboard]::Clear()
    }
    break
  } catch {
    if ($i -lt 4) { Start-Sleep -Milliseconds 60 }
  }
}
`.trim();

function runHelper(cmd: string, args: string[], stdinText: string, timeoutMs = 5000): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    let done = false;
    const settle = (ok: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore.
      }
      settle(false);
    }, timeoutMs);
    timer.unref();
    child.once("error", () => settle(false));
    child.once("exit", (code) => settle(code === 0));
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdinText, "utf8");
  });
}

function readClipboardPosix(): Promise<string | undefined> {
  const candidates: [string, string[]][] =
    process.platform === "darwin"
      ? [["pbpaste", []]]
      : [
          ["wl-paste", ["--no-newline"]],
          ["xclip", ["-selection", "clipboard", "-o"]],
          ["xsel", ["--clipboard", "--output"]],
        ];
  return (async () => {
    for (const [cmd, args] of candidates) {
      const text = await new Promise<string | undefined>((resolve) => {
        const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        const chunks: Buffer[] = [];
        let done = false;
        const settle = (value: string | undefined) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(value);
        };
        const timer = setTimeout(() => {
          try {
            child.kill();
          } catch {}
          settle(undefined);
        }, 3000);
        timer.unref();
        child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
        child.once("error", () => settle(undefined));
        child.once("exit", (code) => settle(code === 0 ? Buffer.concat(chunks).toString("utf8") : undefined));
      });
      if (text !== undefined) return text;
    }
    return undefined;
  })();
}

export interface CopyOptions {
  /** Exclude secret text from Windows Clipboard History (Win+V) and Cloud Sync. Default: true. */
  sensitive?: boolean | undefined;
  /** Auto-clear clipboard after this many ms if its content still matches the copied text. Default: 0 (disabled). */
  clearAfterMs?: number | undefined;
}

/** Builds CLI arguments for `hushkey-window clipboard-write`. */
export function buildNativeClipboardArgs(options: CopyOptions = {}): string[] {
  const sensitive = options.sensitive !== false;
  const clearAfterMs = options.clearAfterMs ?? 0;
  const args = ["clipboard-write"];
  if (!sensitive) args.push("--plain");
  if (clearAfterMs > 0) args.push("--clear-ms", String(Math.floor(clearAfterMs)));
  return args;
}

/**
 * Copies text to the OS clipboard using native helpers.
 * On Windows, sensitive values are marked excluded from Clipboard History (Win+V) and Cloud Sync.
 */
export async function copyToClipboard(text: string, options: CopyOptions = {}): Promise<boolean> {
  const sensitive = options.sensitive !== false;
  const clearAfterMs = options.clearAfterMs ?? 0;
  let ok = false;
  let handledNativeClear = false;

  if (process.platform === "win32") {
    const nativeExe = findNativeWindow();
    if (nativeExe) {
      ok = await runHelper(nativeExe, buildNativeClipboardArgs(options), text, 4000);
      if (ok && clearAfterMs > 0) {
        handledNativeClear = true;
      }
    }
    if (!ok) {
      if (sensitive) {
        // STA is required for System.Windows.Forms.Clipboard. Never silently fall back to
        // unprotected Set-Clipboard or OEM clip.exe when copying sensitive secrets.
        ok = await runHelper(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-STA", "-Command", WIN_SECURE_CLIPBOARD_PS],
          text,
          6000,
        );
      } else {
        const candidates: [string, string[]][] = [
          ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WIN_PLAIN_CLIPBOARD_PS]],
          ["pwsh", ["-NoProfile", "-NonInteractive", "-Command", WIN_PLAIN_CLIPBOARD_PS]],
        ];
        for (const [cmd, args] of candidates) {
          if (await runHelper(cmd, args, text)) {
            ok = true;
            break;
          }
        }
      }
    }
  } else if (process.platform === "darwin") {
    ok = await runHelper("pbcopy", [], text);
  } else {
    const candidates: [string, string[]][] = [
      ["wl-copy", []],
      ["xclip", ["-selection", "clipboard"]],
      ["xsel", ["--clipboard", "--input"]],
    ];
    for (const [cmd, args] of candidates) {
      if (await runHelper(cmd, args, text)) {
        ok = true;
        break;
      }
    }
  }

  if (ok && clearAfterMs > 0 && !handledNativeClear) {
    const expectedHash = createHash("sha256").update(text, "utf8").digest("hex");
    scheduleConditionalClear(expectedHash, clearAfterMs);
  }
  return ok;
}

function scheduleConditionalClear(expectedHash: string, delayMs: number): void {
  if (currentClearTimer) {
    clearTimeout(currentClearTimer);
    currentClearTimer = undefined;
  }
  const timer = setTimeout(() => {
    if (currentClearTimer === timer) currentClearTimer = undefined;
    if (process.platform === "win32") {
      void runHelper(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-STA", "-Command", WIN_CONDITIONAL_CLEAR_PS],
        expectedHash,
        5000,
      );
    } else {
      void (async () => {
        const current = await readClipboardPosix();
        if (current !== undefined) {
          const currentHash = createHash("sha256").update(current, "utf8").digest("hex");
          if (currentHash === expectedHash) {
            await copyToClipboard("", { sensitive: false, clearAfterMs: 0 });
          }
        }
      })();
    }
  }, delayMs);
  timer.unref();
  currentClearTimer = timer;
}

/** Cancels any pending clipboard auto-clear timer (e.g. during graceful test teardown). */
export function cancelClipboardTimers(): void {
  if (currentClearTimer) {
    clearTimeout(currentClearTimer);
    currentClearTimer = undefined;
  }
}

import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isSideVault } from "./vault.js";

const PACKAGE_ROOT = fileURLToPath(new URL("../../", import.meta.url));

/** `hushkey-window`, if it was built or shipped alongside the package: the frameless window and the Windows Hello helper. */
export function findNativeWindow(): string | undefined {
  // Only a side vault (tests, development) may swap the window program; for the real vault that would let any caller answer its own prompts.
  if (process.env.HUSHKEY_WINDOW && isSideVault()) return process.env.HUSHKEY_WINDOW;
  const exe = process.platform === "win32" ? "hushkey-window.exe" : "hushkey-window";
  return [join(PACKAGE_ROOT, "bin", exe), join(PACKAGE_ROOT, "native", "target", "release", exe)].find((path) => existsSync(path));
}

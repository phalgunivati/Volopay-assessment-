#!/usr/bin/env node
// npm's Windows command shims do not use POSIX executable bits.
// Keep the Unix shebang files executable without making `npm run build` fail on Windows.
import { chmod } from "node:fs/promises";
import { join } from "node:path";

if (process.platform !== "win32") {
  for (const file of ["cli.js", "mcp.js"]) {
    await chmod(join("dist", file), 0o755);
  }
}

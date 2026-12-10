import { createRequire } from "node:module";
import { join } from "node:path";
import { getPackageDir, type LoadedMcpConfig } from "@earendil-works/pi-coding-agent";

/**
 * The SDK's MCP config loader, resolved from the SDK's own root: its entry is
 * import-only and Vite's development runner does not implement
 * `import.meta.resolve` (same reason as `lib/mcp-settings.ts`).
 */
export function loadMcpConfigForSession(options: {
  agentDir: string;
  cwd: string;
  projectTrusted: boolean;
}): LoadedMcpConfig {
  const local = createRequire(join(getPackageDir(), "dist", "index.js"));
  const config = local("./extensions/mcp/config.js") as {
    loadMcpConfig(input: typeof options): LoadedMcpConfig;
  };
  return config.loadMcpConfig(options);
}

/**
 * Which MCP servers a session can actually reach.
 *
 * The SDK connects every enabled server on `session_start`, regardless of how
 * its tools are exposed. A server whose tools the session can never call still
 * costs a child process (and an `npm exec` wrapper), so the per-session
 * `loadConfig` drops it instead of connecting it.
 */

export interface McpReachabilityConfig {
  exposure?: string;
  toolExposure?: Record<string, string>;
}

/** The exposures a server's tools can have, known before it connects. */
export function configuredExposures(config: McpReachabilityConfig): Set<string> {
  return new Set([config.exposure ?? "codemode", ...Object.values(config.toolExposure ?? {})]);
}

/**
 * `direct` tools are declared to the model, so those servers always connect.
 * `codemode`/`deferred` tools need the codemode or tool_search tool, so a
 * session without either cannot reach them. Unknown exposure values stay
 * reachable: filtering an unfamiliar value is worse than one extra connection.
 */
export function isMcpServerReachable(
  config: McpReachabilityConfig,
  options: { canReachIndirect: boolean },
): boolean {
  const exposures = configuredExposures(config);
  if (exposures.size === 0) return true;
  if ([...exposures].every((exposure) => exposure === "hidden")) return false;
  if (exposures.has("direct")) return true;
  const indirect = [...exposures].some((exposure) => exposure === "codemode" || exposure === "deferred");
  if (!indirect) return true;
  return options.canReachIndirect;
}

/** Filter a loaded `mcp.json` server list for one session. */
export function filterReachableMcpServers<T extends { config: McpReachabilityConfig }>(
  servers: readonly T[],
  options: { canReachIndirect: boolean },
): T[] {
  return servers.filter((server) => isMcpServerReachable(server.config, options));
}

/**
 * Whether a session with this tool allow-list can call tools that are not
 * declared to the model. `undefined` means the default preset (which activates
 * codemode); an explicit empty list means every tool is disabled.
 */
export function canReachIndirectMcpTools(toolNames: readonly string[] | undefined): boolean {
  if (toolNames === undefined) return true;
  return toolNames.some((name) => name === "codemode" || name === "tool_search");
}

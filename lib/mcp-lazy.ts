import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

/**
 * Lazy MCP registration.
 *
 * The SDK's MCP extension connects every enabled server on `session_start`, so an
 * idle session keeps one child process per server. This registrar starts with no
 * servers at all and registers them only when something asks for them:
 *
 * - the model calls `tool_search` (the servers it may load),
 * - the user runs `/mcp-connect [server]`.
 *
 * Registration goes through the SDK's own `pi.registerMcpServer()`, so the built-in
 * extension still owns connection, tools, resources, exposure, and OAuth.
 */

export interface LazyMcpServer {
  name: string;
  config: unknown;
}

export interface LazyMcpControls {
  /** Register and connect servers (all enabled ones when `names` is omitted). */
  connect(names?: readonly string[]): Promise<string[]>;
  /** Servers this session registered so far. */
  connected(): string[];
}

export interface LazyMcpRegistrarOptions {
  /** Reads the current `mcp.json` entries (project trust is evaluated per call). */
  loadServers: () => readonly LazyMcpServer[];
  /** The per-session reachability filter (`lib/mcp-reachability.ts`). */
  isReachable: (server: LazyMcpServer) => boolean;
  /** Receives the controls so the app can trigger a connect with `mcp_connect`. */
  onControls?: (controls: LazyMcpControls) => void;
  /** How long `connect()` waits for the new tools to appear. */
  waitMs?: number;
  /** Prompt section naming the servers that are configured but not connected. */
  sectionName?: string;
}

function namespaceOf(serverName: string): string {
  return `mcp__${serverName.replace(/[^a-zA-Z0-9]+/g, "_")}`;
}

export function createLazyMcpRegistrar(options: LazyMcpRegistrarOptions): ExtensionFactory {
  const waitMs = options.waitMs ?? 4_000;
  return (pi) => {
    const registered = new Set<string>();

    const connect = async (names?: readonly string[]): Promise<string[]> => {
      const wanted = names?.map((name) => name.toLowerCase());
      const servers = options.loadServers()
        .filter((server) => options.isReachable(server))
        .filter((server) => !wanted || wanted.includes(server.name.toLowerCase()))
        .filter((server) => !registered.has(server.name));
      for (const server of servers) {
        registered.add(server.name);
        pi.registerMcpServer(server.name, server.config as never);
      }
      if (servers.length === 0) return [...registered];

      // Registration starts the connection asynchronously; report once the tools
      // are actually listed so the caller can tell the user what is available.
      const deadline = Date.now() + waitMs;
      const pending = servers.map((server) => namespaceOf(server.name));
      while (Date.now() < deadline) {
        const namespaces = new Set(pi.getAllTools()
          .filter((tool) => tool.name.startsWith("mcp__"))
          .map((tool) => tool.name.split("__").slice(0, 2).join("__")));
        if (pending.every((namespace) => namespaces.has(namespace))) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return [...registered];
    };

    options.onControls?.({ connect, connected: () => [...registered] });

    // Tell the model which servers exist without connecting them, so it can call
    // `tool_search` on its own. The section disappears once everything is registered.
    const sectionName = options.sectionName ?? "mcp_lazy";
    pi.on("before_agent_start", (event) => {
      const pending = options.loadServers()
        .filter((server) => options.isReachable(server))
        .map((server) => server.name)
        .filter((name) => !registered.has(name));
      if (pending.length === 0) {
        delete event.systemPromptOptions.sections[sectionName];
        return;
      }
      event.systemPromptOptions.sections[sectionName] =
        `MCP servers are available but not connected yet: ${pending.join(", ")}. Call tool_search to load their tools when you need them.`;
    });

    pi.on("tool_call", async (event) => {
      // `tool_search` may load undeclared tools; register the servers it can reach
      // first so the search actually finds them.
      if (event.toolName === "tool_search") await connect();
    });
  };
}

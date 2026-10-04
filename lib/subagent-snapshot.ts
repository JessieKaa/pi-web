import type { SubagentTreeNode, SubagentTreeResponse } from "./api-types";

// Exhaustive key maps: adding an API field is a type error until its comparison
// policy is chosen here. Only polledAt is deliberately excluded; nodes/children
// are handled structurally below, including their order.
const treeFields = {
  rootSessionId: true,
  rpcAvailable: true,
  unavailableReason: true,
} satisfies Record<Exclude<keyof SubagentTreeResponse, "nodes" | "polledAt">, true>;

const nodeFields = {
  sessionId: true,
  parentSessionId: true,
  runId: true,
  index: true,
  agent: true,
  task: true,
  state: true,
  activity: true,
  startedAt: true,
  elapsedMs: true,
  canSteer: true,
  canInterrupt: true,
} satisfies Record<Exclude<keyof SubagentTreeNode, "children">, true>;

const treeKeys = Object.keys(treeFields) as (keyof typeof treeFields)[];
const nodeKeys = Object.keys(nodeFields) as (keyof typeof nodeFields)[];

/** Business equality in O(N), without serialization or recursive stack growth. */
export function sameSubagentTreeSnapshot(
  previous: SubagentTreeResponse | null,
  next: SubagentTreeResponse | null,
): boolean {
  if (previous === next) return true;
  if (!previous || !next) return false;
  for (const key of treeKeys) {
    if (previous[key] !== next[key]) return false;
  }

  const pending: [SubagentTreeNode[], SubagentTreeNode[]][] = [[previous.nodes, next.nodes]];
  while (pending.length) {
    const [before, after] = pending.pop()!;
    if (before.length !== after.length) return false;
    for (let i = 0; i < before.length; i++) {
      const a = before[i];
      const b = after[i];
      if (a === b) continue;
      for (const key of nodeKeys) {
        if (a[key] !== b[key]) return false;
      }
      pending.push([a.children, b.children]);
    }
  }
  return true;
}

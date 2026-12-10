export type QueueMode = "all" | "one-at-a-time";

export function parseQueueMode(value: unknown): QueueMode | null {
  return value === "all" || value === "one-at-a-time" ? value : null;
}

export function parseQueueModeUpdate(body: unknown):
  { steeringMode?: QueueMode; followUpMode?: QueueMode } | { error: string } {
  if (body === null || typeof body !== "object"
    || (Object.getPrototypeOf(body) !== Object.prototype && Object.getPrototypeOf(body) !== null)) {
    return { error: "Expected a plain object" };
  }

  const update: { steeringMode?: QueueMode; followUpMode?: QueueMode } = {};
  for (const field of ["steeringMode", "followUpMode"] as const) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const mode = parseQueueMode((body as Record<string, unknown>)[field]);
    if (mode === null) return { error: `${field} must be one of one-at-a-time, all` };
    update[field] = mode;
  }
  if (Object.keys(update).length === 0) {
    return { error: "At least one of steeringMode or followUpMode is required" };
  }
  return update;
}

/**
 * A global Pi setting, so resolve it from the global layer only. Project-scoped
 * overrides are a separate concern and must not mask what this control shows.
 */
export function queueModesFromGlobal(settings: { steeringMode?: QueueMode; followUpMode?: QueueMode }):
  { steeringMode: QueueMode; followUpMode: QueueMode } {
  return {
    steeringMode: parseQueueMode(settings.steeringMode) ?? "one-at-a-time",
    followUpMode: parseQueueMode(settings.followUpMode) ?? "one-at-a-time",
  };
}

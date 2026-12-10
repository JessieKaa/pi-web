export function formatSamplingParams(value: unknown): string {
  return value === undefined ? "" : JSON.stringify(value, null, 2) ?? "";
}

type SamplingParamsDraftResult =
  | { ok: true; value?: Record<string, unknown> }
  | { ok: false; error: string };

const INVALID_SAMPLING_PARAMS =
  "Enter a JSON object with non-empty keys and only string, finite number, or boolean values.";

/** Blank input removes the field. Never expose JSON parser details or draft secrets. */
export function parseSamplingParamsDraft(text: string): SamplingParamsDraftResult {
  if (!text.trim()) return { ok: true, value: undefined };

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, error: INVALID_SAMPLING_PARAMS };
  }

  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: INVALID_SAMPLING_PARAMS };
  }

  for (const [key, param] of Object.entries(value)) {
    if (!key.trim() || !(
      typeof param === "string"
      || typeof param === "boolean"
      || (typeof param === "number" && Number.isFinite(param))
    )) {
      return { ok: false, error: INVALID_SAMPLING_PARAMS };
    }
  }

  return { ok: true, value: value as Record<string, unknown> };
}

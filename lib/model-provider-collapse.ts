export const MODEL_PROVIDER_COLLAPSE_KEY = "pi-web:collapsed-model-providers";

/** Ignore malformed or unavailable browser storage and default to expanded groups. */
export function readCollapsedModelProviders(storage: Pick<Storage, "getItem">): string[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(MODEL_PROVIDER_COLLAPSE_KEY) ?? "[]");
    return Array.isArray(parsed) ? [...new Set(parsed.filter((value): value is string => typeof value === "string"))] : [];
  } catch {
    return [];
  }
}

export function toggleCollapsedModelProvider(current: string[], provider: string): string[] {
  return current.includes(provider) ? current.filter((item) => item !== provider) : [...current, provider];
}

export function writeCollapsedModelProviders(storage: Pick<Storage, "setItem">, providers: string[]): void {
  try {
    storage.setItem(MODEL_PROVIDER_COLLAPSE_KEY, JSON.stringify(providers));
  } catch {
    // Storage may be disabled or full; the in-memory preference still works.
  }
}

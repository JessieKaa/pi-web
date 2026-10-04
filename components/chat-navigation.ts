import type { RefObject } from "react";

export type RefDescriptor = { refIndex?: number; refIndices?: number[]; attachRef?: boolean };

/** The primary ordinal is retained for old plans; each source has one owner. */
export function getRefIndices(item: RefDescriptor): number[] {
  if (item.attachRef === false) return [];
  return [...new Set([...(item.refIndices ?? []), ...(item.refIndex === undefined ? [] : [item.refIndex])])];
}

/** Transcript-local registrations. A late cleanup can never clear a newer owner,
 * even if both registrations point at the same DOM node (ordinal/parent changes).
 */
export function createMessageRefRegistry(
  refs: RefObject<(HTMLDivElement | null)[]>,
  lastUserRef: RefObject<HTMLDivElement | null>,
) {
  const owners = new Map<number, symbol>();
  let lastUserOwner: symbol | undefined;
  return {
    register(element: HTMLDivElement, indices: readonly number[], isLastUser = false) {
      const token = Symbol("message-ref-owner");
      for (const index of indices) {
        owners.set(index, token);
        refs.current[index] = element;
      }
      if (isLastUser) {
        lastUserOwner = token;
        lastUserRef.current = element;
      }
      return () => {
        for (const index of indices) {
          if (owners.get(index) !== token) continue;
          owners.delete(index);
          if (refs.current[index] === element) refs.current[index] = null;
        }
        if (lastUserOwner === token) {
          lastUserOwner = undefined;
          if (lastUserRef.current === element) lastUserRef.current = null;
        }
      };
    },
  };
}

export function revealPlanItemCount(current: number, planItemCount: number): number {
  return Math.max(current, planItemCount);
}

export type NavigationSource = { role?: string };

/** Resolve against today's messages, not a cached pre-prepend ordinal. */
export function getSourceOrdinal(
  messages: readonly NavigationSource[],
  source: NavigationSource,
  entryId?: string,
  entryIds?: readonly string[],
): number | null {
  let ordinal = 0;
  for (const [index, message] of messages.entries()) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (entryId === undefined ? message === source : entryIds?.[index] === entryId) return ordinal;
    ordinal++;
  }
  return null;
}

export function getConnectedMessageElement(
  messages: readonly NavigationSource[],
  refs: readonly (HTMLDivElement | null)[],
  source: NavigationSource,
  entryId?: string,
  entryIds?: readonly string[],
): { element: HTMLDivElement; ordinal: number } | null {
  const ordinal = getSourceOrdinal(messages, source, entryId, entryIds);
  const element = ordinal === null ? null : refs[ordinal];
  return element?.isConnected && ordinal !== null ? { element, ordinal } : null;
}

/** Shared process/thinking owners must not use another source's headings.
 * Only an answer-aligned fragment is eligible; a missing/collapsed heading
 * safely falls back to the mounted owner rather than an unrelated heading.
 */
export function getNavigationTarget(element: HTMLDivElement, ordinal: number, headingIndex?: number): HTMLElement {
  if (headingIndex === undefined) return element;
  const selector = `[data-message-answer-ordinal="${ordinal}"]`;
  const answer = element.matches(selector) ? element : element.querySelector<HTMLElement>(selector);
  const heading = answer?.querySelectorAll<HTMLElement>("h1, h2, h3").item(headingIndex);
  return heading?.isConnected ? heading : element;
}

/** Snapshot comparisons run after ref commits, including equal-height swaps.
 * They schedule the existing throttled measurement only when targets change.
 */
export function sameNavigationRefs(
  previous: readonly (HTMLDivElement | null)[],
  current: readonly (HTMLDivElement | null)[],
): boolean {
  return previous.length === current.length && previous.every((element, index) => element === current[index]);
}

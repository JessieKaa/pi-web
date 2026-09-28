import type { AgentMessage, AssistantMessage, CustomMessage } from "./types";
import { splitFinalAssistantBlocks } from "./message-display";

/**
 * Pure conversation-segment anchor semantics shared by the server transcript
 * window backfill (lib/session-window.ts) and the client render plan
 * (lib/chat-render-plan.ts). A segment anchor marks the first entry of a
 * renderable turn; every transcript page should ideally start at one so the
 * client never has to repair an incomplete turn prefix.
 */

/** True when an assistant message carries a final user-facing answer block. */
export function hasFinalAssistantAnswer(message: AgentMessage | undefined): boolean {
  if (!message || message.role !== "assistant") return false;
  return splitFinalAssistantBlocks(message as AssistantMessage).answerBlocks.some((block) => (
    block.type === "image" || (block.type === "text" && block.text.trim().length > 0)
  ));
}

/** A conversation segment starts at a user turn or a compaction summary. */
export function isConversationGroupAnchor(message: AgentMessage | undefined): boolean {
  return !!message && (message.role === "user"
    || (message.role === "custom" && (message as CustomMessage).customType === "compaction"));
}

/**
 * True when `messages[index]` begins a new conversation segment: a group
 * anchor, or a custom entry (e.g. extension UI) trailing a completed final
 * assistant answer.
 */
export function isConversationSegmentAnchor(
  messages: readonly AgentMessage[],
  index: number,
): boolean {
  const message = messages[index];
  if (!message) return false;
  return isConversationGroupAnchor(message)
    || (message.role === "custom" && index > 0 && hasFinalAssistantAnswer(messages[index - 1]));
}

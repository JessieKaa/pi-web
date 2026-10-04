import type { AssistantContentBlock, AssistantMessage, ThinkingContent, ToolCallContent } from "./types";

interface DisplayOptions {
  isStreaming?: boolean;
}

export function isEmptyThinkingBlock(block: AssistantContentBlock, options: DisplayOptions = {}): block is ThinkingContent {
  return block.type === "thinking" && !block.deferred && !options.isStreaming && block.thinking.trim() === "";
}

export function getDisplayableAssistantBlocks(
  message: AssistantMessage,
  options: DisplayOptions = {},
): AssistantContentBlock[] {
  return (message.content ?? []).filter((block) => !isEmptyThinkingBlock(block, options));
}

export function getAssistantErrorMessage(
  message: AssistantMessage,
  options: DisplayOptions = {},
): string | null {
  if (options.isStreaming || message.stopReason !== "error") return null;
  return message.errorMessage?.trim() || "Unknown provider error";
}

export function isAbortedAssistantMessage(
  message: AssistantMessage,
  options: DisplayOptions = {},
): boolean {
  return !options.isStreaming && message.stopReason === "aborted";
}

export function getAssistantAbortDetail(
  message: AssistantMessage,
  options: DisplayOptions = {},
): string | null {
  if (!isAbortedAssistantMessage(message, options)) return null;
  const text = message.errorMessage?.trim();
  if (!text || text === "Request was aborted" || text === "Operation aborted") return null;
  return text;
}

function isFinalAnswerBlock(block: AssistantContentBlock): boolean {
  return block.type === "text" || block.type === "image";
}

export function splitFinalAssistantBlocks(
  message: AssistantMessage,
  options: DisplayOptions = {},
): { answerBlocks: AssistantContentBlock[]; processBlocks: AssistantContentBlock[] } {
  const blocks = getDisplayableAssistantBlocks(message, options);
  let last = blocks.length - 1;
  while (last >= 0 && blocks[last]?.type === "thinking") last--;
  const lastProcessIndex = blocks
    .slice(0, last + 1)
    .findLastIndex((block) => !isFinalAnswerBlock(block));
  if (lastProcessIndex === -1) {
    return {
      answerBlocks: blocks.filter(isFinalAnswerBlock),
      processBlocks: blocks.filter((block) => !isFinalAnswerBlock(block)),
    };
  }
  const after = blocks.slice(lastProcessIndex + 1);
  return {
    answerBlocks: after.filter(isFinalAnswerBlock),
    processBlocks: [
      ...blocks.slice(0, lastProcessIndex + 1),
      ...after.filter((block) => !isFinalAnswerBlock(block)),
    ],
  };
}

export type AssistantDisplayGroup = {
  kind: "visible" | "tool" | "thinking";
  blocks: AssistantContentBlock[];
  /** Ordinals in the original content, including filtered-out thinking blocks. */
  blockIndices: number[];
};

/** Display grouping is independent of the legacy final-answer/anchor semantics. */
export function splitAssistantDisplayGroups(
  message: AssistantMessage,
  options: DisplayOptions = {},
): AssistantDisplayGroup[] {
  const groups: AssistantDisplayGroup[] = [];
  for (let blockIndex = 0; blockIndex < (message.content ?? []).length; blockIndex++) {
    const block = message.content[blockIndex]!;
    // Check through the source expression: the legacy predicate narrows to all
    // ThinkingContent, but non-empty thinking must remain eligible here.
    if (isEmptyThinkingBlock(message.content[blockIndex]!, options)) continue;
    const kind = block.type === "thinking" ? "thinking" : block.type === "toolCall" ? "tool" : "visible";
    let group = groups.at(-1);
    if (group?.kind !== kind) {
      group = { kind, blocks: [], blockIndices: [] };
      groups.push(group);
    }
    group.blocks.push(block);
    group.blockIndices.push(blockIndex);
  }
  return groups;
}

export function countToolCallBlocks(blocks: AssistantContentBlock[]): number {
  return blocks.filter((block): block is ToolCallContent => block.type === "toolCall").length;
}

export function splitThinkingBlocks(blocks: AssistantContentBlock[]): { thinking: boolean; blocks: AssistantContentBlock[] }[] {
  const groups: { thinking: boolean; blocks: AssistantContentBlock[] }[] = [];
  for (const block of blocks) {
    const thinking = block.type === "thinking";
    const previous = groups.at(-1);
    if (previous?.thinking === thinking) previous.blocks.push(block);
    else groups.push({ thinking, blocks: [block] });
  }
  return groups;
}

import { useCallback, type ReactNode } from "react";
import { createMessageRefRegistry } from "./chat-navigation";

/** Always keep the same wrapper shape, including fragments without refs.
 * React's ref cleanup belongs to one attachment, not a source ordinal or key.
 */
export function ChatNavigationRefOwner({
  registry,
  indices,
  isLastUser = false,
  answerOrdinal,
  marginBottom,
  children,
}: {
  registry: ReturnType<typeof createMessageRefRegistry>;
  indices: number[];
  isLastUser?: boolean;
  answerOrdinal?: number;
  marginBottom?: number;
  children: ReactNode;
}) {
  // The primitive signature avoids detaching a stable owner on every render.
  const signature = indices.join(",");
  const attachRef = useCallback((element: HTMLDivElement | null) => {
    if (!element) return;
    const ordinals = signature ? signature.split(",").map(Number) : [];
    return registry.register(element, ordinals, isLastUser);
  }, [isLastUser, registry, signature]);
  return (
    <div
      ref={indices.length > 0 || isLastUser ? attachRef : undefined}
      data-message-answer-ordinal={answerOrdinal}
      style={marginBottom === undefined ? undefined : { marginBottom }}
    >
      {children}
    </div>
  );
}

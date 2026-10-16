export function copyText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text);
  }
  const focusedElement = document.activeElement as HTMLElement | null;
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    try {
      if (!document.execCommand("copy")) {
        return Promise.reject(new Error("Clipboard copy failed"));
      }
      return Promise.resolve();
    } finally {
      document.body.removeChild(ta);
      focusedElement?.focus?.({ preventScroll: true });
    }
  } catch {
    return Promise.reject();
  }
}

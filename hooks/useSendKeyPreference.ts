"use client";

import { useCallback, useState } from "react";
import { readSendKeyMode, writeSendKeyMode, type SendKeyMode } from "@/lib/send-key-preference";

export function useSendKeyPreference() {
  const [sendKeyMode, setSendKeyMode] = useState<SendKeyMode>(() => {
    if (typeof window === "undefined") return "enter";
    return readSendKeyMode(window.localStorage);
  });

  const changeSendKeyMode = useCallback((mode: SendKeyMode) => {
    setSendKeyMode(mode);
    if (typeof window !== "undefined") writeSendKeyMode(mode, window.localStorage);
  }, []);

  return { sendKeyMode, onSendKeyModeChange: changeSendKeyMode };
}

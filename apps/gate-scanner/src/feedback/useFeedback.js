import { useCallback, useEffect, useMemo, useState } from "react";
import { createFeedback } from "./feedback.js";

const SETTINGS_KEY = "campus-tickets-gate-feedback";
const DEFAULTS = Object.freeze({ sound: true, vibration: true });

export function loadFeedbackSettings(storage = globalThis.localStorage) {
  try {
    const saved = JSON.parse(storage?.getItem(SETTINGS_KEY) ?? "null");
    if (saved && typeof saved.sound === "boolean" && typeof saved.vibration === "boolean") {
      return { sound: saved.sound, vibration: saved.vibration };
    }
  } catch {
    // unreadable settings: use the defaults
  }
  return { ...DEFAULTS };
}

/** Feedback player plus the operator's sound/vibration choice, remembered per device. */
export function useFeedback({ storage = globalThis.localStorage, factory = createFeedback } = {}) {
  const player = useMemo(() => factory(), [factory]);
  const [settings, setSettings] = useState(() => loadFeedbackSettings(storage));

  useEffect(() => () => player.close(), [player]);

  const update = useCallback(
    (change) => {
      setSettings((current) => {
        const next = { ...current, ...change };
        storage?.setItem(SETTINGS_KEY, JSON.stringify(next));
        return next;
      });
      player.unlock();
    },
    [player, storage],
  );

  const play = useCallback((kind) => player.play(kind, settings), [player, settings]);

  return { settings, update, play, unlock: player.unlock };
}

/**
 * Sound and vibration for a gate verdict, so the operator knows the answer
 * without looking at the screen in a noisy queue.
 *
 * - accepted: two short rising beeps, one short buzz
 * - rejected: one long low tone, two long buzzes
 * - error (could not read / could not verify): three short mid beeps and buzzes
 *
 * Browsers only start audio after a user gesture: call `unlock()` from a tap
 * (the station does it on any pointer down). Missing Web Audio or Vibration
 * API support is not an error; `play` reports what it could do.
 */

export const FEEDBACK_KINDS = Object.freeze(["accepted", "rejected", "error"]);

export const PATTERNS = Object.freeze({
  accepted: {
    tones: [
      { frequency: 880, ms: 90 },
      { frequency: 1320, ms: 160 },
    ],
    vibrate: [80],
  },
  rejected: {
    tones: [{ frequency: 196, ms: 600, type: "square" }],
    vibrate: [250, 120, 250],
  },
  error: {
    tones: [
      { frequency: 523, ms: 80 },
      { frequency: 523, ms: 80 },
      { frequency: 523, ms: 80 },
    ],
    vibrate: [60, 60, 60, 60, 60],
  },
});

const GAP_S = 0.05;
const PEAK_GAIN = 0.25;

/** Which feedback a check-in result gets. */
export function feedbackKind(result) {
  if (!result) return null;
  if (result.kind === "accepted") return "accepted";
  if (result.kind === "rejected") return "rejected";
  return "error"; // "local" (unreadable QR) and "error" (server unreachable)
}

export function createFeedback({
  AudioContextClass = globalThis.AudioContext ?? globalThis.webkitAudioContext,
  vibrate = globalThis.navigator?.vibrate?.bind(globalThis.navigator),
} = {}) {
  let context = null;

  function audio() {
    if (!AudioContextClass) return null;
    try {
      context ??= new AudioContextClass();
    } catch {
      return null;
    }
    if (context.state === "suspended") context.resume?.().catch?.(() => {});
    return context;
  }

  function beep(ctx, start, { frequency, ms, type = "sine" }) {
    const end = start + ms / 1000;
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();
    oscillator.type = type;
    oscillator.frequency.setValueAtTime(frequency, start);
    // Short ramps: no clicks at the start and end of each tone.
    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(PEAK_GAIN, start + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, end);
    oscillator.connect(gain);
    gain.connect(ctx.destination);
    oscillator.start(start);
    oscillator.stop(end + 0.02);
    return end + GAP_S;
  }

  return {
    /** Create or resume the audio context; call from a user gesture. */
    unlock() {
      audio();
    },

    /** Returns { sound, vibration }: whether each one was actually started. */
    play(kind, { sound = true, vibration = true } = {}) {
      const pattern = PATTERNS[kind];
      if (!pattern) throw new Error(`unknown feedback kind: ${kind}`);
      const done = { sound: false, vibration: false };
      if (sound) {
        const ctx = audio();
        if (ctx) {
          let at = ctx.currentTime;
          for (const tone of pattern.tones) at = beep(ctx, at, tone);
          done.sound = true;
        }
      }
      if (vibration && vibrate) {
        try {
          done.vibration = vibrate(pattern.vibrate) !== false;
        } catch {
          done.vibration = false;
        }
      }
      return done;
    },

    close() {
      context?.close?.();
      context = null;
    },
  };
}

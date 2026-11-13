// Recovery phrase backup and restore (WALLET-02).
//
// Backup: the 12 words are shown once on request, then the holder proves they
// wrote them down by typing the words at a few random positions. Restore: a
// typed phrase is checked word by word against the BIP39 English list before
// the checksum, so the holder learns *which* word is wrong.
import { validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { MNEMONIC_WORD_COUNTS, normalizeMnemonic } from "./keys.js";

export const CHALLENGE_SIZE = 3;
const WORDS = new Set(wordlist);

/** Uniform integer in [0, max) from crypto.getRandomValues (rejection sampling). */
export function randomIndex(max, random = globalThis.crypto) {
  if (!Number.isInteger(max) || max < 1 || max > 2 ** 32) throw new RangeError("max out of range");
  const limit = Math.floor(2 ** 32 / max) * max;
  const buffer = new Uint32Array(1);
  for (;;) {
    random.getRandomValues(buffer);
    if (buffer[0] < limit) return buffer[0] % max;
  }
}

/** `size` distinct word positions (0-based, ascending) to ask for. */
export function pickChallenge(wordCount, { size = CHALLENGE_SIZE, random } = {}) {
  if (!Number.isInteger(wordCount) || wordCount < 1) throw new RangeError("wordCount must be positive");
  const count = Math.min(size, wordCount);
  const picked = new Set();
  while (picked.size < count) picked.add(randomIndex(wordCount, random));
  return [...picked].sort((a, b) => a - b);
}

/** {index: true|false} for each asked position; answers are normalized like the phrase. */
export function checkChallenge(phrase, positions, answers) {
  const words = normalizeMnemonic(phrase).split(" ");
  const result = {};
  for (const index of positions) {
    result[index] = normalizeMnemonic(answers[index] ?? "") === words[index];
  }
  return result;
}

export const challengePassed = (result) => Object.values(result).every(Boolean);

/** Wordlist words starting with a prefix (for suggestions); at most `limit`. */
export function suggestWords(prefix, limit = 4) {
  const text = normalizeMnemonic(prefix);
  if (text.length < 2 || text.includes(" ")) return [];
  return wordlist.filter((word) => word.startsWith(text)).slice(0, limit);
}

/**
 * Check a typed phrase for restore. Returns {ok: true, phrase} or
 * {ok: false, reason, ...}: reason is "empty", "word_count" (with `count`),
 * "unknown_words" (with `words`: [{position, word}] 1-based) or "checksum".
 */
export function checkRestorePhrase(text) {
  const phrase = normalizeMnemonic(text);
  if (!phrase) return { ok: false, reason: "empty" };
  const words = phrase.split(" ");
  const unknown = words
    .map((word, index) => ({ position: index + 1, word }))
    .filter(({ word }) => !WORDS.has(word));
  if (unknown.length > 0) return { ok: false, reason: "unknown_words", words: unknown };
  if (!MNEMONIC_WORD_COUNTS.includes(words.length)) {
    return { ok: false, reason: "word_count", count: words.length };
  }
  if (!validateMnemonic(phrase, wordlist)) return { ok: false, reason: "checksum" };
  return { ok: true, phrase };
}

/** Turkish text for a failed checkRestorePhrase. */
export function restoreErrorText(result) {
  switch (result?.reason) {
    case "empty":
      return "Kurtarma kelimelerini girin.";
    case "word_count":
      return `${result.count} kelime girildi; kurtarma kelimeleri 12 (ya da 15, 18, 21, 24) kelimedir.`;
    case "unknown_words":
      return `Listede olmayan kelime: ${result.words
        .slice(0, 3)
        .map(({ position, word }) => `${position}. “${word}”`)
        .join(", ")}${result.words.length > 3 ? " …" : ""}. Yazımı kontrol edin.`;
    case "checksum":
      return "Kelimeler geçerli ama sıra ya da bir kelime yanlış (sağlama tutmuyor). Kâğıttaki sırayı kontrol edin.";
    default:
      return "Kurtarma kelimeleri geçersiz.";
  }
}

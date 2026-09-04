/**
 * Key chords, pure. A chord spec is a space-separated sequence of steps,
 * each step a `+`-joined set of modifiers and one key:
 *
 *   "e"          one letter
 *   "g h"        two letters in a row (a sequence)
 *   "mod+k"      ⌘K on macOS, Ctrl+K elsewhere
 *   "?"          shifted punctuation is written as the character it yields
 *
 * Keys are compared after normalisation: letters are lower-cased (a
 * shifted letter sets `shift` instead), named keys use their lower-cased
 * DOM name (`arrowdown`, `backspace`), and `" "` becomes `space`.
 */
export type KeyToken = Readonly<{
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}>;

export type KeySequence = readonly KeyToken[];

/** The subset of `KeyboardEvent` the matcher reads. */
export type KeyEventLike = Readonly<{
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}>;

const MODIFIER_KEYS = new Set([
  "shift",
  "control",
  "alt",
  "meta",
  "os",
  "capslock",
  "fn",
  "hyper",
  "super",
  "symbol",
  "dead",
  "unidentified",
]);

const isLetter = (key: string): boolean => /^[a-z]$/i.test(key);

function normalizeKey(key: string): string {
  if (key === " ") return "space";
  if (key.length === 1) return isLetter(key) ? key.toLowerCase() : key;
  return key.toLowerCase();
}

export function parseChord(spec: string): KeySequence {
  const steps = spec.trim().split(/\s+/).filter(Boolean);
  if (steps.length === 0) {
    throw new Error(`Empty chord spec: "${spec}"`);
  }
  return steps.map((step) => {
    const parts = step.split("+");
    const raw = parts.pop();
    if (raw === undefined || raw === "") {
      throw new Error(`Chord step has no key: "${step}" in "${spec}"`);
    }
    const token = {
      key: normalizeKey(raw),
      mod: false,
      shift: raw.length === 1 && isLetter(raw) && raw !== raw.toLowerCase(),
      alt: false,
    };
    for (const part of parts) {
      switch (part.toLowerCase()) {
        case "mod":
          token.mod = true;
          break;
        case "shift":
          token.shift = true;
          break;
        case "alt":
          token.alt = true;
          break;
        default:
          throw new Error(`Unknown modifier "${part}" in "${spec}"`);
      }
    }
    return token;
  });
}

/**
 * The token a key press produces, or `null` when the press is a bare
 * modifier (those never complete a chord). `shift` is only meaningful
 * for keys whose character does not already encode it: `?` is `?`, not
 * `shift+/`, so shifted punctuation reports `shift: false`.
 */
export function tokenFromEvent(
  event: KeyEventLike,
  platform: Readonly<{ isMac: boolean }>,
): KeyToken | null {
  if (MODIFIER_KEYS.has(event.key.toLowerCase())) return null;
  const key = normalizeKey(event.key);
  const printablePunctuation = event.key.length === 1 && !isLetter(event.key);
  return {
    key,
    mod: platform.isMac ? event.metaKey : event.ctrlKey,
    shift: printablePunctuation ? false : event.shiftKey,
    alt: event.altKey,
  };
}

export function tokenEquals(a: KeyToken, b: KeyToken): boolean {
  return (
    a.key === b.key && a.mod === b.mod && a.shift === b.shift && a.alt === b.alt
  );
}

export type SequenceMatch<T> =
  | { kind: "match"; value: T }
  | { kind: "prefix" }
  | { kind: "none" };

/**
 * Resolves `pressed` against `candidates`, in order: the first exact
 * match wins; failing that, `prefix` if any candidate could still be
 * completed by further keys.
 */
export function matchSequence<T>(
  pressed: KeySequence,
  candidates: Iterable<Readonly<{ sequence: KeySequence; value: T }>>,
): SequenceMatch<T> {
  let prefix = false;
  for (const candidate of candidates) {
    const { sequence } = candidate;
    if (sequence.length < pressed.length) continue;
    const head = pressed.every((token, i) => {
      const expected = sequence[i];
      return expected !== undefined && tokenEquals(token, expected);
    });
    if (!head) continue;
    if (sequence.length === pressed.length) {
      return { kind: "match", value: candidate.value };
    }
    prefix = true;
  }
  return prefix ? { kind: "prefix" } : { kind: "none" };
}

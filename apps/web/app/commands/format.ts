import { parseChord } from "./chord";

const NAMED_KEYS: Record<string, string> = {
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
  backspace: "⌫",
  delete: "Del",
  enter: "↵",
  escape: "Esc",
  space: "Space",
  tab: "Tab",
};

/**
 * Human-readable steps of a chord spec, one string per key press:
 * `"g h"` → `["G", "H"]`, `"mod+k"` → `["⌘K"]` on macOS, `["Ctrl+K"]`
 * elsewhere.
 */
export function describeChord(spec: string, isMac: boolean): readonly string[] {
  return parseChord(spec).map((token) => {
    const key = NAMED_KEYS[token.key] ?? token.key.toUpperCase();
    const modifiers = [
      token.mod ? (isMac ? "⌘" : "Ctrl") : null,
      token.alt ? (isMac ? "⌥" : "Alt") : null,
      token.shift ? (isMac ? "⇧" : "Shift") : null,
    ].filter((part): part is string => part !== null);
    if (modifiers.length === 0) return key;
    return isMac
      ? `${modifiers.join("")}${key}`
      : `${modifiers.join("+")}+${key}`;
  });
}

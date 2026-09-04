import { describe, expect, it } from "vitest";
import {
  type KeyEventLike,
  matchSequence,
  parseChord,
  tokenFromEvent,
} from "../chord";
import { describeChord } from "../format";

const press = (
  key: string,
  mods: Partial<KeyEventLike> = {},
): KeyEventLike => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...mods,
});

const mac = { isMac: true };
const pc = { isMac: false };

describe("parseChord", () => {
  it("parses single keys, sequences and modifiers", () => {
    expect(parseChord("e")).toEqual([
      { key: "e", mod: false, shift: false, alt: false },
    ]);
    expect(parseChord("g h")).toEqual([
      { key: "g", mod: false, shift: false, alt: false },
      { key: "h", mod: false, shift: false, alt: false },
    ]);
    expect(parseChord("mod+shift+k")).toEqual([
      { key: "k", mod: true, shift: true, alt: false },
    ]);
    expect(parseChord("alt+ArrowDown")).toEqual([
      { key: "arrowdown", mod: false, shift: false, alt: true },
    ]);
  });

  it("treats an upper-case letter as shifted and punctuation as itself", () => {
    expect(parseChord("J")).toEqual([
      { key: "j", mod: false, shift: true, alt: false },
    ]);
    expect(parseChord("?")).toEqual([
      { key: "?", mod: false, shift: false, alt: false },
    ]);
    expect(parseChord("[")[0]?.key).toBe("[");
  });

  it("rejects empty and malformed specs", () => {
    expect(() => parseChord("")).toThrow();
    expect(() => parseChord("mod+")).toThrow();
    expect(() => parseChord("hyper+k")).toThrow();
  });
});

describe("tokenFromEvent", () => {
  it("maps `mod` to ⌘ on macOS and Ctrl elsewhere", () => {
    expect(tokenFromEvent(press("k", { metaKey: true }), mac)?.mod).toBe(true);
    expect(tokenFromEvent(press("k", { metaKey: true }), pc)?.mod).toBe(false);
    expect(tokenFromEvent(press("k", { ctrlKey: true }), pc)?.mod).toBe(true);
    expect(tokenFromEvent(press("k", { ctrlKey: true }), mac)?.mod).toBe(false);
  });

  it("ignores bare modifier presses", () => {
    expect(tokenFromEvent(press("Shift", { shiftKey: true }), mac)).toBeNull();
    expect(tokenFromEvent(press("Meta", { metaKey: true }), mac)).toBeNull();
  });

  it("matches shifted punctuation by character, not by the shift flag", () => {
    const token = tokenFromEvent(press("?", { shiftKey: true }), mac);
    expect(token).toEqual({ key: "?", mod: false, shift: false, alt: false });
    expect(parseChord("?")[0]).toEqual(token);
  });

  it("lower-cases letters and records shift separately", () => {
    expect(tokenFromEvent(press("J", { shiftKey: true }), mac)).toEqual({
      key: "j",
      mod: false,
      shift: true,
      alt: false,
    });
    expect(tokenFromEvent(press(" "), mac)?.key).toBe("space");
    expect(tokenFromEvent(press("ArrowUp"), mac)?.key).toBe("arrowup");
  });
});

describe("matchSequence", () => {
  const candidates = [
    { sequence: parseChord("g h"), value: "home" },
    { sequence: parseChord("g t"), value: "todos" },
    { sequence: parseChord("e"), value: "edit" },
  ];

  it("reports an exact match, a prefix, or nothing", () => {
    expect(matchSequence(parseChord("e"), candidates)).toEqual({
      kind: "match",
      value: "edit",
    });
    expect(matchSequence(parseChord("g"), candidates)).toEqual({
      kind: "prefix",
    });
    expect(matchSequence(parseChord("g t"), candidates)).toEqual({
      kind: "match",
      value: "todos",
    });
    expect(matchSequence(parseChord("x"), candidates)).toEqual({
      kind: "none",
    });
    expect(matchSequence(parseChord("g x"), candidates)).toEqual({
      kind: "none",
    });
  });

  it("prefers the first candidate on a tie", () => {
    const tied = [
      { sequence: parseChord("e"), value: "first" },
      { sequence: parseChord("e"), value: "second" },
    ];
    expect(matchSequence(parseChord("e"), tied)).toEqual({
      kind: "match",
      value: "first",
    });
  });
});

describe("describeChord", () => {
  it("renders platform notation per key press", () => {
    expect(describeChord("mod+k", true)).toEqual(["⌘K"]);
    expect(describeChord("mod+k", false)).toEqual(["Ctrl+K"]);
    expect(describeChord("g h", true)).toEqual(["G", "H"]);
    expect(describeChord("backspace", true)).toEqual(["⌫"]);
    expect(describeChord("mod+shift+ArrowDown", false)).toEqual([
      "Ctrl+Shift+↓",
    ]);
    expect(describeChord("?", true)).toEqual(["?"]);
  });
});

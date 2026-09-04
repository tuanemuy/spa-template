import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Command,
  createCommandRegistry,
  isActivationTarget,
  isTypingTarget,
  type KeyDownEventLike,
} from "../registry";

type Target = { tagName: string; type?: string; isContentEditable?: boolean };

function keydown(
  key: string,
  options: Partial<Omit<KeyDownEventLike, "key" | "preventDefault">> & {
    target?: Target;
  } = {},
): KeyDownEventLike & { prevented: boolean } {
  const event = {
    key,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    target: null as unknown,
    defaultPrevented: false,
    isComposing: false,
    prevented: false,
    preventDefault() {
      event.prevented = true;
    },
    ...options,
  };
  return event;
}

function command(
  id: string,
  keys: readonly string[],
  overrides: Partial<Command> = {},
): Command & { calls: number } {
  const state = { calls: 0 };
  const built = {
    id,
    label: id,
    group: "test",
    keys,
    run: () => {
      state.calls += 1;
    },
    ...overrides,
    get calls() {
      return state.calls;
    },
  };
  return built;
}

describe("createCommandRegistry", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs a single-key command and prevents the default", () => {
    const registry = createCommandRegistry({ isMac: true });
    const edit = command("edit", ["e"]);
    registry.register([edit]);

    const event = keydown("e");
    registry.handleKeyDown(event);

    expect(edit.calls).toBe(1);
    expect(event.prevented).toBe(true);
  });

  it("completes a two-key chord and forgets the prefix after the timeout", () => {
    const registry = createCommandRegistry({
      isMac: true,
      chordTimeoutMs: 500,
    });
    const home = command("home", ["g h"]);
    registry.register([home]);

    registry.handleKeyDown(keydown("g"));
    registry.handleKeyDown(keydown("h"));
    expect(home.calls).toBe(1);

    registry.handleKeyDown(keydown("g"));
    vi.advanceTimersByTime(600);
    registry.handleKeyDown(keydown("h"));
    expect(home.calls).toBe(1);
  });

  it("lets a key stand on its own when the pending prefix leads nowhere", () => {
    const registry = createCommandRegistry({ isMac: true });
    const home = command("home", ["g h"]);
    const edit = command("edit", ["e"]);
    registry.register([home, edit]);

    registry.handleKeyDown(keydown("g"));
    registry.handleKeyDown(keydown("e"));

    expect(home.calls).toBe(0);
    expect(edit.calls).toBe(1);
  });

  it("does not fire bare keys while the user is typing, but does fire `whileTyping` chords", () => {
    const registry = createCommandRegistry({ isMac: true });
    const edit = command("edit", ["e"]);
    const palette = command("palette", ["mod+k"], { whileTyping: true });
    registry.register([edit, palette]);
    const input: Target = { tagName: "INPUT", type: "text" };

    registry.handleKeyDown(keydown("e", { target: input }));
    registry.handleKeyDown(keydown("k", { metaKey: true, target: input }));

    expect(edit.calls).toBe(0);
    expect(palette.calls).toBe(1);
  });

  it("ignores composing and already-handled events", () => {
    const registry = createCommandRegistry({ isMac: true });
    const edit = command("edit", ["e"]);
    registry.register([edit]);

    registry.handleKeyDown(keydown("e", { isComposing: true }));
    registry.handleKeyDown(keydown("e", { defaultPrevented: true }));

    expect(edit.calls).toBe(0);
  });

  it("leaves Enter / Space to buttons and links", () => {
    const registry = createCommandRegistry({ isMac: true });
    const rename = command("rename", ["enter"]);
    registry.register([rename]);

    registry.handleKeyDown(keydown("Enter", { target: { tagName: "BUTTON" } }));
    expect(rename.calls).toBe(0);

    registry.handleKeyDown(keydown("Enter", { target: { tagName: "LI" } }));
    expect(rename.calls).toBe(1);
  });

  it("gives the higher priority, then the later registration, the binding", () => {
    const registry = createCommandRegistry({ isMac: true });
    const first = command("first", ["x"]);
    const second = command("second", ["x"]);
    const high = command("high", ["x"]);
    registry.register([first]);
    const unregisterSecond = registry.register([second]);

    registry.handleKeyDown(keydown("x"));
    expect(second.calls).toBe(1);
    expect(first.calls).toBe(0);

    const unregisterHigh = registry.register([high], -1);
    registry.handleKeyDown(keydown("x"));
    expect(second.calls).toBe(2);
    expect(high.calls).toBe(0);
    unregisterHigh();

    registry.register([high], 1);
    registry.handleKeyDown(keydown("x"));
    expect(high.calls).toBe(1);

    unregisterSecond();
    expect(registry.list().map((c) => c.id)).toEqual(["high", "first"]);
  });

  it("lists visible commands once per id and notifies subscribers", () => {
    const registry = createCommandRegistry({ isMac: true });
    const notifications = vi.fn();
    registry.subscribe(notifications);

    const unregister = registry.register([
      command("nav", ["g h"]),
      command("next", ["j"], { hidden: true }),
    ]);
    registry.register([command("nav", ["g h"])]);

    expect(registry.list().map((c) => c.id)).toEqual(["nav"]);
    expect(registry.find("next")).toBeUndefined();
    expect(notifications).toHaveBeenCalledTimes(2);

    unregister();
    expect(notifications).toHaveBeenCalledTimes(3);
    expect(registry.list()).toHaveLength(1);
  });

  it("resets a pending chord when registrations change", () => {
    const registry = createCommandRegistry({ isMac: true });
    const home = command("home", ["g h"]);
    registry.register([home]);

    registry.handleKeyDown(keydown("g"));
    registry.register([command("other", ["z"])]);
    registry.handleKeyDown(keydown("h"));

    expect(home.calls).toBe(0);
  });
});

describe("isTypingTarget / isActivationTarget", () => {
  it("classifies form controls by what Enter / typing means to them", () => {
    expect(isTypingTarget({ tagName: "INPUT", type: "text" })).toBe(true);
    expect(isTypingTarget({ tagName: "INPUT" })).toBe(true);
    expect(isTypingTarget({ tagName: "TEXTAREA" })).toBe(true);
    expect(isTypingTarget({ tagName: "DIV", isContentEditable: true })).toBe(
      true,
    );
    expect(isTypingTarget({ tagName: "INPUT", type: "checkbox" })).toBe(false);
    expect(isTypingTarget({ tagName: "BUTTON" })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);

    expect(isActivationTarget({ tagName: "BUTTON" })).toBe(true);
    expect(isActivationTarget({ tagName: "A", href: "/x" })).toBe(true);
    expect(isActivationTarget({ tagName: "A" })).toBe(false);
    expect(isActivationTarget({ tagName: "INPUT", type: "checkbox" })).toBe(
      true,
    );
    expect(isActivationTarget({ tagName: "INPUT", type: "text" })).toBe(false);
    expect(isActivationTarget({ tagName: "LI" })).toBe(false);
  });
});

import {
  type KeyEventLike,
  type KeySequence,
  matchSequence,
  parseChord,
  tokenFromEvent,
} from "./chord";

/**
 * One thing the user can do from anywhere, addressable by keyboard and
 * by the command palette. Components register the commands that make
 * sense for their state (a selected row registers "rename"; the list
 * registers "next row"), so the registry is context-aware by
 * construction — the palette shows exactly what the keyboard accepts.
 */
export type Command = Readonly<{
  /** Stable identity, e.g. `todo.rename`. */
  id: string;
  label: string;
  /** Palette heading the command is listed under. */
  group: string;
  /** Chord specs (see `chord.ts`); several are aliases for the same command. */
  keys?: readonly string[];
  /** Keyboard only: keeps navigation keys like `j` / `k` out of the palette. */
  hidden?: boolean;
  /**
   * Fire even while a text field has focus. Only sensible for modifier
   * chords (⌘K); a bare letter would hijack typing.
   */
  whileTyping?: boolean;
  run: () => void;
}>;

/** The subset of a DOM `KeyboardEvent` the registry reads. */
export type KeyDownEventLike = KeyEventLike &
  Readonly<{
    target: unknown;
    defaultPrevented: boolean;
    isComposing: boolean;
    preventDefault: () => void;
  }>;

export type CommandRegistryOptions = Readonly<{
  isMac: boolean;
  /** How long a chord prefix (`g`) waits for its second key. */
  chordTimeoutMs?: number;
}>;

export type CommandRegistry = Readonly<{
  isMac: boolean;
  /**
   * Adds commands; returns the function that removes them again. When
   * two registrations bind the same keys, the higher `priority` wins,
   * then the later registration.
   */
  register: (commands: readonly Command[], priority?: number) => () => void;
  /** The `keydown` listener. Pure over its argument apart from `preventDefault`. */
  handleKeyDown: (event: KeyDownEventLike) => void;
  /** Palette-visible commands in precedence order, one per id. */
  list: () => readonly Command[];
  find: (id: string) => Command | undefined;
  subscribe: (listener: () => void) => () => void;
  /** Drops a half-typed chord. */
  reset: () => void;
}>;

const DEFAULT_CHORD_TIMEOUT_MS = 1_000;

type Registration = Readonly<{
  order: number;
  priority: number;
  commands: readonly Command[];
}>;

type Binding = Readonly<{
  sequence: KeySequence;
  value: Command;
}>;

export function createCommandRegistry(
  options: CommandRegistryOptions,
): CommandRegistry {
  const platform = { isMac: options.isMac };
  const chordTimeoutMs = options.chordTimeoutMs ?? DEFAULT_CHORD_TIMEOUT_MS;

  const registrations = new Set<Registration>();
  const listeners = new Set<() => void>();
  let order = 0;
  let bindings: readonly Binding[] = [];
  let visible: readonly Command[] = [];
  let pending: KeySequence = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearPending = (): void => {
    pending = [];
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const rebuild = (): void => {
    const ordered = [...registrations].sort(
      (a, b) => b.priority - a.priority || b.order - a.order,
    );
    const nextBindings: Binding[] = [];
    const seen = new Set<string>();
    const nextVisible: Command[] = [];
    for (const registration of ordered) {
      for (const command of registration.commands) {
        for (const spec of command.keys ?? []) {
          nextBindings.push({ sequence: parseChord(spec), value: command });
        }
        if (seen.has(command.id)) continue;
        seen.add(command.id);
        if (command.hidden !== true) nextVisible.push(command);
      }
    }
    bindings = nextBindings;
    visible = nextVisible;
    clearPending();
    for (const listener of listeners) listener();
  };

  const candidatesFor = (event: KeyDownEventLike): readonly Binding[] => {
    const typing = isTypingTarget(event.target);
    return typing
      ? bindings.filter((binding) => binding.value.whileTyping === true)
      : bindings;
  };

  return {
    isMac: platform.isMac,
    register: (commands, priority = 0) => {
      order += 1;
      const registration: Registration = { order, priority, commands };
      registrations.add(registration);
      rebuild();
      return () => {
        if (registrations.delete(registration)) rebuild();
      };
    },
    handleKeyDown: (event) => {
      if (event.defaultPrevented || event.isComposing) return;
      const token = tokenFromEvent(event, platform);
      if (token === null) return;
      // Enter / Space on a button or link is the element's own activation;
      // a shortcut firing as well would double up the action.
      if (
        (token.key === "enter" || token.key === "space") &&
        isActivationTarget(event.target)
      ) {
        return;
      }

      const candidates = candidatesFor(event);
      let pressed: KeySequence = [...pending, token];
      let result = matchSequence(pressed, candidates);
      if (result.kind === "none" && pending.length > 0) {
        // The prefix went nowhere; let the key stand on its own.
        clearPending();
        pressed = [token];
        result = matchSequence(pressed, candidates);
      }

      switch (result.kind) {
        case "match":
          clearPending();
          event.preventDefault();
          result.value.run();
          return;
        case "prefix":
          clearPending();
          pending = pressed;
          timer = setTimeout(clearPending, chordTimeoutMs);
          event.preventDefault();
          return;
        case "none":
          return;
      }
    },
    list: () => visible,
    find: (id) => visible.find((command) => command.id === id),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset: clearPending,
  };
}

type ElementLike = Readonly<{
  tagName?: unknown;
  type?: unknown;
  isContentEditable?: unknown;
  href?: unknown;
}>;

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function asElement(target: unknown): ElementLike | null {
  return typeof target === "object" && target !== null
    ? (target as ElementLike)
    : null;
}

function tagOf(element: ElementLike): string {
  return typeof element.tagName === "string"
    ? element.tagName.toUpperCase()
    : "";
}

function inputType(element: ElementLike): string {
  return typeof element.type === "string" ? element.type.toLowerCase() : "text";
}

/** Whether key presses on `target` are the user typing text. */
export function isTypingTarget(target: unknown): boolean {
  const element = asElement(target);
  if (element === null) return false;
  if (element.isContentEditable === true) return true;
  const tag = tagOf(element);
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") return !NON_TEXT_INPUT_TYPES.has(inputType(element));
  return false;
}

/** Whether Enter / Space on `target` already activates it. */
export function isActivationTarget(target: unknown): boolean {
  const element = asElement(target);
  if (element === null) return false;
  const tag = tagOf(element);
  if (tag === "BUTTON" || tag === "SUMMARY") return true;
  if (tag === "A") return typeof element.href === "string";
  if (tag === "INPUT") return NON_TEXT_INPUT_TYPES.has(inputType(element));
  return false;
}

// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createThemeStore,
  type ResolvedTheme,
  THEME_COLOR,
  THEME_STORAGE_KEY,
  type ThemeEnvironment,
  type ThemePreference,
} from "../theme";

type FakeEnv = ThemeEnvironment & {
  applied: ResolvedTheme[];
  stored: string | null;
  dark: boolean;
  emitSystemChange(): void;
};

function fakeEnv(init: { stored?: string | null; dark?: boolean } = {}) {
  const systemListeners = new Set<() => void>();
  const env: FakeEnv = {
    applied: [],
    stored: init.stored ?? null,
    dark: init.dark ?? false,
    readPreference: () => env.stored,
    writePreference: (preference: ThemePreference) => {
      env.stored = preference;
    },
    systemPrefersDark: () => env.dark,
    onSystemChange: (listener) => {
      systemListeners.add(listener);
      return () => systemListeners.delete(listener);
    },
    apply: (theme) => {
      env.applied.push(theme);
    },
    emitSystemChange: () => {
      for (const listener of systemListeners) listener();
    },
  };
  return env;
}

describe("createThemeStore", () => {
  it("applies the stored preference on creation", () => {
    const env = fakeEnv({ stored: "dark" });
    const store = createThemeStore(env);
    expect(store.get()).toEqual({ preference: "dark", resolved: "dark" });
    expect(env.applied).toEqual(["dark"]);
  });

  it("falls back to the system setting for an unknown stored value", () => {
    const env = fakeEnv({ stored: "purple", dark: true });
    expect(createThemeStore(env).get()).toEqual({
      preference: "system",
      resolved: "dark",
    });
  });

  it("persists and applies a new preference", () => {
    const env = fakeEnv();
    const store = createThemeStore(env);
    const listener = vi.fn();
    store.subscribe(listener);

    store.set("dark");

    expect(env.stored).toBe("dark");
    expect(env.applied).toEqual(["light", "dark"]);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("follows OS changes only while the preference is system", () => {
    const env = fakeEnv();
    const store = createThemeStore(env);
    const stop = store.start();

    env.dark = true;
    env.emitSystemChange();
    expect(store.get().resolved).toBe("dark");

    store.set("light");
    env.dark = false;
    env.emitSystemChange();
    expect(store.get().resolved).toBe("light");
    expect(env.applied).toEqual(["light", "dark", "light"]);

    stop();
    store.set("system");
    env.dark = true;
    env.emitSystemChange();
    expect(store.get().resolved).toBe("light");
  });
});

/**
 * The inline script in `index.html` must agree with the store: same
 * storage key, same values, same fallback. It is extracted from the real
 * file and run against jsdom.
 */
describe("index.html theme script", () => {
  const html = readFileSync(resolve(__dirname, "../../../index.html"), "utf8");
  const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1];
  if (script === undefined) throw new Error("inline theme script not found");
  const run = new Function(script);

  afterEach(() => {
    localStorage.clear();
    delete document.documentElement.dataset.theme;
    vi.unstubAllGlobals();
  });

  const stubSystem = (dark: boolean) =>
    vi.stubGlobal("matchMedia", () => ({ matches: dark }));

  it("uses the stored preference", () => {
    stubSystem(true);
    localStorage.setItem(THEME_STORAGE_KEY, "light");
    run();
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("resolves system (or nothing stored) from prefers-color-scheme", () => {
    stubSystem(true);
    localStorage.setItem(THEME_STORAGE_KEY, "system");
    run();
    expect(document.documentElement.dataset.theme).toBe("dark");

    localStorage.removeItem(THEME_STORAGE_KEY);
    stubSystem(false);
    run();
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("carries the light theme-color the store also uses", () => {
    expect(html).toContain(
      `<meta name="theme-color" content="${THEME_COLOR.light}" />`,
    );
  });
});

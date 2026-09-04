import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

/**
 * Mirrored by the inline script in `index.html`, which applies the theme
 * before the bundle arrives. Change one, change both — a test runs that
 * script against these constants.
 */
export const THEME_STORAGE_KEY = "spa-template:theme";

export type ThemePreference = "light" | "dark" | "system";
export type ResolvedTheme = "light" | "dark";

export const THEME_PREFERENCES: readonly ThemePreference[] = [
  "light",
  "dark",
  "system",
];

/** The browser-tab colour of each palette (`--color-bg-page`). */
export const THEME_COLOR: Record<ResolvedTheme, string> = {
  light: "#fcfcfc",
  dark: "#161616",
};

export type ThemeState = Readonly<{
  preference: ThemePreference;
  resolved: ResolvedTheme;
}>;

export type ThemeStore = Readonly<{
  get(): ThemeState;
  subscribe(listener: () => void): () => void;
  set(preference: ThemePreference): void;
  /** Follows OS changes while the preference is `system`; returns the stop. */
  start(): () => void;
}>;

/** What the store reads and writes; the DOM in the app, fakes in tests. */
export type ThemeEnvironment = Readonly<{
  readPreference(): string | null;
  writePreference(preference: ThemePreference): void;
  systemPrefersDark(): boolean;
  onSystemChange(listener: () => void): () => void;
  apply(theme: ResolvedTheme): void;
}>;

export function isThemePreference(value: unknown): value is ThemePreference {
  return (THEME_PREFERENCES as readonly unknown[]).includes(value);
}

export function createThemeStore(env: ThemeEnvironment): ThemeStore {
  const stored = env.readPreference();
  const resolve = (preference: ThemePreference): ResolvedTheme =>
    preference === "system"
      ? env.systemPrefersDark()
        ? "dark"
        : "light"
      : preference;

  const initial: ThemePreference = isThemePreference(stored)
    ? stored
    : "system";
  let state: ThemeState = { preference: initial, resolved: resolve(initial) };
  const listeners = new Set<() => void>();
  env.apply(state.resolved);

  const update = (preference: ThemePreference): void => {
    const next: ThemeState = { preference, resolved: resolve(preference) };
    if (
      next.preference === state.preference &&
      next.resolved === state.resolved
    ) {
      return;
    }
    state = next;
    env.apply(next.resolved);
    for (const listener of listeners) listener();
  };

  return {
    get: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set: (preference) => {
      env.writePreference(preference);
      update(preference);
    },
    start: () =>
      env.onSystemChange(() => {
        if (state.preference === "system") update("system");
      }),
  };
}

const DARK_QUERY = "(prefers-color-scheme: dark)";

export function browserThemeEnvironment(): ThemeEnvironment {
  const query =
    typeof matchMedia === "function" ? matchMedia(DARK_QUERY) : null;
  return {
    readPreference: () => {
      try {
        return localStorage.getItem(THEME_STORAGE_KEY);
      } catch {
        return null;
      }
    },
    writePreference: (preference) => {
      try {
        localStorage.setItem(THEME_STORAGE_KEY, preference);
      } catch {
        // Private mode or a full quota: the theme still applies this session.
      }
    },
    systemPrefersDark: () => query?.matches ?? false,
    onSystemChange: (listener) => {
      query?.addEventListener("change", listener);
      return () => query?.removeEventListener("change", listener);
    },
    apply: (theme) => {
      document.documentElement.dataset.theme = theme;
      document
        .querySelector('meta[name="theme-color"]')
        ?.setAttribute("content", THEME_COLOR[theme]);
    },
  };
}

const ThemeContext = createContext<ThemeStore | null>(null);

export function ThemeProvider({
  store: provided,
  children,
}: {
  store?: ThemeStore;
  children: ReactNode;
}) {
  const [store] = useState(
    () => provided ?? createThemeStore(browserThemeEnvironment()),
  );
  useEffect(() => store.start(), [store]);
  return (
    <ThemeContext.Provider value={store}>{children}</ThemeContext.Provider>
  );
}

export function useThemeStore(): ThemeStore {
  const store = useContext(ThemeContext);
  if (store === null) {
    throw new Error("useThemeStore() called outside <ThemeProvider>");
  }
  return store;
}

export function useTheme(): ThemeState {
  const store = useThemeStore();
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

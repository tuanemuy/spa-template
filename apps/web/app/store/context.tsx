import { createContext, type ReactNode, useContext } from "react";
import type { AppRuntime } from "./runtime";

const RuntimeContext = createContext<AppRuntime | null>(null);

/**
 * `null` while the page has no session hint: the public routes (`/`,
 * `/login`, `/workspaces`, `/invite/*`) render without a workspace
 * database; everything under `_authed` may assume one.
 */
export function RuntimeProvider({
  value,
  children,
}: {
  value: AppRuntime | null;
  children: ReactNode;
}) {
  return (
    <RuntimeContext.Provider value={value}>{children}</RuntimeContext.Provider>
  );
}

export function useOptionalRuntime(): AppRuntime | null {
  return useContext(RuntimeContext);
}

export function useRuntime(): AppRuntime {
  const runtime = useContext(RuntimeContext);
  if (runtime === null) {
    throw new Error("useRuntime() called without a runtime (no session)");
  }
  return runtime;
}

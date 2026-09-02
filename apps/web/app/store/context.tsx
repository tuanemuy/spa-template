import { createContext, type ReactNode, useContext } from "react";
import type { AppRuntime } from "./runtime";

const RuntimeContext = createContext<AppRuntime | null>(null);

export function RuntimeProvider({
  value,
  children,
}: {
  value: AppRuntime;
  children: ReactNode;
}) {
  return (
    <RuntimeContext.Provider value={value}>{children}</RuntimeContext.Provider>
  );
}

export function useRuntime(): AppRuntime {
  const runtime = useContext(RuntimeContext);
  if (runtime === null) {
    throw new Error("useRuntime() called outside <RuntimeProvider>");
  }
  return runtime;
}

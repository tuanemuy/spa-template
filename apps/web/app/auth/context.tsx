import { createContext, type ReactNode, useContext } from "react";
import type { SessionHint } from "./sessionHint";

const SessionContext = createContext<SessionHint | null>(null);

/** The hint the page booted with; fixed for the page's lifetime (a change reloads). */
export function SessionProvider({
  value,
  children,
}: {
  value: SessionHint | null;
  children: ReactNode;
}) {
  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

export function useSessionHint(): SessionHint | null {
  return useContext(SessionContext);
}

/** For components under `_authed`, where the route guard guarantees a hint. */
export function useRequiredSession(): SessionHint {
  const session = useContext(SessionContext);
  if (session === null) {
    throw new Error("useRequiredSession() rendered without a session hint");
  }
  return session;
}

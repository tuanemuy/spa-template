import type { SessionHint } from "./auth/sessionHint";

/** What every route's `beforeLoad` can read without touching the DOM. */
export type RouterContext = Readonly<{
  session: SessionHint | null;
}>;

import { type TabChannel, type TabMessage, tabMessageSchema } from "./ports";

function channelName(workspaceId: string): string {
  return `spa-template:${workspaceId}:tabs`;
}

/**
 * `TabChannel` over `BroadcastChannel`. Same-origin tabs (and workers) on
 * the same channel name receive every `postMessage`; the sender does not.
 * Incoming payloads are validated before they reach any handler.
 */
export function createBroadcastTabChannel(workspaceId: string): TabChannel {
  if (typeof BroadcastChannel === "undefined") return NoopTabChannel;

  const channel = new BroadcastChannel(channelName(workspaceId));
  const handlers = new Set<(message: TabMessage) => void>();

  channel.onmessage = (event: MessageEvent<unknown>) => {
    const parsed = tabMessageSchema.safeParse(event.data);
    if (!parsed.success) return;
    for (const handler of handlers) handler(parsed.data);
  };

  return {
    post: (message) => channel.postMessage(message),
    subscribe: (handler) => {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    close: () => {
      handlers.clear();
      channel.close();
    },
  };
}

/** Single-tab fallback for runtimes without `BroadcastChannel`. */
export const NoopTabChannel: TabChannel = {
  post: () => {},
  subscribe: () => () => {},
  close: () => {},
};

import type { ReplicaContainer } from "../di/types";
import {
  defaultEventDecoderRegistry,
  type EventDecoderRegistry,
} from "../events/registry";
import { foldPending, rebaseAggregate } from "./applyRemoteChange";
import type { SyncChange } from "./change";
import type { SyncGateway } from "./gateway";
import { PULL_DEFAULT_LIMIT } from "./wire";

export type BootstrapOutcome =
  | { readonly kind: "done"; readonly cursor: number }
  | { readonly kind: "unreachable"; readonly cause: unknown }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "forbidden" }
  | { readonly kind: "outdated" };

export type BootstrapOptions = Readonly<{
  pageSize?: number;
  decoderRegistry?: EventDecoderRegistry;
}>;

export type BootstrapDeps = Pick<
  ReplicaContainer,
  "replicaUnitOfWorkProvider" | "clock" | "logger"
>;

/**
 * Initial (or re-)synchronisation of a replica: pull the server's full
 * snapshot, then in one transaction drop every local row, write the
 * snapshot, rebuild the aggregates that only exist in the local outbox
 * from their pending events, and set the cursor.
 *
 * Nothing local is touched until every page has arrived, so a failure
 * mid-pull leaves `todos` and the cursor exactly as they were. The outbox
 * is never cleared here — unsynced edits survive a bootstrap and are
 * replayed on top of the snapshot.
 */
export async function bootstrap(
  container: BootstrapDeps,
  gateway: SyncGateway,
  options: BootstrapOptions = {},
): Promise<BootstrapOutcome> {
  const limit = options.pageSize ?? PULL_DEFAULT_LIMIT;
  const registry = options.decoderRegistry ?? defaultEventDecoderRegistry;

  const changes: SyncChange[] = [];
  let since = 0;
  let cursor = 0;
  while (true) {
    const page = await gateway.pull({ since, limit });
    switch (page.kind) {
      case "unreachable":
        return { kind: "unreachable", cause: page.cause };
      case "unauthorized":
      case "forbidden":
      case "outdated":
        return { kind: page.kind };
      case "gone":
        // A full pull starts from 0 and cannot predate anything; treat a
        // server that says otherwise as unreachable so the caller retries.
        return {
          kind: "unreachable",
          cause: new Error("Server answered 410 to a full pull"),
        };
      case "ok":
        break;
    }
    changes.push(...page.changes);
    cursor = page.cursor;
    if (!page.hasMore) break;
    since = page.cursor;
  }

  await container.replicaUnitOfWorkProvider.run(async (ctx) => {
    await ctx.clearStates();
    const seen = new Set<string>();
    for (const change of changes) {
      await rebaseAggregate(ctx, change, registry, container);
      seen.add(change.aggregateId);
    }
    // Aggregates the server does not know yet (a `created` still in the
    // outbox) — or knew and has since pruned — are rebuilt from their
    // pending events alone. An aggregate whose pending rows cannot stand
    // on their own (no `created` at the head) yields nothing, and its
    // rows will be answered by the server when they are pushed.
    for (const aggregateId of await ctx.pendingAggregateIds()) {
      if (seen.has(aggregateId)) continue;
      const state = foldPending(
        null,
        await ctx.pendingEvents(aggregateId),
        registry,
        container.logger,
      );
      if (state !== null) await ctx.replaceState(state, null);
    }
    await ctx.setCursor(cursor);
  });

  return { kind: "done", cursor };
}

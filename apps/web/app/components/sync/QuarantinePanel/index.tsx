import type { QuarantinedAggregate } from "@repo/core/application/ports/outboxRepository";
import { memo, useId } from "react";
import { useRuntime } from "@/store/context";
import { useTodo } from "@/store/todoQueries";
import { useSyncStatus } from "@/sync/useSyncStatus";

const EVENT_LABEL: Record<string, string> = {
  "todo.created": "作成",
  "todo.statusChanged": "状態変更",
  "todo.renamed": "名前変更",
  "todo.deleted": "削除",
};

const QuarantinedRow = memo(function QuarantinedRow({
  group,
}: {
  group: QuarantinedAggregate;
}) {
  const { sync, todos } = useRuntime();
  const todo = useTodo(todos.collection, group.aggregateId);
  const reason =
    group.entries.find((entry) => entry.lastError !== null)?.lastError ??
    "同期サーバーに拒否されました";

  return (
    <li>
      <strong>{todo?.title ?? "削除済みの Todo"}</strong>
      <span>
        {" "}
        （
        {group.entries
          .map((entry) => EVENT_LABEL[entry.type] ?? entry.type)
          .join(" → ")}
        ）
      </span>
      <p>{reason}</p>
      <button
        type="button"
        onClick={() => void sync.requeueQuarantined(group.aggregateId)}
      >
        再試行
      </button>
      <button
        type="button"
        onClick={() => void sync.discardQuarantined(group.aggregateId)}
      >
        破棄
      </button>
    </li>
  );
});

/**
 * Changes the relay gave up on, one entry per aggregate. Retrying puts
 * the aggregate's events back in the queue in their original order;
 * discarding drops them and leaves the local row as it is until the
 * server's snapshot next arrives.
 */
export function QuarantinePanel() {
  const { sync } = useRuntime();
  const { quarantined } = useSyncStatus(sync.status);
  const headingId = useId();

  if (quarantined.length === 0) return null;

  return (
    <section aria-labelledby={headingId}>
      <h2 id={headingId}>同期できなかった変更</h2>
      <ul>
        {quarantined.map((group) => (
          <QuarantinedRow key={group.aggregateId} group={group} />
        ))}
      </ul>
    </section>
  );
}

import { Command } from "cmdk";
import { Dialog } from "radix-ui";
import { useRef, useState } from "react";
import { useCommandList, useCommands } from "@/commands/context";
import type { Command as AppCommand } from "@/commands/registry";
import { createTodoSchema } from "@/components/todo/schema";
import { Kbd } from "@/components/ui/Kbd";
import { useRuntime } from "@/store/context";
import { useTodoSummaries } from "@/store/todoQueries";
import { usePalette } from "../context";
import { searchLabels, searchTitles } from "../search";

const TODO_RESULT_LIMIT = 10;

type Props = {
  /** A todo was picked: show it (navigate to the list, select the row). */
  onOpenTodo: (id: string) => void;
  /** The query itself was picked as a new todo's title (already validated). */
  onCreateTodo: (title: string) => void;
};

/**
 * ⌘K. One search box over everything reachable right now: the commands
 * currently registered (so it is context-aware — a selected row adds
 * its rename / toggle / delete), the todos in the local collection, and
 * "create this" for a query that matches nothing. Nothing here touches
 * the network; results are instant because the data is already here.
 *
 * The chosen action runs from `onCloseAutoFocus`, i.e. once the dialog
 * is gone: running it earlier would have the still-mounted focus trap
 * pull focus back from whatever the action focused (an inline editor).
 */
export function CommandPalette({ onOpenTodo, onCreateTodo }: Props) {
  const palette = usePalette();
  const chosen = useRef<(() => void) | null>(null);

  useCommands([
    {
      id: "palette.toggle",
      label: "コマンドパレット",
      group: "表示",
      keys: ["mod+k", "?"],
      whileTyping: true,
      hidden: true,
      run: palette.toggle,
    },
  ]);

  const choose = (action: () => void): void => {
    chosen.current = action;
    palette.close();
  };

  return (
    <Dialog.Root
      open={palette.isOpen}
      onOpenChange={(open) => (open ? palette.open() : palette.close())}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-neutral-900/30 motion-safe:data-[state=open]:animate-fade-in motion-safe:data-[state=closed]:animate-fade-out" />
        <Dialog.Content
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            const action = chosen.current;
            if (action === null) return;
            chosen.current = null;
            event.preventDefault();
            action();
          }}
          className="fixed inset-x-0 top-[18vh] z-50 mx-auto w-[min(40rem,calc(100vw-2rem))] overflow-hidden rounded-lg border border-neutral-200 bg-bg-card shadow-lg motion-safe:data-[state=open]:animate-pop-in motion-safe:data-[state=closed]:animate-fade-out"
        >
          <Dialog.Title className="sr-only">コマンドパレット</Dialog.Title>
          <PaletteBody
            onChoose={choose}
            onOpenTodo={onOpenTodo}
            onCreateTodo={onCreateTodo}
          />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

type BodyProps = Props & { onChoose: (action: () => void) => void };

// Mounted only while the dialog is open, so the live query over the
// whole collection is subscribed only then.
function PaletteBody({ onChoose, onOpenTodo, onCreateTodo }: BodyProps) {
  const { todos } = useRuntime();
  const commands = useCommandList();
  const { data: summaries } = useTodoSummaries(todos.collection);
  const [query, setQuery] = useState("");

  const groups = groupCommands(searchLabels(commands, query));
  const matchedTodos = searchTitles(summaries, query, TODO_RESULT_LIMIT);
  const creatable = createTodoSchema.safeParse({ title: query });

  return (
    <Command label="コマンドパレット" shouldFilter={false} loop>
      <Command.Input
        value={query}
        onValueChange={setQuery}
        placeholder="コマンドや Todo を検索…"
        className="w-full border-neutral-200 border-b bg-transparent px-4 py-3 text-base outline-none placeholder:text-neutral-400"
      />
      <Command.List className="max-h-[50vh] overflow-y-auto p-2">
        <Command.Empty className="px-3 py-6 text-center text-neutral-500 text-sm">
          該当なし
        </Command.Empty>
        {groups.map(([group, items]) => (
          <Command.Group
            key={group}
            heading={group}
            className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-neutral-500 [&_[cmdk-group-heading]]:text-xs"
          >
            {items.map((command) => (
              <PaletteItem
                key={command.id}
                value={`command:${command.id}`}
                onSelect={() => onChoose(command.run)}
                hint={command.keys?.[0]}
              >
                {command.label}
              </PaletteItem>
            ))}
          </Command.Group>
        ))}
        {matchedTodos.length > 0 ? (
          <Command.Group
            heading="Todo を開く"
            className="[&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-neutral-500 [&_[cmdk-group-heading]]:text-xs"
          >
            {matchedTodos.map((todo) => (
              <PaletteItem
                key={todo.id}
                value={`todo:${todo.id}`}
                onSelect={() => onChoose(() => onOpenTodo(todo.id))}
              >
                <span
                  className={
                    todo.status === "completed" ? "line-through" : undefined
                  }
                >
                  {todo.title}
                </span>
              </PaletteItem>
            ))}
          </Command.Group>
        ) : null}
        {creatable.success ? (
          <Command.Group heading="作成">
            <PaletteItem
              value="create"
              onSelect={() =>
                onChoose(() => onCreateTodo(creatable.data.title))
              }
            >
              「{creatable.data.title}」を Todo として作成
            </PaletteItem>
          </Command.Group>
        ) : null}
      </Command.List>
    </Command>
  );
}

function PaletteItem({
  value,
  onSelect,
  hint,
  children,
}: {
  value: string;
  onSelect: () => void;
  hint?: string | undefined;
  children: React.ReactNode;
}) {
  return (
    <Command.Item
      value={value}
      onSelect={onSelect}
      className="flex cursor-default items-center justify-between gap-4 rounded-md px-3 py-2 text-sm data-[selected=true]:bg-primary-lighter data-[selected=true]:text-primary-darker"
    >
      <span className="truncate">{children}</span>
      {hint !== undefined ? <Kbd chord={hint} /> : null}
    </Command.Item>
  );
}

function groupCommands(
  commands: readonly AppCommand[],
): readonly (readonly [string, readonly AppCommand[]])[] {
  const groups = new Map<string, AppCommand[]>();
  for (const command of commands) {
    const bucket = groups.get(command.group);
    if (bucket === undefined) groups.set(command.group, [command]);
    else bucket.push(command);
  }
  return [...groups.entries()];
}

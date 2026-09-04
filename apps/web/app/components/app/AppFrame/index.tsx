import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { CommandProvider, useCommands } from "@/commands/context";
import { CommandPalette } from "@/components/palette/CommandPalette";
import { PaletteProvider } from "@/components/palette/context";
import { useRuntime } from "@/store/context";
import { TodoListUiProvider, useTodoListUi } from "@/store/todoListUi";

/**
 * Everything that is the same on every route: the command registry and
 * its keyboard listener, the todo-list UI state (selection survives
 * navigation), the global navigation chords, and the palette.
 */
export function AppFrame({ children }: { children: ReactNode }) {
  return (
    <CommandProvider>
      <TodoListUiProvider>
        <PaletteProvider>
          <GlobalCommands />
          {children}
          <AppCommandPalette />
        </PaletteProvider>
      </TodoListUiProvider>
    </CommandProvider>
  );
}

// Two-letter chords navigate; one-letter chords act on the focused row.
function GlobalCommands() {
  const navigate = useNavigate();
  useCommands([
    {
      id: "nav.home",
      label: "ホームへ移動",
      group: "移動",
      keys: ["g h"],
      run: () => void navigate({ to: "/" }),
    },
    {
      id: "nav.todos",
      label: "Todo 一覧へ移動",
      group: "移動",
      keys: ["g t"],
      run: () => void navigate({ to: "/todo" }),
    },
    {
      id: "nav.about",
      label: "このテンプレについてへ移動",
      group: "移動",
      keys: ["g a"],
      run: () => void navigate({ to: "/todo/about" }),
    },
  ]);
  return null;
}

function AppCommandPalette() {
  const navigate = useNavigate();
  const ui = useTodoListUi();
  const { actions } = useRuntime();
  return (
    <CommandPalette
      onOpenTodo={(id) => {
        ui.select(id);
        void navigate({ to: "/todo" });
      }}
      onCreateTodo={(title) => {
        const { id } = actions.createTodo(title);
        ui.select(id);
        void navigate({ to: "/todo" });
      }}
    />
  );
}

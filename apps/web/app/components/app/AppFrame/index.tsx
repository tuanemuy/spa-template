import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { CommandProvider, useCommands } from "@/commands/context";
import { UpdatePrompt } from "@/components/app/UpdatePrompt";
import { CommandPalette } from "@/components/palette/CommandPalette";
import { PaletteProvider } from "@/components/palette/context";
import { useOptionalRuntime } from "@/store/context";
import {
  THEME_PREFERENCES,
  type ThemePreference,
  ThemeProvider,
  useTheme,
  useThemeStore,
} from "@/store/theme";
import { TodoListUiProvider, useTodoListUi } from "@/store/todoListUi";

/**
 * Everything that is the same on every route: the command registry and
 * its keyboard listener, the theme, the todo-list UI state (selection
 * survives navigation), the global navigation chords, the update prompt
 * and the palette. The palette searches the todo collection, so it is
 * only mounted once a workspace runtime exists.
 */
export function AppFrame({ children }: { children: ReactNode }) {
  return (
    <CommandProvider>
      <ThemeProvider>
        <TodoListUiProvider>
          <PaletteProvider>
            <GlobalCommands />
            <ThemeCommands />
            <UpdatePrompt />
            {children}
            <AppCommandPalette />
          </PaletteProvider>
        </TodoListUiProvider>
      </ThemeProvider>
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
      id: "nav.members",
      label: "メンバーへ移動",
      group: "移動",
      keys: ["g m"],
      run: () => void navigate({ to: "/todo/members" }),
    },
    {
      id: "nav.workspaces",
      label: "ワークスペースを切り替え",
      group: "移動",
      keys: ["g w"],
      run: () => void navigate({ to: "/workspaces", search: {} }),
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

const THEME_LABEL: Record<ThemePreference, string> = {
  light: "ライト",
  dark: "ダーク",
  system: "システムに合わせる",
};

// Palette-only: the current choice is marked so the list doubles as
// the indicator.
function ThemeCommands() {
  const store = useThemeStore();
  const { preference } = useTheme();
  useCommands(
    THEME_PREFERENCES.map((candidate) => ({
      id: `theme.${candidate}`,
      label: `テーマ: ${THEME_LABEL[candidate]}${
        candidate === preference ? "（現在）" : ""
      }`,
      group: "表示",
      run: () => store.set(candidate),
    })),
  );
  return null;
}

function AppCommandPalette() {
  const navigate = useNavigate();
  const ui = useTodoListUi();
  const runtime = useOptionalRuntime();
  if (runtime === null) return null;
  const { actions } = runtime;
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

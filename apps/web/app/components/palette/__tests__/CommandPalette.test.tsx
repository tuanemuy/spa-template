// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { deleteIndexedDb } from "@repo/core/adapters/indexeddb/client";
import type { Logger } from "@repo/core/application/ports/logger";
import { createTodo } from "@repo/core/application/todo/createTodo";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CommandProvider } from "@/commands/context";
import { createCommandRegistry } from "@/commands/registry";
import { TodoBoard } from "@/components/todo/TodoBoard";
import { RuntimeProvider } from "@/store/context";
import { type AppRuntime, bootstrapRuntime } from "@/store/runtime";
import {
  createTodoListUi,
  type TodoListUi,
  TodoListUiProvider,
} from "@/store/todoListUi";
import { NoopTabChannel } from "@/sync/broadcastTabChannel";
import { SingleTabLeaderLock } from "@/sync/webLocksLeaderLock";
import { CommandPalette } from "../CommandPalette";
import { PaletteProvider } from "../context";

const ID_A = "00000000-0000-7000-8000-00000000000a";
const ID_B = "00000000-0000-7000-8000-00000000000b";
const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

// jsdom has neither; cmdk measures its list with one and scrolls the
// selected item into view with the other.
beforeAll(() => {
  class ResizeObserverStub {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
  Object.defineProperty(globalThis, "ResizeObserver", {
    value: ResizeObserverStub,
    configurable: true,
  });
  Element.prototype.scrollIntoView = () => {};
});

const USER = "palette-user";
let sequence = 0;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  cleanup();
  for (const teardown of cleanups.splice(0)) await teardown();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function setup(): Promise<{
  runtime: AppRuntime;
  ui: TodoListUi;
  onOpenTodo: ReturnType<typeof vi.fn>;
  onCreateTodo: ReturnType<typeof vi.fn>;
}> {
  sequence += 1;
  const workspaceId = `palette-test-${Date.now()}-${sequence}`;
  const runtime = await bootstrapRuntime({
    userId: USER,
    workspaceId,
    logger: silentLogger,
    channel: NoopTabChannel,
    lock: SingleTabLeaderLock,
    visibility: () => "visible",
    pollIntervalMs: 60_000,
  });
  await runtime.todos.collection.preload();
  await createTodo({
    container: runtime.container,
    input: { id: ID_A, title: "alpha" },
  });
  await createTodo({
    container: runtime.container,
    input: { id: ID_B, title: "beta" },
  });
  await runtime.todos.refresh([ID_A, ID_B]);
  cleanups.push(async () => {
    await runtime.close();
    await deleteIndexedDb(USER, workspaceId);
  });

  const ui = createTodoListUi();
  const onOpenTodo = vi.fn();
  const onCreateTodo = vi.fn();
  render(
    <RuntimeProvider value={runtime}>
      <CommandProvider registry={createCommandRegistry({ isMac: false })}>
        <TodoListUiProvider ui={ui}>
          <PaletteProvider>
            <TodoBoard />
            <CommandPalette
              onOpenTodo={onOpenTodo}
              onCreateTodo={onCreateTodo}
            />
          </PaletteProvider>
        </TodoListUiProvider>
      </CommandProvider>
    </RuntimeProvider>,
  );
  await flush();
  return { runtime, ui, onOpenTodo, onCreateTodo };
}

const openPalette = (): HTMLElement => {
  fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
  return screen.getByRole("dialog");
};

const search = (text: string): void => {
  fireEvent.change(screen.getByPlaceholderText("コマンドや Todo を検索…"), {
    target: { value: text },
  });
};

describe("CommandPalette", () => {
  it("opens with mod+k, lists the registered commands and the local todos", async () => {
    await setup();
    expect(screen.queryByRole("dialog")).toBeNull();

    const dialog = openPalette();
    expect(within(dialog).getByText("新しい Todo")).toBeTruthy();
    expect(within(dialog).getByText("alpha")).toBeTruthy();
    expect(within(dialog).getByText("beta")).toBeTruthy();
    // Keyboard-only commands stay out of the palette.
    expect(within(dialog).queryByText("次の Todo を選択")).toBeNull();
    // Nothing is selected, so no row commands either.
    expect(within(dialog).queryByText("名前を変更")).toBeNull();

    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("searches the collection and opens the chosen todo once the dialog is gone", async () => {
    const { onOpenTodo } = await setup();
    const dialog = openPalette();

    search("alp");
    expect(within(dialog).getByText("alpha")).toBeTruthy();
    expect(within(dialog).queryByText("beta")).toBeNull();
    expect(within(dialog).getByText("「alp」を Todo として作成")).toBeTruthy();

    fireEvent.click(within(dialog).getByText("alpha"));
    await flush();

    expect(onOpenTodo).toHaveBeenCalledWith(ID_A);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("offers the selected row's commands and runs them after closing", async () => {
    const { ui } = await setup();
    act(() => ui.select(ID_B));

    const dialog = openPalette();
    search("名前");
    fireEvent.click(within(dialog).getByText("名前を変更"));
    await flush();

    expect(screen.queryByRole("dialog")).toBeNull();
    const field = screen.getByLabelText("タイトルを編集") as HTMLInputElement;
    expect(field.value).toBe("beta");
  });

  it("creates a todo from the query", async () => {
    const { onCreateTodo } = await setup();
    const dialog = openPalette();

    search("  gamma  ");
    expect(within(dialog).queryByText("alpha")).toBeNull();
    fireEvent.click(within(dialog).getByText("「gamma」を Todo として作成"));
    await flush();

    expect(onCreateTodo).toHaveBeenCalledWith("gamma");
  });
});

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
} from "@testing-library/react";
import { memo, type ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { CommandProvider } from "@/commands/context";
import { createCommandRegistry } from "@/commands/registry";
import { RuntimeProvider } from "@/store/context";
import { type AppRuntime, bootstrapRuntime } from "@/store/runtime";
import { createTodoListUi, TodoListUiProvider } from "@/store/todoListUi";
import { useTodo } from "@/store/todoQueries";
import { NoopTabChannel } from "@/sync/broadcastTabChannel";
import { SingleTabLeaderLock } from "@/sync/webLocksLeaderLock";
import { TodoBoard } from "../TodoBoard";

const ID_A = "00000000-0000-7000-8000-00000000000a";
const ID_B = "00000000-0000-7000-8000-00000000000b";
const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

const USER = "board-user";
let sequence = 0;
const cleanups: Array<() => Promise<void>> = [];

async function makeRuntime(): Promise<AppRuntime> {
  sequence += 1;
  const workspaceId = `board-test-${Date.now()}-${sequence}`;
  const runtime = await bootstrapRuntime({
    userId: USER,
    workspaceId,
    logger: silentLogger,
    channel: NoopTabChannel,
    lock: SingleTabLeaderLock,
    visibility: () => "visible",
    pollIntervalMs: 60_000,
  });
  const { container } = runtime;
  // The read model hydrated from an empty database; seed through the
  // usecase and pull the rows in the way another tab's commit would.
  await runtime.todos.collection.preload();
  await createTodo({ container, input: { id: ID_A, title: "alpha" } });
  await createTodo({ container, input: { id: ID_B, title: "beta" } });
  await runtime.todos.refresh([ID_A, ID_B]);
  cleanups.push(async () => {
    await runtime.close();
    await deleteIndexedDb(USER, workspaceId);
  });
  return runtime;
}

afterEach(async () => {
  cleanup();
  for (const teardown of cleanups.splice(0)) await teardown();
});

function Providers({
  runtime,
  children,
}: {
  runtime: AppRuntime;
  children: ReactNode;
}) {
  return (
    <RuntimeProvider value={runtime}>
      <CommandProvider registry={createCommandRegistry({ isMac: true })}>
        <TodoListUiProvider ui={createTodoListUi()}>
          {children}
        </TodoListUiProvider>
      </CommandProvider>
    </RuntimeProvider>
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function renderBoard(): Promise<AppRuntime> {
  const runtime = await makeRuntime();
  render(
    <Providers runtime={runtime}>
      <TodoBoard />
    </Providers>,
  );
  await flush();
  return runtime;
}

const press = (key: string, init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.body, { key, ...init });

const selectedRow = (): HTMLElement | null =>
  document.querySelector("li[data-selected]");

describe("TodoBoard", () => {
  it("hydrates from IndexedDB, toggles optimistically, and persists the toggle", async () => {
    const runtime = await renderBoard();

    expect(screen.getByText("Todos (2)")).toBeTruthy();
    const alpha = screen.getByLabelText("alpha") as HTMLInputElement;
    expect(alpha.checked).toBe(false);

    fireEvent.click(alpha);
    // Optimistic: reflected synchronously, before the IDB write settles.
    expect((screen.getByLabelText("alpha") as HTMLInputElement).checked).toBe(
      true,
    );

    await flush();
    const rows = await runtime.todos.collection.toArrayWhenReady();
    expect(rows.find((row) => row.id === ID_A)?.status).toBe("completed");

    const persisted = await runtime.container.todoReader.findAll();
    expect(persisted.find((todo) => todo.id === ID_A)?.status).toBe(
      "completed",
    );
    expect(persisted.find((todo) => todo.id === ID_B)?.status).toBe("active");
  });

  it("adds a todo through the form and the row survives a re-hydration", async () => {
    const runtime = await renderBoard();

    fireEvent.change(screen.getByLabelText(/タイトル/), {
      target: { value: "gamma" },
    });
    fireEvent.submit(
      screen
        .getByRole("button", { name: "追加" })
        .closest("form") as HTMLFormElement,
    );
    expect(screen.getByText("Todos (3)")).toBeTruthy();
    // The new row takes the keyboard selection.
    expect(selectedRow()?.textContent).toContain("gamma");
    await flush();

    const persisted = await runtime.container.todoReader.findAll();
    expect(persisted.map((t) => t.title).sort()).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
  });

  it("renames inline, optimistically, and persists the new title", async () => {
    const runtime = await renderBoard();

    fireEvent.click(screen.getByRole("button", { name: "alpha を編集" }));
    const field = screen.getByLabelText("タイトルを編集") as HTMLInputElement;
    expect(field.value).toBe("alpha");
    fireEvent.change(field, { target: { value: "alpha prime" } });
    fireEvent.submit(field.closest("form") as HTMLFormElement);

    // Optimistic: the label already shows the new title.
    expect(screen.getByLabelText("alpha prime")).toBeTruthy();
    await flush();

    const persisted = await runtime.container.todoReader.findAll();
    expect(persisted.find((t) => t.id === ID_A)?.title).toBe("alpha prime");
    const outbox = await runtime.container.outboxRepository.countUnprocessed();
    expect(outbox.pending).toBe(3);
  });

  it("deletes from the list owner, optimistically, and writes a tombstone", async () => {
    const runtime = await renderBoard();

    fireEvent.click(screen.getByRole("button", { name: "beta を削除" }));
    // Optimistic: gone before the IDB write settles.
    expect(screen.getByText("Todos (1)")).toBeTruthy();
    expect(screen.queryByLabelText("beta")).toBeNull();
    await flush();

    const persisted = await runtime.container.todoReader.findAll();
    expect(persisted.map((t) => t.id)).toEqual([ID_A]);
    expect(runtime.todos.collection.has(ID_B)).toBe(false);
  });

  it("toggling one row does not re-render the other rows", async () => {
    const runtime = await makeRuntime();
    const renders = new Map<string, number>();

    const Row = memo(function Row({ id }: { id: string }) {
      renders.set(id, (renders.get(id) ?? 0) + 1);
      const todo = useTodo(runtime.todos.collection, id);
      return <li>{todo?.status}</li>;
    });

    render(
      <Providers runtime={runtime}>
        <ul>
          <Row id={ID_A} />
          <Row id={ID_B} />
        </ul>
      </Providers>,
    );
    await flush();

    const before = new Map(renders);
    await act(async () => {
      await runtime.actions.setTodoStatus(ID_A, "completed").isPersisted
        .promise;
    });
    await flush();

    expect(renders.get(ID_A)).toBeGreaterThan(before.get(ID_A) ?? 0);
    expect(renders.get(ID_B)).toBe(before.get(ID_B));
  });

  describe("keyboard", () => {
    it("j / k move the selection and x toggles the selected row", async () => {
      const runtime = await renderBoard();
      expect(selectedRow()).toBeNull();

      press("j");
      expect(selectedRow()?.textContent).toContain("beta");
      press("j");
      expect(selectedRow()?.textContent).toContain("alpha");
      press("j");
      expect(selectedRow()?.textContent).toContain("alpha");
      press("k");
      expect(selectedRow()?.textContent).toContain("beta");

      press("x");
      expect((screen.getByLabelText("beta") as HTMLInputElement).checked).toBe(
        true,
      );
      await flush();
      const persisted = await runtime.container.todoReader.findAll();
      expect(persisted.find((t) => t.id === ID_B)?.status).toBe("completed");

      press("x");
      expect((screen.getByLabelText("beta") as HTMLInputElement).checked).toBe(
        false,
      );
      await flush();
    });

    it("e opens the inline editor for the selected row and Escape closes it", async () => {
      await renderBoard();

      press("e");
      expect(screen.queryByLabelText("タイトルを編集")).toBeNull();

      press("j");
      press("e");
      const field = screen.getByLabelText("タイトルを編集") as HTMLInputElement;
      expect(field.value).toBe("beta");

      // Letters typed into the editor are text, not shortcuts.
      fireEvent.keyDown(field, { key: "x" });
      expect((screen.getByLabelText("alpha") as HTMLInputElement).checked).toBe(
        false,
      );

      fireEvent.keyDown(field, { key: "Escape" });
      expect(screen.queryByLabelText("タイトルを編集")).toBeNull();
      expect(selectedRow()?.textContent).toContain("beta");
    });

    it("Backspace deletes the selected row and hands the selection to its neighbour", async () => {
      const runtime = await renderBoard();

      press("j");
      press("Backspace");
      expect(screen.getByText("Todos (1)")).toBeTruthy();
      expect(selectedRow()?.textContent).toContain("alpha");
      await flush();

      const persisted = await runtime.container.todoReader.findAll();
      expect(persisted.map((t) => t.id)).toEqual([ID_A]);

      press("Backspace");
      expect(screen.getByText("Todos (0)")).toBeTruthy();
      expect(selectedRow()).toBeNull();
      await flush();
    });

    it("c focuses the create field, where letters are typing again", async () => {
      await renderBoard();
      press("j");

      press("c");
      const field = screen.getByLabelText(/タイトル/) as HTMLInputElement;
      expect(document.activeElement).toBe(field);

      fireEvent.keyDown(field, { key: "x" });
      expect((screen.getByLabelText("beta") as HTMLInputElement).checked).toBe(
        false,
      );

      fireEvent.keyDown(field, { key: "Escape" });
      expect(document.activeElement).not.toBe(field);
    });

    it("clicking a row selects it and Escape clears the selection", async () => {
      await renderBoard();

      fireEvent.click(screen.getByText("alpha").closest("li") as HTMLElement);
      expect(selectedRow()?.textContent).toContain("alpha");

      press("Escape");
      expect(selectedRow()).toBeNull();
    });
  });
});

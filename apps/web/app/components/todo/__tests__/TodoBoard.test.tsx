// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { createBrowserContainer } from "@repo/core/application/di/browser";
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
import { RuntimeProvider } from "@/store/context";
import type { AppRuntime } from "@/store/runtime";
import { createTodoActions } from "@/store/todoActions";
import { createTodoStore } from "@/store/todoCollection";
import { useTodo } from "@/store/todoQueries";
import { TodoBoard } from "../TodoBoard";

const ID_A = "00000000-0000-7000-8000-00000000000a";
const ID_B = "00000000-0000-7000-8000-00000000000b";

let sequence = 0;

async function makeRuntime(): Promise<AppRuntime & { workspaceId: string }> {
  sequence += 1;
  const workspaceId = `board-test-${Date.now()}-${sequence}`;
  const { container, close } = await createBrowserContainer({ workspaceId });
  await createTodo({ container, input: { id: ID_A, title: "alpha" } });
  await createTodo({ container, input: { id: ID_B, title: "beta" } });
  const todos = createTodoStore(container);
  const actions = createTodoActions({ container, todos });
  return { container, todos, actions, close, workspaceId };
}

const runtimes: Array<AppRuntime & { workspaceId: string }> = [];

afterEach(async () => {
  cleanup();
  for (const runtime of runtimes.splice(0)) {
    await runtime.todos.collection.cleanup();
    runtime.close();
    indexedDB.deleteDatabase(`spa-template:${runtime.workspaceId}`);
  }
});

function Providers({
  runtime,
  children,
}: {
  runtime: AppRuntime;
  children: ReactNode;
}) {
  return <RuntimeProvider value={runtime}>{children}</RuntimeProvider>;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

describe("TodoBoard (walking skeleton)", () => {
  it("hydrates from IndexedDB, toggles optimistically, and persists the toggle", async () => {
    const runtime = await makeRuntime();
    runtimes.push(runtime);

    render(
      <Providers runtime={runtime}>
        <TodoBoard />
      </Providers>,
    );
    await flush();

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

    const persisted = await runtime.container.todoRepository.findAll();
    expect(persisted.find((todo) => todo.id === ID_A)?.status).toBe(
      "completed",
    );
    expect(persisted.find((todo) => todo.id === ID_B)?.status).toBe("active");
  });

  it("adds a todo through the form and survives a re-hydration", async () => {
    const runtime = await makeRuntime();
    runtimes.push(runtime);

    render(
      <Providers runtime={runtime}>
        <TodoBoard />
      </Providers>,
    );
    await flush();

    fireEvent.change(screen.getByLabelText("タイトル"), {
      target: { value: "gamma" },
    });
    fireEvent.submit(
      screen
        .getByRole("button", { name: "追加" })
        .closest("form") as HTMLFormElement,
    );
    expect(screen.getByText("Todos (3)")).toBeTruthy();
    await flush();

    // A second store on the same database sees the row: it was written to
    // IndexedDB, not just to the in-memory collection.
    const rehydrated = createTodoStore(runtime.container);
    await rehydrated.collection.preload();
    expect(rehydrated.collection.toArray.map((t) => t.title).sort()).toEqual([
      "alpha",
      "beta",
      "gamma",
    ]);
    await rehydrated.collection.cleanup();
  });

  it("toggling one row does not re-render the other rows", async () => {
    const runtime = await makeRuntime();
    runtimes.push(runtime);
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
      await runtime.actions.toggleTodo(ID_A, true).isPersisted.promise;
    });
    await flush();

    expect(renders.get(ID_A)).toBeGreaterThan(before.get(ID_A) ?? 0);
    expect(renders.get(ID_B)).toBe(before.get(ID_B));
  });
});

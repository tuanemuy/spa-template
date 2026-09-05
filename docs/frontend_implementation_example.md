# Frontend Implementation Guide

Implementation patterns for the browser runtime: a CSR SPA (Vite + TanStack Router + React 19) whose source of truth is IndexedDB.

> For principles and abstract concepts, see `CLAUDE.md`; for the decisions behind this design, `docs/architecture_spa.md`. This document is a collection of copy-and-adapt patterns for "how to actually write the code". `apps/web/app/components/todo/` is the worked example every section points at.

## Basic design principles

- **The UI reads live queries and nothing else.** Never open IndexedDB from a component, never `await` a usecase to render. The read model (`store/todoCollection.ts`) is the only reader.
- **Subscribe as narrowly as the component allows.** The list takes row ids; a row takes its own record. One field change must re-render one row.
- **Every mutation is optimistic.** The collection is updated synchronously, the usecase runs afterwards, and the committed row is published back. No spinner, no disabled button — the write is local.
- **Ownership follows the kind of change.** In-item mutations belong to the row; list-membership changes belong to the list.
- **The network is invisible.** Reads and writes never touch it. Sync happens in the leader tab, out of band, and surfaces only as an indicator and a quarantine list.
- **Nothing under `sync/` touches the DOM.** Visibility, the tab channel and the leader lock are ports, so tab coordination is testable under Node.

## File layout

```
apps/web/
├── index.html                    inline theme script + app-shell CSS + boot skeleton
├── vite.config.ts                router plugin, tailwind, preload plugin, PWA
├── vite/preload.ts               build-only <link rel=modulepreload> / font preload
└── app/
    ├── main.tsx                  boot: register SW → bootstrapRuntime → createRoot
    ├── router.tsx                createRouter (context, preload intent, pending component)
    ├── routerContext.ts          what beforeLoad can read: the session hint
    ├── auth/
    │   ├── client.ts             better-auth/react client (+ organization plugin)
    │   ├── sessionHint.ts        the localStorage hint that decides whether to boot a workspace
    │   ├── context.tsx           SessionProvider / useRequiredSession
    │   ├── logout.ts             signOutEverywhere: local → hint → server
    │   └── redirect.ts           same-origin check for ?redirect=
    ├── routes/                   file-based routes; no loaders
    │   ├── __root.tsx            AppFrame + Outlet + error / notFound components
    │   ├── index.tsx
    │   ├── login.tsx             sign in / up, OAuth landing; continues into the hint's workspace
    │   ├── workspaces.tsx        pick / create / join; writes the hint and reloads
    │   ├── invite.$id.tsx        accept or decline an invitation
    │   ├── _authed.tsx           guard: hint present, sync status not 401 / 403
    │   └── _authed/todo/
    │       ├── route.tsx         parent route: the shell that survives navigation
    │       ├── index.tsx         leaf: renders TodoBoard
    │       ├── members.tsx       members, invitations
    │       └── about.tsx
    ├── store/
    │   ├── runtime.ts            AppRuntime: container + store + actions + sync controls
    │   ├── context.tsx           RuntimeProvider / useRuntime / useOptionalRuntime
    │   ├── todoCollection.ts     TanStack DB collection hydrated from IndexedDB
    │   ├── todoActions.ts        createOptimisticAction over the usecases
    │   ├── todoQueries.ts        live-query hooks (ids / one row / summaries)
    │   ├── todoListUi.tsx        per-window UI state (selection, intents)
    │   └── theme.tsx             ThemeStore + browserThemeEnvironment
    ├── sync/
    │   ├── ports.ts              TabChannel / LeaderLock / TabMessage schema
    │   ├── broadcastTabChannel.ts, webLocksLeaderLock.ts
    │   ├── relayRunner.ts        leader-only relay + downlink loop
    │   └── statusStore.ts, useSyncStatus.ts
    ├── commands/
    │   ├── registry.ts           Command, createCommandRegistry, keydown matching
    │   ├── chord.ts              pure chord parsing / matching
    │   ├── context.tsx           CommandProvider, useCommands, useCommandList
    │   ├── format.ts             describeChord (⌘K / Ctrl+K)
    │   └── platform.ts           detectMac
    ├── components/
    │   ├── app/AppFrame          providers + global commands + palette + update prompt
    │   ├── app/UpdatePrompt      banner + palette command while a new build is waiting
    │   ├── auth/                 LoginForm, SignedIn, schema.ts
    │   ├── palette/              cmdk + Radix Dialog, pure search helpers
    │   ├── sync/                 SyncStatus, QuarantinePanel
    │   ├── todo/                 TodoShell / TodoBoard / TodoItem / TodoListSkeleton / CreateTodoForm / schema.ts
    │   ├── workspace/            WorkspacePicker, MembersPanel, InvitationCard
    │   └── ui/                   Kbd, Skeleton, RoutePendingFallback
    ├── pwa/                      updateStore (RegisterServiceWorker port) + context
    ├── presentation/             validator.ts, serializedError.ts, errorDisplay.ts
    └── styles/                   index.css, tokens.css (palette + motion), theme.css, fonts.css
```

## Startup

`main.tsx` is deliberately short: register the service worker (so the precache fills while IndexedDB opens), boot the runtime, wire the two window events the runner needs, render.

```tsx
const update = createAppUpdateStore({ register: registerSW, reloadPage: () => window.location.reload() });

const session = readSessionHint(); // null → no runtime, public routes only

const runtime = await bootstrapRuntime({
  userId: session.userId,
  workspaceId: session.workspaceId,
  gateway: createHttpSyncGateway({
    origin: window.location.origin,
    workspaceId: session.workspaceId,
    userId: session.userId,
  }),
  onVersionChange: () => window.alert("別のタブでデータベースが更新または削除されました。…"),
});

document.addEventListener("visibilitychange", () => runtime.sync.onVisibilityChange());
window.addEventListener("online", () => runtime.sync.kick());

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <AppUpdateProvider store={update}>
      <RuntimeProvider value={runtime}>
        <RouterProvider router={createRouter()} />
      </RuntimeProvider>
    </AppUpdateProvider>
  </StrictMode>,
);
```

`main.tsx` first reads the session hint (`auth/sessionHint.ts`): `{ userId, userName, workspaceId, workspaceName }` in `localStorage`, written by the login flow once a workspace was chosen. No hint → no runtime; the public routes render and the login flow ends by writing one and reloading. A hint → `bootstrapRuntime` (`store/runtime.ts`), the whole startup sequence:

1. request `navigator.storage.persist()` (advisory; a refusal changes nothing),
2. `createBrowserContainer(userId, workspaceId)` — open `spa-template:<userId>:<workspaceId>` and wire the `BrowserContainer`,
3. if `meta.cursor` is absent, `bootstrap(container, gateway)` — pull the full snapshot; `unreachable` just starts with an empty store and status `offline`, `401` / `403` likewise with status `unauthorized` / `forbidden` (an answer the server gives for another user — `X-Sync-User` — counts as `401`: the cookie is not this database's user),
4. create the read model, the tab channel, the leader lock and the relay runner,
5. `runner.start()` — subscribe to the channel and queue for leadership.

**What decides whether the app can paint is the hint and the local data (`meta.cursor`), not a validated session.** A returning user reaches step 5 without touching the network. The session cookie is verified by the first sync request; `401` surfaces as status `unauthorized` and `_authed`'s `SyncGuard` navigates to `/login`, `403` as `forbidden` and to `/workspaces`. The local database is untouched in both cases — signing in again reloads into it.

`AppRuntime` is what the UI sees: `{ container, todos, actions, sync, logout, close }`. It is handed down through `RuntimeProvider` (which accepts `null`) and read with `useRuntime()` under `_authed`, `useOptionalRuntime()` elsewhere. Tests construct one directly with fakes (`bootstrapRuntime({ userId, workspaceId, gateway, lock, channel, visibility })`), which is why every collaborator but the two ids is an option.

## The read model

### The collection

`createTodoStore(deps)` wraps a TanStack DB collection whose sync function hydrates from `todoReader.findAll()` once, then stays open. It exposes four write paths, and only these:

| method | called by | meaning |
| --- | --- | --- |
| `confirm(todos)` | a mutation's `mutationFn` | this row is persisted; release the optimistic overlay |
| `confirmDeleted(ids)` | delete's `mutationFn` | same, for a removal |
| `refresh(ids)` | a `changed` message (another tab, or the server) | re-read these ids from IndexedDB and reconcile |
| `reload()` | a `resync` message (after a bootstrap) | re-hydrate everything |

Two details worth copying:

- `confirm` / `confirmDeleted` commit with `{ immediate: true }`. A sync commit normally queues behind in-flight persisting transactions, but these writes *are* the result of one of them and must land before its `mutationFn` returns — otherwise the row flickers back to its pre-mutation value.
- Every write uses `{ type: "update" }` (an upsert), including hydration. A row confirmed while `findAll()` was still in flight is merged rather than rejected as a duplicate insert. Symmetrically, `delete` on an absent key is a no-op, so "tombstoned" and "never reached this tab" need no distinction at the call site.

### Live queries

```tsx
// Row ids only, newest first — the list's subscription.
export function useTodoIds(collection: TodoCollection) {
  return useLiveQuery((q) =>
    q.from({ todo: collection }).orderBy(({ todo }) => todo.id, "desc").select(({ todo }) => ({ id: todo.id })),
  );
}

// One row, by its own id — a row's subscription.
export function useTodo(collection: TodoCollection, id: string): TodoView | undefined {
  const { data } = useLiveQuery((q) =>
    q.from({ todo: collection }).where(({ todo }) => eq(todo.id, id)).findOne(),
  );
  return data;
}
```

The projection is the point. `useTodoIds` re-emits only when membership or order changes, so renaming a row does not re-render the list; the row itself re-renders because `useTodo` re-emits for it alone. Order comes from the id: UUIDv7 encodes creation time, so `orderBy(id, "desc")` is "newest first" with no extra column.

A query that projects every row's fields (`useTodoSummaries`, what the palette searches) re-emits on *any* row change. Mount its consumer only while it is needed — `PaletteBody` is rendered inside the dialog, so the subscription exists only while the palette is open.

### Rendering the list

```tsx
export function TodoBoard() {
  const { todos, actions } = useRuntime();
  const { data: rows, isReady } = useTodoIds(todos.collection);

  if (!isReady) return <TodoListSkeleton />;

  return (
    <ul>
      {rows.map(({ id }) => (
        <TodoItem key={id} id={id} onDelete={onDelete} />
      ))}
    </ul>
  );
}
```

`isReady` is false only during the first hydration from IndexedDB. Rows receive an `id`, not a record: passing the record would defeat the per-row subscription, because the list would have to re-render to hand the new value down. `TodoItem` is wrapped in `memo` so a membership change does not cascade into rows whose props are unchanged — which is also why `onDelete` must be a stable `useCallback`.

## Mutations

### The action

```ts
const setStatus = createOptimisticAction<{ id: string; status: TodoStatus }>({
  onMutate: ({ id, status }) => {
    todos.collection.update(id, (draft) => {
      draft.status = status;
    });
  },
  mutationFn: async ({ id, status }) => {
    const { todo } = await changeTodoStatus({ container, input: { id, status } });
    todos.confirm([todo]);
    committed(id);
  },
});
```

The action speaks the domain's vocabulary (`TodoStatus`, imported as a type from the domain) rather than inventing a boolean: the checkbox in `TodoItem` is the one place a boolean exists, and it converts at the DOM edge. Presentation may read domain types, constants and predicates like this; what it never does is run a transition — `Todo.setStatus` is the usecase's to call.

`onMutate` runs synchronously — the UI has already re-rendered by the time `mutationFn` starts. `mutationFn` runs the usecase, which is one IndexedDB `readwrite` transaction over `todos` + `outbox`, then publishes the committed row. If it throws, TanStack DB rolls the overlay back and the transaction's `isPersisted` promise rejects.

`committed(id)` posts `changed { aggregateIds }` on the tab channel; the unit of work has already kicked the relay through the `RelayTrigger` port.

**Create mints its own id** so the caller can address the row before the write settles:

```ts
createTodo: (title) => {
  const id = container.idGenerator.next();
  return { id, transaction: observe(create({ id, title })) };
},
```

Every returned transaction passes through `observe`, which attaches a no-op `catch`. A caller that wants the error attaches its own handler, but nobody is obliged to — and without this the rejection would surface as an unhandled promise rejection.

### Dispatching from a component

```tsx
const onToggle = (checked: boolean) => {
  setError(null);
  actions
    .setTodoStatus(id, checked ? "completed" : "active")
    .isPersisted.promise.catch(report);
};
```

That is the whole pattern: clear the previous error, dispatch, attach a `catch` that serializes. No `useTransition`, no pending flag, nothing disabled — there is no round trip to wait for. `report` is `(cause) => setError(serializeError(cause))`; rendering goes through `displayError` / a component-specific message map.

### Ownership

| change | owner | why |
| --- | --- | --- |
| toggle, inline rename | the row (`TodoItem`) | membership is unchanged and the row survives the write, so it can hold its own error UI |
| delete | the list (`TodoBoard`) | the optimistic removal unmounts the row before the write settles; a row-owned delete would discard its own error UI |
| create | the form (`CreateTodoForm`) | the form lives outside the list and survives the write |

Deleting the selected row hands the selection to its neighbour, so pressing ⌫ repeatedly clears rows one after another:

```ts
const onDelete = useCallback((id: string) => {
  setError(null);
  if (ui.get().selectedId === id) ui.select(neighbourOf(idsRef.current, id));
  actions.deleteTodo(id).isPersisted.promise.catch((cause) => setError(serializeError(cause)));
}, [actions, ui]);
```

`idsRef` holds the current id order so the callback stays stable across membership changes (see `memo` above).

### Input validation

The transport boundary in the browser is form input and URL params — nothing else. Shape and size are checked with a zod schema next to the component; business invariants are re-checked by the value objects when the usecase runs. The bound the schema checks is the value object's own constant, so the two cannot drift, and the `maxLength` attribute on the input reads the same one.

```ts
// components/todo/schema.ts
const title = z.string().trim().min(1).max(TodoTitle.maxLength);
export const createTodoSchema = z.object({ title });

// in the component
const validateCreateTodo = validateInput(createTodoSchema);
try {
  input = validateCreateTodo({ title });
} catch (cause) {
  setError(serializeError(cause));
  return;
}
```

`validateInput` throws `InputValidationError`, whose serialized form is `{ kind: "validation", fieldErrors }` — which is how `CreateTodoForm` puts the message on the field rather than in the summary.

## Adding a domain to the frontend

Assuming the domain, usecases and the IndexedDB adapter already exist (see `docs/backend_implementation_example.md`):

1. **Port** — if the read model needs it, extend `TodoReader`'s counterpart: `findAll()` for hydration and `findStates(ids)` (tombstones included) for reconciling `changed`. Keep it separate from the write-side repository, whose by-id read carries an OCC token.
2. **Container** — add the reader to `BrowserContainer` (`application/di/types.ts`) and wire it in `di/browser.ts`.
3. **Collection** — copy `store/todoCollection.ts`. One collection per aggregate; hydrate at startup only what the first screen needs.
4. **Actions** — copy `store/todoActions.ts`. One `createOptimisticAction` per mutation; `onMutate` writes the collection, `mutationFn` calls the usecase, confirms, and reports the aggregate id.
5. **Queries** — an ids query for the list, a by-id query for the row. Add a wider projection only for a consumer that is mounted transiently.
6. **Runtime** — expose the store and actions on `AppRuntime`, and route `onCommitted` into the tab channel and `onRemoteChanged` / `onResync` into the store's `refresh` / `reload`.
7. **Components** — list owns membership and selection, row owns its own record and in-item mutations, form owns create.
8. **Commands** — register from the components, only what the current state makes meaningful.

## Routes

Routes hold no data. There are no loaders, so navigation settles immediately and the router's pending component is reserved for a route that genuinely blocks.

```tsx
// routes/_authed/todo/index.tsx — no loader: the list reads the collection's live query
export const Route = createFileRoute("/_authed/todo/")({
  component: TodoBoard,
  errorComponent: ({ error }) => (
    <div role="alert"><h1>エラーが発生しました</h1><pre>{sanitizeRouteError(error)}</pre></div>
  ),
});
```

State that must survive navigation between siblings goes in the **parent route's component**, not in the leaf: `routes/_authed/todo/route.tsx` renders `TodoShell`, which owns the sidebar toggle, so `/todo` ↔ `/todo/about` keeps it open. State that must survive *every* navigation (selection, theme, palette) lives in `AppFrame`, rendered by `__root.tsx`.

The pathless `_authed` layout is the auth boundary. Its `beforeLoad` reads the hint from the router context — put there by `main.tsx`, so it is a synchronous check with no network — and redirects to `/login?redirect=…` without one:

```tsx
// routes/_authed.tsx
export const Route = createFileRoute("/_authed")({
  beforeLoad: ({ context, location }) => {
    if (context.session === null) {
      throw redirect({ to: "/login", search: { redirect: location.href } });
    }
  },
  component: AuthedLayout, // <SyncGuard /> + <Outlet />
});
```

Pages that must talk to the server before a workspace exists (`/workspaces`, `/invite/$id`) wrap their content in `SignedIn`, which asks Better Auth for the session and bounces to `/login` otherwise. Every path out of the login flow ends the same way — `writeSessionHint(...)` then `window.location.assign(...)` — so there is exactly one boot path and the runtime is never created twice in a page.

`validateSearch` is the other transport boundary; use it for any URL parameter a route reads. `/login` and `/workspaces` validate `redirect` there and additionally pass it through `safeRedirect` before navigating: only a same-origin path is honoured, decided by resolving the value with the URL parser rather than by a prefix check, because `//host` and `/\host` are both protocol-relative to a browser.

The three loading fallbacks, and what each is for:

| fallback | scope | when |
| --- | --- | --- |
| inline shell in `index.html` | before React's first render | opening IndexedDB, and the bootstrap on a first start |
| `TodoListSkeleton` | the list region | first hydration from IndexedDB (`isReady === false`) |
| `RoutePendingFallback` | the route | a navigation whose route blocks past `defaultPendingMs` |

Skeletons mirror the real DOM so the content swaps in without layout shift, carry one polite announcement for the whole region (`role="status"` + sr-only label) and mark their bars `aria-hidden`.

## Cross-tab coordination

Every tab subscribes to the `TabChannel` and queues for the `LeaderLock`; only the leader relays. The message union is validated on receipt (`tabMessageSchema`) — messages cross a trust boundary between tabs of the same origin.

| message | sender | receiver's job |
| --- | --- | --- |
| `changed { aggregateIds }` | a tab that committed a mutation, or the leader after applying a server change | re-read those rows into the collection (`todos.refresh`) |
| `kick` | a tab that committed a mutation | the leader runs a relay tick |
| `status { state, pending, quarantined }` | the leader, after each tick | update the sync indicator; followers re-read the quarantine list themselves |
| `handoff` | a tab that just became visible | a hidden leader releases the lock after its tick |
| `resync` | the leader, after a bootstrap | re-hydrate everything (`todos.reload`) |

The runner's loop is worth reading once (`sync/relayRunner.ts`): acquire the lock → tick (`processOutboxEvents` → `SyncGateway.push` → `finalize`; connect the downlink or catch up; prune on a slow timer; publish status) → wait for a kick or the poll interval. `unauthorized` / `forbidden` / `outdated` halt the loop and release the lock; the next tab to take it hits the same wall on its first push, so a stale build cannot keep hammering the server.

### Surfacing sync in the UI

- `SyncStatus` reads the status store (`useSyncStatus`) and shows state, pending count, and whether this tab leads. On `outdated` it offers `update.reload()` — a plain reload would be served the precached, still-outdated shell.
- `QuarantinePanel` lists aggregates the relay gave up on, with retry (`requeueQuarantined`) and discard (`discardQuarantined`). Both can run from any tab and kick the leader afterwards to republish status.
- `SyncStatus` also links out of the two dead ends: `unauthorized` → `/login`, `forbidden` → `/workspaces`.
- `logout()` refuses while anything is unsynced and returns `{ kind: "unsynced", pending, quarantined }`; the caller confirms and re-calls with `{ discardUnsynced: true }`, which deletes the workspace database. The UI goes through `signOutEverywhere` (`auth/logout.ts`), which runs that first, then clears the hint, then ends the server session best-effort, and the caller reloads into `/login`.

## Commands and the palette

One registry, two consumers. A component registers what its state makes meaningful and unregisters on unmount:

```tsx
useCommands(
  selected && todo !== undefined
    ? [
        { id: "todo.rename", label: "名前を変更", group: "Todo", keys: ["e", "enter"], run: beginEdit },
        { id: "todo.toggle", label: completed ? "未完了に戻す" : "完了にする", group: "Todo", keys: ["x"], run: () => onToggle(!completed) },
        { id: "todo.delete", label: "削除", group: "Todo", keys: ["backspace", "delete"], run: () => onDelete(id) },
      ]
    : undefined,
  1, // priority: a selected row outranks the list's bindings
);
```

- `keys` are chord specs: `"e"`, `"g h"` (a two-key sequence), `"mod+k"` (⌘ on macOS, Ctrl elsewhere), `"?"` (shifted punctuation is written as the character it produces). A prefix waits one second for its second key, then the second key is matched on its own.
- `hidden: true` keeps a command out of the palette (`j` / `k` / `Escape`); a command with no `keys` is palette-only (logout, theme).
- `whileTyping: true` is the only thing that fires while a text field has focus — sensible for ⌘K, never for a bare letter. `Enter` / `Space` on a button or link defer to the element's own activation, and `isComposing` (IME) is ignored entirely.
- The registration is renewed only when something visible changes (ids, labels, keys); `run` is read through a ref, so a re-render with fresh closures costs nothing.

The palette (`components/palette/`) is `cmdk` inside a Radix `Dialog` with `shouldFilter={false}`; filtering is the pure normalised substring match in `search.ts`. It lists the registered commands (so it is context-aware for free), the matching todos (capped at 10), and "create this" for a query that matches nothing. The chosen action runs from `onCloseAutoFocus` — i.e. after the dialog is gone — because the still-mounted focus trap would otherwise pull focus back from whatever the action focused.

**Intents.** A component that does not own a row asks the owner instead of reaching into it. `todoListUi.request({ kind: "edit", id })` selects the row and records the intent; the row consumes `edit` (it owns its inline editor) and the list consumes `delete` (it owns membership). The selection lives in the same external store so rows can subscribe to *their own* `selected` flag — moving the selection re-renders the two rows whose flag changed, not the list.

## Theme, motion, PWA

- **Theme.** The inline script in `index.html` reads `localStorage["spa-template:theme"]` and sets `<html data-theme>` before any stylesheet arrives. `store/theme.tsx` owns it afterwards; all DOM access is behind `ThemeEnvironment` so tests run against a fake. A test extracts the inline script from `index.html` and runs it against the module's constants, so the two cannot drift.
- **Dark palette.** `tokens.css` mirrors the neutral scale under `:root[data-theme="dark"]`, so `neutral-50` means "almost the background" and `neutral-900` "almost the foreground" in both themes and components need no `dark:` variants for the common cases. Tailwind's `dark:` is redefined with `@custom-variant` to follow `data-theme`.
- **Motion.** Only `transform` and `opacity` animate — never `width` / `height` / `margin` (layout) or `color` / `background-color` (paint). Appearing is `--speed-quick` (100 ms), disappearing `--speed-exit` (150 ms), spatial moves `--speed-regular` / `--speed-slow`. Apply animations with `motion-safe:`, and `prefers-reduced-motion` zeroes every speed token as a second line of defence.
- **Service worker.** `registerType: "prompt"`: a new build waits until the user opts in. `pwa/updateStore.ts` keeps `registerSW` behind a port so the store is testable; `UpdatePrompt` renders the banner and registers a palette command while it is relevant. `reload()` (used for `426`) runs `registration.update()`, waits briefly for the new worker, and falls back to a plain reload.

## Load path

- `index.html` ships the theme script, the app-shell tokens and a boot skeleton inside `#root`, which React's first render replaces. Only what the shell needs is duplicated there; `styles/tokens.css` stays the source of truth.
- `vite/preload.ts` runs at build time and adds `<link rel="modulepreload">` for every chunk `index.html` does not already reference — Vite only preloads the entry's static imports, so the route chunks would otherwise be discovered one `import()` at a time — and `<link rel="preload" as="font" crossorigin="anonymous">` for the woff2. The `crossorigin` is mandatory: font fetches are CORS requests even same-origin, and without it the file is downloaded twice.
- One variable Inter file covers weights 100–900 with `font-display: swap`; Japanese falls back to the system `Noto Sans JP` rather than a second web font.
- `build.target` is `baseline-widely-available` with `modulePreload.polyfill: false`: no ES5 transpilation, no polyfills, and browsers without `modulepreload` simply ignore the hints.

## Anti-patterns

- **Reading IndexedDB from a component.** Everything goes through the collection; a new read means a new live query or a new port method on the reader.
- **Passing a record down to a row.** It forces the list to re-render on every field change. Pass the id.
- **Awaiting a mutation before updating the UI.** If a component shows a spinner for a local write, the optimistic action was bypassed.
- **`await`ing a non-IndexedDB promise inside `unitOfWorkProvider.run`.** The transaction closes under you. Do the I/O before or after.
- **Disabling controls during a mutation.** There is nothing to wait for; the only reason to disable is invalid input.
- **Row-owned delete.** The row unmounts before the write settles and takes its error UI with it.
- **A second list of "available actions" for the palette.** The registry is that list; register from the component that knows the state.
- **Animating layout or paint properties**, or writing a duration longer than `--speed-slow`.

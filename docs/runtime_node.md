# Runtime: the sync server (Node.js + libSQL)

`apps/sync-server` is the only server in this template. It is a single Node process — Hono on `@hono/node-server`, backed by an embedded libSQL file — that does four things:

1. applies events pushed by replicas, serialised, assigning the monotonic `sync_seq`,
2. serves snapshots to replicas that are catching up (`/sync/pull`) and streams commits to those that are connected (`/sync/ws`),
3. hosts Better Auth (`/api/auth/*`) — sessions, OAuth, workspaces as organizations — and authorises every sync request against workspace membership,
4. in production, serves the built SPA (`apps/web/dist`) so the app and its API share one origin.

It never runs a usecase. Replicas own the mutation path; the server applies the same pure `applyTodoEvent` to reach the same result, and its job is ordering, delivery, and deciding who may sync which workspace.

## Table of contents

- [Quick start](#quick-start)
- [Environment variables](#environment-variables)
- [The libSQL data file](#the-libsql-data-file)
- [SQLite PRAGMAs applied at boot](#sqlite-pragmas-applied-at-boot)
- [Authentication and workspaces](#authentication-and-workspaces)
- [Endpoints](#endpoints)
- [Single-writer application](#single-writer-application)
- [Retention and pruning](#retention-and-pruning)
- [Static serving](#static-serving)
- [Protocol versioning](#protocol-versioning)
- [Migrations](#migrations)
- [Graceful shutdown](#graceful-shutdown)
- [Operational constraints](#operational-constraints)
- [Logging and observability](#logging-and-observability)
- [Known limitations](#known-limitations)

## Quick start

```bash
pnpm install
pnpm dev                   # web on :3000 + sync server on :3001; Vite proxies /sync (ws included)
```

Migrations run on boot, and `apps/sync-server/data/` is created if missing, so nothing else is needed for development. To run the server alone: `pnpm dev:sync`.

Production:

```bash
pnpm build                                 # → apps/web/dist
STATIC_ROOT=../web/dist pnpm start         # one process: /sync + static files
```

`pnpm start` delegates to `tsx src/main.ts` inside `apps/sync-server`, which is also why `STATIC_ROOT` and the default `DATABASE_URL` are relative to that directory.

The boot sequence (`src/main.ts`): load and validate env → open libSQL, apply PRAGMAs, run migrations (`src/database.ts`) → build the `SyncServerContainer` → build Better Auth (`src/auth.ts`) and the `authenticate` function over the container's membership reader → create the change hub → `createSyncApp` → `serve` with a `ws` WebSocket server → start the prune timer (which also runs once immediately) → register SIGTERM / SIGINT.

`NODE_ENV=production` is the switch: it makes `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL` mandatory in `src/env.ts`, and it is what Better Auth itself keys its safeguards on (rate limiting, refusing the development secret, `Secure` cookies). Locally, without the secret, Better Auth signs cookies with a development default and warns on every boot. Without any `GITHUB_*` / `GOOGLE_*` pair only email + password sign-in is offered.

## Environment variables

Read from `process.env` only — the server does **not** load `.env` files. Export them in your shell (direnv, see `.envrc.example`), pass them on the command line, or set them in your process manager / container. The schema is `src/env.ts`; an invalid value aborts the boot with the zod message rather than starting in a half-configured state.

| Variable                   | Required | Default                  | Purpose                                                                                     |
| -------------------------- | -------- | ------------------------ | ------------------------------------------------------------------------------------------- |
| `NODE_ENV`                 | no       | `development`            | `production` turns on Better Auth's production safeguards and makes the two `BETTER_AUTH_*` variables below mandatory. `pnpm start` does not set it; your process manager does. |
| `PORT`                     | no       | `3001`                   | HTTP listener port. Vite's dev proxy targets `SYNC_SERVER_URL` (default `http://localhost:3001`). |
| `HOSTNAME`                 | no       | `0.0.0.0`                | Bind address.                                                                                |
| `DATABASE_URL`             | no       | `file:./data/sync.db`    | libSQL URL. `file:` opens an embedded SQLite file; `:memory:` is ephemeral; `libsql://` is remote. |
| `DATABASE_AUTH_TOKEN`      | no       | (unset)                  | Bearer token for remote libSQL / Turso. Leave unset for local files.                        |
| `DATABASE_ENCRYPTION_KEY`  | no       | (unset)                  | Encryption key for encrypted libSQL databases. Key management is yours.                     |
| `STATIC_ROOT`              | no       | (unset)                  | Directory of the built SPA to serve. Unset in development, where Vite serves the app.       |
| `SYNC_RETENTION_MS`        | no       | `2592000000` (30 days)   | How long tombstones and `processed_events` rows are kept. See *Retention and pruning*.      |
| `SYNC_PRUNE_INTERVAL_MS`   | no       | `3600000` (1 hour)       | How often the prune sweep runs.                                                             |
| `BETTER_AUTH_SECRET`       | in production | (dev default)       | Signs session cookies and OAuth state; at least 32 characters (`openssl rand -base64 32`). |
| `BETTER_AUTH_URL`          | in production | inferred from the request | The origin browsers use — `http://localhost:3000` behind the Vite proxy, the public `https://` URL in production. OAuth callback URLs and the `Secure` cookie flag follow it, which is why a TLS-terminating proxy must not leave it to inference. |
| `TRUSTED_ORIGINS`          | no       | (unset)                  | Extra origins allowed to call `/api/auth/*`, comma-separated. Not needed when app and server share one origin. |
| `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` | no | (unset)             | Enables "Sign in with GitHub" when both are set. Callback URL: `<BETTER_AUTH_URL>/api/auth/callback/github`. |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | no | (unset)             | Enables "Sign in with Google" when both are set. Callback URL: `<BETTER_AUTH_URL>/api/auth/callback/google`. |

## The libSQL data file

The default `file:./data/sync.db` resolves against `apps/sync-server`, producing:

```
apps/sync-server/data/
├─ sync.db        # main database file
├─ sync.db-wal    # write-ahead log
└─ sync.db-shm    # WAL shared-memory file
```

`data/` is gitignored, and `src/database.ts` creates the parent directory at boot — libSQL's embedded driver does not.

Tables (`packages/core/src/adapters/libsql/schema.ts`):

| table | role on the server |
| --- | --- |
| `todos` | one row per aggregate, with `workspace_id` (which workspace owns it), `deleted_at` (tombstone) and `sync_seq` (the write counter the protocol is defined on) |
| `processed_events` | applied event ids, for at-least-once deduplication |
| `sync_state` | `seq` (last assigned `sync_seq`) and `pruned_seq` (highest pruned tombstone's seq) |
| `user`, `session`, `account`, `verification` | Better Auth's core tables (`authSchema.ts`); the server never writes them itself |
| `organization`, `member`, `invitation` | Better Auth's `organization` plugin — a workspace, who is in it, who was invited. `member` is the one auth table the sync server reads |

### Backup

Plain SQLite, so either works:

```bash
# Cold copy, process stopped:
cp apps/sync-server/data/sync.db apps/sync-server/data/backup-$(date +%Y%m%d).db

# Online, while running — concurrency-safe under WAL:
sqlite3 apps/sync-server/data/sync.db ".backup apps/sync-server/data/backup-$(date +%Y%m%d).db"
```

The `-wal` / `-shm` sidecars need not be copied; SQLite reconstructs them on the next open. Restore by stopping the process, replacing `sync.db`, and starting again.

**Restoring an older backup rewinds `sync_seq`.** Replicas hold cursors from the future and will not receive the changes the restored database re-assigns those seqs to. After a restore from a backup that is behind what clients have seen, force every replica to bootstrap — the blunt, reliable way is to bump `SYNC_PROTOCOL_VERSION`, which makes every client report `outdated` and reload onto a build whose first pull starts over.

## SQLite PRAGMAs applied at boot

`packages/core/src/adapters/libsql/client.ts` applies:

| setting | why |
| --- | --- |
| `journal_mode = WAL` | readers (`pull`) never block the single writer |
| `foreign_keys = ON` | SQLite ships with enforcement off; `todos.workspace_id → organization.id` relies on it |
| busy timeout, 5000 ms (client option, not a PRAGMA) | the embedded driver reopens its connection per `transaction()`, so a `PRAGMA busy_timeout` on the first connection would not survive. Without the timeout two concurrent write transactions fail immediately with `SQLITE_BUSY` instead of serialising |

## Authentication and workspaces

Better Auth (`src/auth.ts`) is mounted at `/api/auth/*`: email + password, the social providers the environment configures, and the `organization` plugin. A **workspace is an organization**; a user may sync a workspace exactly when a `member` row joins the two. The SPA talks to it with `better-auth/react` (`apps/web/app/auth/client.ts`), same origin, so the session is a first-party HttpOnly cookie and nothing here needs CORS.

Every `/sync/*` request passes three guards in order, then runs on the resolved `Actor { userId, workspaceId }` and never on the raw session:

| guard | fails with | when |
| --- | --- | --- |
| protocol | `426 PROTOCOL_MISMATCH` | `X-Sync-Protocol` (query `protocol` on the socket) is not this build's version |
| workspace | `400 MISSING_WORKSPACE` | `X-Sync-Workspace` (query `workspace` on the socket) is absent or malformed |
| `authenticate` | `401 UNAUTHENTICATED` / `403 NOT_A_MEMBER` | no usable session cookie / the user is not a member of that workspace |

Every answer names the user the session resolved to — `X-Sync-User` over HTTP, `userId` on the socket's `ready` frame. The client compares it with the user its local database belongs to and treats a mismatch as `401`: the hint is not a credential, so which account the cookie belongs to is the server's to say.

Membership is read from the database on every request rather than trusted from the session, so removing someone from a workspace cuts them off on their next request. An open `/sync/ws` connection is not a request, so the server re-runs `authenticate` on its upgrade request every `reauthorizeIntervalMs` (60 s by default) and closes the socket with `4401` / `4403` once the session has expired or the membership is gone. The client sends the workspace explicitly instead of relying on Better Auth's `activeOrganizationId`, which keeps two tabs on two workspaces independent.

`GET /api/auth-config` answers `{ socialProviders: ["github", "google"] }` (whatever is configured) so the login page shows the right buttons for the deployment.

**Invitations are not emailed.** The template has no mail transport; `inviteMember` logs `[auth] invitation issued` with the path `/invite/<id>`, and the members page shows the same link for copying. The invitee signs in (or up) with the invited address and accepts at that URL. Wire `sendInvitationEmail` in `src/auth.ts` to a real transport when you have one.

**Without a mail transport, the invitation URL plus the invited address is the credential.** Better Auth lets whoever is signed in with the invited email accept, and without a mail transport that email is never verified — anyone who knows both can sign up as the address and join. Hand the link over privately, and turn on `emailAndPassword.requireEmailVerification` (with `sendVerificationEmail`) once mail exists. Sign-up is open; `emailAndPassword.disableSignUp` closes it for deployments that onboard by invitation only.

Everything Better Auth stores lives in the same libSQL file, in tables declared by drizzle in `packages/core/src/adapters/libsql/authSchema.ts`, so `pnpm db:generate` covers them. If you add a Better Auth plugin or a custom field, extend that file to match what `getAuthTables` from `better-auth/db` reports and regenerate.

## Endpoints

The sync endpoints live under `/sync` and sit behind the three guards above; the session cookie and `X-Sync-Workspace` are implied in every request, `X-Sync-User` in every answer.

| endpoint | request | response |
| --- | --- | --- |
| `POST /sync/push` | `{ events: WireEvent[] }`, at most 500 | `{ results: [{ kind, id, … }] }`, one per event, in request order |
| `GET /sync/pull?since=<seq>&limit=<n>` | `since` defaults to `0`, `limit` to 200 (max 1000) | `{ changes, cursor, hasMore }` for the caller's workspace, or `410` when `since` predates a pruned tombstone |
| `GET /sync/ws?protocol=<v>&workspace=<id>` | WebSocket upgrade | `{ type: "ready", userId }` once registered, then `{ type: "change", change }` per commit in that workspace; closed with `4401` / `4403` once the authorisation lapses |
| `ALL /api/auth/*` | Better Auth | see Better Auth's reference; the SPA never calls these by hand |
| `GET /api/auth-config` | — | `{ socialProviders: string[] }` |

Per-event `kind` on push: `applied`, `noop` (already in `processed_events`, or the event changes nothing), `retryable { reason }` (the aggregate's `created` has not arrived, or a storage conflict), `rejected { reason, change }` (a domain invariant or a malformed event — final, and carrying the server's current view of the aggregate so the client can roll back onto it).

Validation is three-layered, as `CLAUDE.md` describes: an envelope violation is `400` for the whole request; a malformed event is `rejected(validation)` for that event alone; a `BusinessRuleError` is `rejected(business)`. Unknown `/sync/*` and `/api/*` paths answer `404`; an unhandled throw is logged and answered `500`.

An event that names an aggregate of another workspace is `retryable(AGGREGATE_MISSING)` (a rename) or `retryable` after a refused write (a `created` on a taken id): the store is opened per workspace, so foreign rows read as unknown and cannot be written, and a `rejected` answer never carries another workspace's snapshot.

`GET /sync/ws` never replays history — a client subscribes first, waits for `ready`, then pulls, so a commit landing between the two arrives on the socket rather than being missed.

## Single-writer application

`createPushApplier` serialises every apply through one queue. Inside a single transaction the server checks `processed_events`, reads the aggregate's current state (tombstones included), applies `applyTodoEvent` with the event's own `occurredAt` as the clock, writes the snapshot at the next `sync_seq`, and records the event id. The broadcast to WebSocket subscribers happens immediately after the commit, still inside the serialised section, so subscribers observe commits in `seq` order even under concurrent pushes.

Using `event.occurredAt` rather than the server clock is what lets a replica's rebase compute byte-identical timestamps, so the echo of its own push does not visibly change the row.

The events of one push are applied **sequentially, in array order**: a client batches one aggregate's events in the order they happened, and `created` must land before `renamed`.

## Retention and pruning

Every `SYNC_PRUNE_INTERVAL_MS` (and once at boot) the server deletes tombstones and `processed_events` rows older than `SYNC_RETENTION_MS`, and records the highest pruned tombstone's seq in `sync_state.pruned_seq`.

That counter is the contract with replicas: a `pull` with `0 < since < pruned_seq` cannot be served correctly (the replica would keep rows the server has forgotten were deleted), so it answers `410` and the replica bootstraps from scratch. `since = 0` is always servable and omits tombstones.

Sizing: `SYNC_RETENTION_MS` is the longest a replica may stay offline and still catch up incrementally. Thirty days is the default; shorten it to keep the database small at the cost of more full bootstraps, lengthen it for clients that go away for months. `sync_state.seq` is stored rather than derived from `MAX(sync_seq)` precisely so pruning the newest row can never cause a seq to be reused.

## Static serving

With `STATIC_ROOT` set, the app serves that directory and falls back to `index.html` for client-side routes. Cache headers are set by a middleware:

| path | `Cache-Control` |
| --- | --- |
| `/assets/*` | `public, max-age=31536000, immutable` (hashed filenames) |
| everything else (`index.html`, `sw.js`, `manifest.webmanifest`, route fallbacks) | `no-cache` |

`no-cache` means "revalidate", not "do not store": it is what lets a deploy be picked up on the next navigation and by the service worker's own update check. Getting this wrong is how a precached old shell becomes permanent.

## Protocol versioning

Every endpoint requires `X-Sync-Protocol: <SYNC_PROTOCOL_VERSION>` — the WebSocket takes it as `?protocol=` because browsers cannot set headers on an upgrade — and answers `426` otherwise. The client turns `426` into status `outdated`, stops relaying, and offers to fetch the new build and reload.

Bump `SYNC_PROTOCOL_VERSION` (`packages/core/src/application/sync/wire.ts`) whenever the wire shape changes incompatibly. Deploy order matters: **ship the server first**. A new server rejects old clients with `426` and they recover by reloading; an old server would reject new clients the same way, but they cannot recover by reloading into a build the server still refuses.

## Migrations

The libSQL schema (`packages/core/src/adapters/libsql/schema.ts`) is the artefact; generate SQL from it and commit what you generate.

```bash
pnpm db:generate        # drizzle-kit → packages/core/src/adapters/libsql/migrations
pnpm db:migrate         # apply to the sync server's database
```

The server also applies migrations on boot (`runMigrations` in `src/database.ts`), so `db:migrate` is only needed to prepare a database without starting the server. Drizzle records applied migrations in `__drizzle_migrations` inside the database, so both paths are idempotent.

`pnpm test:integration` runs `db:generate` first: the libSQL test harness refuses to start without a migration journal.

## Graceful shutdown

SIGTERM / SIGINT run one memoised sequence: stop the prune timer → close every WebSocket with `1001 server shutting down` → stop accepting connections → `client.close()` → `process.exit(0)`, with a 5-second unref'd timer that force-exits if a connection refuses to drain.

Nothing is lost on a hard kill either. An in-flight push is one transaction — it committed or it did not — and the client's outbox row stays claimed only until its lease lapses, after which it is redelivered. Dropped subscribers reconnect and pull the gap.

`*.db-wal` / `*.db-shm` may remain on disk after a clean shutdown. That is normal; SQLite reuses them on the next open. Never delete them while the process is running.

## Operational constraints

The sync server is **single-process, single-writer** by design (`docs/architecture_spa.md` puts horizontal scaling out of scope). Two independent reasons:

- libSQL's embedded driver does not coordinate across OS processes — two processes on one `file:` URL race on the WAL.
- `sync_seq` assignment is serialised in-process, and the WebSocket hub is an in-process fan-out. A second process would issue overlapping seqs and would not see the other's commits.

So: run exactly one instance per database file. Vertical scaling is fine — WAL gives many concurrent readers against the one writer. Making this horizontal means moving seq assignment and the change fan-out into shared infrastructure; `SyncStore` and `ChangeHub` are the two seams where that would happen.

## Logging and observability

Everything goes through the `Logger` port; the default `ConsoleLogger` writes to stdout / stderr, so any aggregator (journald, vector, …) can take it. Lines worth alerting on:

- `[sync] request failed` — an unhandled throw; the client saw `500`.
- `[sync] prune failed` — the sweep threw. Repeated occurrences mean tombstones and `processed_events` grow without bound.
- `[sync] websocket send failed` / `websocket error` — a broken subscriber; harmless individually, suspicious in bulk.

There is no metrics endpoint. Useful ad-hoc queries:

```sql
SELECT value FROM sync_state WHERE key = 'seq';          -- head
SELECT value FROM sync_state WHERE key = 'pruned_seq';   -- catch-up floor
SELECT count(*) FROM todos WHERE deleted_at IS NOT NULL; -- tombstones awaiting prune
SELECT count(*) FROM processed_events;                   -- dedupe table size
```

## Known limitations

- **No mail transport.** Invitations are logged and shown as links, not sent; password reset and email verification are not wired, so an invitation is only as private as its link and address (see *Authentication and workspaces*). `sendInvitationEmail` in `src/auth.ts` is the seam.
- **One `sync_seq`, one `pruned_seq`.** Workspaces partition rows, not the counter, so a replica whose cursor predates a pruned tombstone bootstraps again even when that tombstone belonged to another workspace. Safe, occasionally more work than necessary.
- **Single process only.** No clustering, no multi-process fan-out. See *Operational constraints*.
- **Remote (Turso) mode is not exercised.** The client accepts a `libsql://` URL with `DATABASE_AUTH_TOKEN`, but nothing here covers replication or embedded-replica strategy, and no test exercises it. A remote database does not by itself make the server horizontally scalable, because seq assignment and the change hub stay in-process.
- **No quarantine surface on the server.** A rejected event is the client's problem to display (`QuarantinePanel`); the server only logs and answers.

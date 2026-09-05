# ADR: IndexedDB を中心に据えたローカルファースト SPA

Status: Accepted (2026-09-01)

参考: [How's Linear So Fast? A Technical Breakdown](https://performance.dev/how-is-linear-so-fast-a-technical-breakdown)

## 目的

UI が参照するデータベースをブラウザ内（IndexedDB）に置き、ミューテーションをローカルに適用してから非同期にサーバーへ同期する。ネットワークをユーザーの体感から消す。

## 決定

- CSR のみの SPA にする。SSR / RSC / server function は使わない。
- UI が読む正本は IndexedDB とし、その上に TanStack DB collection をハイドレートして描画する。UI は IDB を直接読まない。
- ミューテーションは usecase をブラウザ内で実行し、entity の書き込みと outbox への追記を同一 IDB トランザクションで行う。
- outbox はリーダータブの relay ループが同期サーバーへ送る。サーバーは同じ domain コードで event を適用し、他クライアントへ配信する。
- 同期は state-based とする。サーバーは aggregate ごとの最新 snapshot と単調増加の `sync_seq` を持つ。クライアントは行ごとに `syncSeq`、全体に `cursor` を持ち、snapshot を取り込んで自分の pending event をその上にリベースする。
- 競合の意味論は domain の純粋関数が決める。同期層は順序と配送だけを担う。
- 同期サーバーは単一プロセス・単一ライターで動かす。水平スケールはスコープ外。
- タブ間の変更通知は BroadcastChannel で行う。IndexedDB は永続化のみを共有する。
- IndexedDB は user と workspace ごとに分離し、起動時に `navigator.storage.persist()` を要求する。
- 認証は Better Auth の HttpOnly Cookie に置き、描画可否はセッションではなく `localStorage` の session hint で決める。workspace は Better Auth の organization で、membership が同期を認可する。
- 静的アセットと同期 API は同一オリジンで配信する。
- hexagonal 構成と UoW・outbox・port 群を維持し、同期に必要な操作を port に追加する。

## 対応表

| Linear の要素 | テンプレートでの対応 |
| --- | --- |
| ブラウザ内 DB | `adapters/indexeddb/` が `TodoRepository` port を実装する |
| IDB トランザクション | 1 UoW = 1 IDB `readwrite` トランザクション |
| トランザクションキュー | outbox を IDB に置き、relay をリーダータブで回す |
| 楽観的ミューテーション | TanStack DB `createOptimisticAction` + ローカル書き込み |
| 衝突検知 | OCC はサーバー内部の並行リクエスト同士にのみ使う。クライアント間の競合は意図のリベースで解く |
| ID のクライアント採番 | UUIDv7 を呼び出し側が採番して usecase に渡す |
| プロパティ単位の observable | TanStack DB collection + 行単位の live query |
| 冪等な消費 | サーバーの `processed_events` で event id による重複排除 |
| Sync engine のロールバック | `rejected` 応答に同梱された `SyncChange` を `applyRemoteChange` で適用する |
| 認証のショートカット | `localStorage` の session hint（user / workspace の id と名前）の有無で描画可否を決め、セッションは検証しない。セッション本体は Better Auth の HttpOnly Cookie にあり、最初の同期リクエストで `401` / `403` として受ける。応答は解決した user も返し（`X-Sync-User`）、hint の user と違えば `unauthorized` として扱う |
| キーボードファースト / ⌘K | 1 つの `Command` registry にショートカットとパレットを載せる |
| app shell のインライン化 | `index.html` のインライン script と `<style>` が bundle 到着前にテーマと shell を描く |
| Web Worker 上の sync engine | 採用しない。`adapters/indexeddb/` と `application/sync/` は DOM 非依存に保つ |

## 構成

### モジュール

- `packages/core/src/domain/todo/` — `entity.ts`（`Todo`、`TodoTombstone`、`TodoState`、全遷移）、`applyEvent.ts`（`applyTodoEvent`）
- `packages/core/src/application/sync/` — `change.ts`（`SyncChange` / `TodoSnapshot`）、`wire.ts`（envelope / push / pull / ws の zod schema、`SYNC_PROTOCOL_VERSION`）、`gateway.ts`（`SyncGateway` port）、`actor.ts`（`Actor`）、`applyPushedEvent.ts`（`decodePushedEvent`、直列化する `createPushApplier`）、`applyRemoteChange.ts`（`rebaseAggregate` / `foldPending`）、`bootstrap.ts`、`downlink.ts`、`relayDispatcher.ts`
- `packages/core/src/application/ports/` — `syncStore.ts`（サーバー側）、`replicaUnitOfWork.ts`（クライアント側）、`todoReader.ts`（read model 用）、`membershipReader.ts`、`syncMetaRepository.ts`
- `packages/core/src/application/events/registry.ts` — decoder registry。string キーの lookup は `findDecoder` の 1 箇所
- `packages/core/src/adapters/indexeddb/` — `client`、`todoRepository`、`outboxRepository`、`syncMetaRepository`、`unitOfWork`、`replicaUnitOfWork`
- `packages/core/src/adapters/libsql/` — `schema.ts`、`authSchema.ts`（Better Auth の 7 テーブル）、`repositories/{syncStore,membershipReader}.ts`、`migrations/`（`0000_init` 1 本）
- `packages/core/src/adapters/http/syncGateway.ts` — `fetch` と `WebSocket` を注入できる `SyncGateway`
- `packages/core/src/application/di/` — `browser.ts`（`BrowserContainer`）、`syncServer.ts`（`SyncServerContainer`）
- `apps/web/app/store/` — TanStack DB collection、custom sync（IDB → collection）、optimistic action、`runtime.ts`
- `apps/web/app/sync/` — `LeaderLock` / `TabChannel` port とその Web Locks / BroadcastChannel 実装、relay runner、status store
- `apps/web/app/auth/` — Better Auth client、session hint、`signOutEverywhere`、`safeRedirect`
- `apps/web/app/commands/` — `Command` registry、chord 照合
- `apps/web/app/pwa/` — Service Worker の更新 store
- `apps/web/vite/preload.ts` — build 時に `modulepreload` とフォントの preload を足す plugin
- `apps/sync-server/` — Hono + `@hono/node-server`。`app.ts`（`createSyncApp`）、`auth.ts`（Better Auth）、`changeHub.ts`、`env.ts`、`database.ts`、`main.ts`。本番では `apps/web/dist` の静的配信も担う

### レイヤー配置

```text
apps/web/app/
  routes/            TanStack Router (file-based, CSR)
  components/        UI
  store/             TanStack DB collection + optimistic actions   ← presentation
  sync/              leader lock, tab channel, relay runner, status ← presentation
  auth/              session hint, sign-out                         ← presentation
  commands/          Command registry                               ← presentation
  pwa/               service worker update store                   ← presentation
  presentation/      validator, errorDisplay
packages/core/src/
  adapters/indexeddb/, adapters/libsql/, adapters/http/            ← adapter
  application/sync/                                                ← application
  application/di/browser.ts, application/di/syncServer.ts
```

TanStack DB は UI が購読する read model であり presentation 層に属する。domain / application からは参照しない。presentation は domain の型・定数・述語を読んでよい（`TodoTitle.maxLength` を zod schema と `maxLength` 属性が共有する）。遷移は usecase 経由のみ。

### コンテナ

- `RequestContainer = SharedDeps & { unitOfWorkProvider }`。`outboxRepository` を持たない。usecase は UoW の `collectEvents` でしか event を積めない。
- `RelayContainer = SharedDeps & { outboxRepository }`。`processOutboxEvents` と `pruneOutbox` はこれを受け取る。
- `ReplicaContainer = SharedDeps & { replicaUnitOfWorkProvider, syncMetaRepository }`。
- `BrowserContainer = RequestContainer & RelayContainer & ReplicaContainer & { todoReader }`。`todoReader`（`TodoReader`: `findAll` + `findStates`）は collection のハイドレートと再読に使う read-only 参照。`findStates` は tombstone も返し、`changed` を受けたタブが「削除された」と「この行を知らない」を区別できる。OCC トークンを伴う `TodoRepository.findById` とは別の port。
- `SyncServerContainer = SharedDeps & { syncStore, membershipReader }`。usecase は走らない。

### usecase

- `CreateTodoInput` は `id` を受け取る。採番は呼び出し側が行い、usecase は `TodoId.create` で検証する。
- VO は usecase の境界（トランザクションの外）で構築し、entity の遷移は VO を受け取る。生の値を受けるのは `reconstruct` と event decoder だけ。

## 不変条件

### ドメイン

- 状態遷移は entity の関数（`Todo.create` / `Todo.setStatus` / `Todo.rename` / `Todo.delete`）だけが行う。usecase も `applyTodoEvent` もこれを呼ぶ。変化がなければ `eventDrafts: []` を返す。
- 削除は tombstone への置き換えとする。`TodoState = Todo | TodoTombstone`。`Todo.delete` が `TodoTombstone` を返し、`deletedAt` は event の `occurredAt` と同じ `now`。`TodoRepository.delete` は domain が作った tombstone を受け取る。`findById` / `findAll` は tombstone を除外する。
- event は意図であり set 意味論を持つ。適用は純粋関数 `applyTodoEvent(current: TodoState | null, event, now): ApplyResult` が行う。

```ts
type ApplyResult =
  | { kind: "applied"; state: TodoState; eventDrafts: readonly EventDraft<TodoEvent>[] }
  | { kind: "noop" }
  | { kind: "missing" };
```

- 同じ結果になる event は `noop`。tombstone への event は `noop`。未作成 aggregate への `created` 以外は `missing`。
- 同一フィールドへの競合はサーバー到着順（`sync_seq`）の LWW。異なるフィールドへの event は可換。delete は後続の event に優先する。
- サーバーの適用とクライアントのリベースは同じ関数を使い、`now` にはどちらも `event.occurredAt` を渡す。サーバーの結果とクライアントのリベース結果は `updatedAt` まで一致し、echo で行が揺れない。
- status の語彙は `TODO_STATUSES` タプル 1 つで、`TodoStatus` 型・zod の `z.enum`・`TodoView` がそこから派生する。event は `todo.statusChanged { status }`。boolean が存在するのはチェックボックスの DOM 境界だけ。
- 1 event = 1 UoW。複数 aggregate にまたがる mutation はアトミックにならない。
- 一覧の並び順は `id` の降順とする。UUIDv7 が作成時刻を符号化する。

### Unit of Work（IndexedDB）

- 1 UoW は `todos` と `outbox` にまたがる 1 つの IDB `readwrite` トランザクションである。`run(fn)` の内部で IDB 以外の Promise を `await` してはならない。
- `fn` が throw した場合は `tx.abort()` を呼んでから rethrow する。`todos` と `outbox` のどちらにも書き込みが残らない。
- OCC は同一トランザクション内で完結する。クライアントの `version` はローカル専用であり同期には使わない。
- IDB の行は `syncSeq` を optional で持ち（無い行は未同期）、`save` / `delete` は既存の `syncSeq` を引き継ぐ。
- IDB の version はスキーマ変更ごとに上げ、`upgrade` で移行する。`blocking` を受けた接続は閉じ、再読み込みを促す。

### Outbox と relay

- outbox の順序は挿入順（`autoIncrement` の `seq`）とする。
- `claimPending` は aggregate 単位で扱う。同一 aggregate の event はバッチを跨がない。先頭の未 processed 行が due でないか quarantine 済みの aggregate は返さない。`limit` は aggregate 単位で解釈し、先頭の aggregate は `limit` を超えても全行を取り、次の aggregate を足すと超える場合はそこで止める。
- quarantine は aggregate 単位で行う。1 行が quarantine になったら同一 aggregate の未 processed 行もすべて quarantine する。
- quarantine はユーザーに「同期できなかった変更」として見せ、aggregate ごとに再試行（`requeueQuarantined`）と破棄（`discardQuarantined`）を提供する。どのタブからでも実行でき、実行後に `kick` してリーダーから status を再送させる。
- aggregate 単位の claim と quarantine のカスケードは port 契約であり、`application/ports/__tests__/outboxRepository.contract.ts` の共通スイートが固定する。
- `EventDispatchOutcome` は `success | failure | unreachable | permanent` の 4 値とする。`permanent` は `detail`（sync relay では `SyncChange | null`）を運ぶ。`maxAttempts` の既定は 5。

| outcome | `finalize` |
| --- | --- |
| `success` | processed |
| `failure` | `attempts + 1`、backoff。`maxAttempts` 超で quarantine |
| `unreachable` | claim だけ解放する。`attempts` と `nextAttemptAt` は変えない |
| `permanent` | `attempts` に関係なく quarantine |

- relay の 1 tick は claim → `decodeEntries` → dispatch → `reconcile`（outcome を行の disposition に写す）→ `planFinalize`（`finalize` の引数と `onFinalized` の内容を作る）→ finalize。`reconcile` と `planFinalize` は export された純粋関数。
- `processOutboxEvents` は `finalize` 後に `onFinalized({ processed, failed, released, permanent })` を呼び、runner は `permanent.detail` の `SyncChange` を `applyRemoteChange(change, { advanceCursor: false })` に流す。
- relay はリーダータブだけが回す。`LeaderLock` は Web Locks API で実装し（非対応環境では常にリーダー）、リーダーは tick ごとに自分が holder であることを確認する。visible になったタブは `handoff` を送り、hidden のリーダーは tick 完了後にロックを解放する。
- relay の起動契機は `kick` の受信、ロック取得直後、`online` イベント、WebSocket 再接続、フォールバックポーリングとする。
- `unauthorized` / `forbidden` / `outdated` を受けたリーダーはロックを解放し、再取得しない。次にロックを取ったタブも最初の push で同じ結果を受けて止まる。`relayRunner` の `halted` は `transport` から導出する。
- 同期状態は `SyncStatusStore`（`useSyncExternalStore` 互換）に載せる。リーダーは tick ごとに IDB から `countUnprocessed` / `listQuarantined` を読んで store と channel に流す。`status` メッセージには件数だけを載せ、フォロワーは受信時に自分の接続で `listQuarantined` を読み直す。初期 state は `offline` で、最初の push が成功するまで変わらない。
- processed 行、quarantine 行、同期済み tombstone の prune はリーダーの relay tick に載せる。同期済み tombstone の prune は `ReplicaUnitOfWorkContext.pruneSyncedTombstones`（`syncSeq` あり・未処理 outbox 行なし・retention 超過）。quarantine 行はユーザーが再試行 / 破棄を選ぶまで prune しない。

### 同期プロトコル

- 同期の単位は `SyncChange = { seq, aggregateId, snapshot | null }`。`snapshot === null` は tombstone。
- サーバーは push の適用を `createPushApplier` で直列化し、`sync_seq` の採番と行の書き込みを同一トランザクションで行う。WebSocket への配信は直列区間内で commit 直後に commit 順で行い、並行 push でも `seq` 順が崩れない。接続は hub に登録してから `ready` を返す。
- `applyPushedEvent` は 1 event = 1 UoW で、`processed_events` にある event は `noop`、`missing` は `retryable`、`BusinessRuleError` は `rejected(business)`、`ConflictError` / `SystemError` / 想定外の throw は `retryable` とする。`rejected` は該当 aggregate の現在の `SyncChange` を同梱する。
- クライアントは `change.seq < row.syncSeq` の change を無視する（等しければ再適用する。`rejected` のロールバックは適用済みの `seq` を quarantine 後に畳み直す操作であり、等号で弾くと巻き戻らない）。それ以外は snapshot を `replace` で書き、`syncSeq = change.seq` とし、該当 aggregate の pending outbox 行を `applyTodoEvent` で畳み込んで書き、`meta.cursor` を進める。すべて 1 つの IDB トランザクションで行う。
- 自分が push した event の echo も同じ経路で適用する。
- 購読は `subscribe`（WebSocket、受信をバッファ）→ `ready` → `pull(since = cursor)` → バッファを `seq` 順に適用、の順で行う。再接続も同じ手順とする。切断中は定期的に `pull` する。`onOpen` だけでは登録完了を保証できないため、`ready` を待つ。
- bootstrap は `pull(since = 0)` を `hasMore` が偽になるまで繰り返し、1 つの IDB トランザクションで `todos` を全消去して snapshot を書き、`cursor` を設定し、pending を持つ aggregate をリベースする。途中で失敗したら `todos` と `cursor` に触れない。outbox は常に保持する。
- サーバーは tombstone と `processed_events` を一定期間で prune し、`sync_state.pruned_seq` に prune 済み tombstone の最大 `seq` を記録する。`0 < since < pruned_seq` の `pull` には `410` を返し、クライアントは bootstrap をやり直す。`sync_state.seq` は最後に採番した値を保持し、prune で `MAX(sync_seq)` が下がっても再利用しない。
- 全エンドポイントは `X-Sync-Protocol: <SYNC_PROTOCOL_VERSION>`（ws は `?protocol=`）を要求し、不一致は `426`。クライアントは `426` で status を `outdated` にして relay を止め、Service Worker の更新とリロードを促す。
- `400` は「この build が作った envelope を拒否された」であり、gateway は全 event を `retryable` として返す。outbox の再試行予算で quarantine に落ち、無限に再送しない。
- `SyncStore` は workspace 単位で開く（`apply(workspaceId, fn)`）。他 workspace の aggregate は「存在しない」として読まれ、書き込みは `ConflictError("AGGREGATE_FOREIGN")` で拒否される。`sync_seq` と `pruned_seq` はサーバー全体で 1 本のまま、workspace は行を分割するだけとする。`processed_events` も分割しない（event id は UUIDv7）。`ChangeHub` は workspace ごとの部屋を持つ。

### エンドポイント

- `POST /sync/push` — event の配列を受け取り、配列順に `applyPushedEvent` を実行する。レスポンスは event ごとに `{ id, result }`、`result` は `applied | noop | retryable { reason } | rejected { reason, change }`。
- `GET /sync/pull?since=<seq>&limit=<n>` — `since` より大きい `sync_seq` の行を昇順で `{ changes, cursor, hasMore }` として返す。`since = 0` は tombstone を除外する。
- `GET /sync/ws` — `{ type: "ready", userId }` の後、commit ごとに `SyncChange` を配信する。過去分の再送はしない。
- `GET /api/auth-config` — 構成済みの social provider の一覧。ログイン画面がボタンを出すために使う。
- `ALL /api/auth/*` — Better Auth。

バリデーションは 3 段とする。envelope の違反は `400` でリクエスト全体を拒否する。event の形の違反はその event だけ `rejected(validation)` にする。domain の `BusinessRuleError` は `rejected(business)` にする。

### 認証とワークスペース

- サーバーは `apps/sync-server/src/auth.ts` で `betterAuth`（email + password、`GITHUB_*` / `GOOGLE_*` が揃った provider、`organization` plugin）を組み立て、`createSyncApp` に `authenticate`（`Request` + workspace id → `Actor | unauthenticated | forbidden`）と `auth` を注入する。
- `/sync/*` は protocol（`426`）→ workspace ヘッダ `X-Sync-Workspace`（ws は `?workspace=`。欠落は `400`）→ `authenticate`（`401` / `403`）の順に通り、ハンドラは `c.get("actor")` だけを見る。`MembershipReader` は毎リクエスト `member` テーブルを読む。
- 全応答は解決した user を返す（`X-Sync-User`、ws は `ready.userId`）。`createHttpSyncGateway` は `workspaceId` と `userId` を必須とし、他人の user で返った 2xx と `ready` を `unauthorized` にする。hint は資格情報ではなく、Cookie が誰のものかはサーバーが言う。
- `/sync/ws` は `reauthorizeIntervalMs`（既定 60 秒）ごとに upgrade 時の `Request` で `authenticate` を再実行し、失効なら `4401` / `4403` で閉じる。
- 同期は常にヘッダの workspace を使い、Better Auth の `activeOrganizationId` は使わない。
- Better Auth のテーブル（`user` / `session` / `account` / `verification` / `organization` / `member` / `invitation`）は `adapters/libsql/authSchema.ts` に drizzle で宣言し、`schema.ts` が re-export する。プロパティ名は Better Auth のフィールド名、SQL 名は snake_case。`todos.workspace_id` は `organization.id` への FK で、`(workspace_id, sync_seq)` の index を持つ。
- `NODE_ENV=production` では `BETTER_AUTH_SECRET` と `BETTER_AUTH_URL` を `env.ts` が必須にする。
- 招待メールは送らない。`inviteMember` は accept URL（`/invite/<id>`）をログに出し、メンバー画面が同じ URL を表示する。メール検証が無いため「招待 URL + 宛先アドレス」が資格情報である。`MembersPanel` は owner / admin にだけ管理 UI を出す。
- クライアントの `apps/web/app/auth/`: `client.ts`（`better-auth/react` + `organizationClient`）、`sessionHint.ts`（zod で検証する `localStorage` のヒント。storage は注入可能）、`context.tsx`（`SessionProvider` / `useRequiredSession`）、`logout.ts`（`signOutEverywhere`: ローカル → hint → サーバーの順）、`redirect.ts`（`safeRedirect`。`new URL(value, origin)` で解決して origin を比較し、同一オリジンのパスだけを許す）。
- ルート: `routes/_authed.tsx` の `beforeLoad` が router context の hint を同期的に見て `/login` へ redirect し、component の `SyncGuard` が status の `unauthorized` / `forbidden` で `/login` / `/workspaces` へ遷移する。`/login`（既存セッションがあり hint の userId と一致すれば `redirect` 先へフルリロード、違えば `/workspaces` へ。OAuth の callback もここ）、`/workspaces`（一覧・作成・招待の受諾。選択は hint を書いて `/todo` へリロード）、`/invite/$id`（受諾 / 辞退）、`/todo/members`（メンバー一覧・招待リンク発行・取り消し・除名）。公開ページの `SignedIn` だけが Better Auth のセッションをネットワークで確認する。
- Service Worker の `navigateFallbackDenylist` は `/sync` と `/api` を含む。provider からの `/api/auth/callback/*` はトップレベルのナビゲーションであり、除外しないと precache の shell が返って往復が終わらない。

### ブラウザランタイム

- DB 名は `spa-template:<userId>:<workspaceId>`。`workspaceId` は Better Auth の organization id で、`userId` とともに session hint（`localStorage` の `spa-template:session`）から読む。user を名前に含めることで、同じブラウザで別アカウントがログインしても store と outbox を共有しない。
- `navigator.storage.persist()` は `apps/web/app/store/runtime.ts` が要求する。core の `adapters/indexeddb/` は `indexedDB` 以外の DOM API に触れない。
- ログアウト（`AppRuntime.logout()`）は `listIndexedDbWorkspaces(userId)` でこのユーザーの全 workspace DB を数え、各 `countUnprocessed` の pending + quarantined の合計が 0 でなければ `unsynced` を返して何もしない。`discardUnsynced: true` で `BrowserRuntime.destroy()`（接続を閉じて `deleteIndexedDb`）を実行し、残りの DB も削除する。他タブの接続は `versionchange` を受けて `blocking` で閉じ、再読み込みを促す。その後 hint を消し、最後にサーバーのセッションを終了する（到達不能なら Cookie の失効に任せる）。
- Service Worker は `registerType: "prompt"` とし、更新をユーザーに促す。
- UI は collection の live query だけを読む。リストは行 id の並びだけを購読し、行は自分の id で購読する。1 フィールドの変更はその行だけを再レンダリングする。
- collection は aggregate 単位で定義し、起動時にハイドレートするのは初期画面が必要とするものだけとする。
- 所有権: in-item の mutation（toggle、インライン rename）は行が所有する。delete は一覧が所有する（optimistic 削除で行が unmount されるため、行にエラー UI を置けない）。add はフォームが所有する。
- `apps/web/app/sync/` の runner は DOM 非依存で、visibility は関数として注入し、`main.tsx` が `visibilitychange` と `online` を配線する。

起動シーケンス:

1. `<head>` のインライン script が `localStorage` からテーマ設定を読み、bundle 到着前に app shell を正しい配色で描画する。
2. `main.tsx` が Service Worker を登録し（IDB を開く前に始めて precache を並走させる）、`localStorage` の session hint を読む。無ければ runtime を作らず公開ルート（`/login` / `/workspaces` / `/invite/$id`）だけを描画し、ログインフローが hint を書いてリロードする。
3. `createBrowserContainer(userId, workspaceId)` が DB を開き、`BrowserContainer` を組み立てる。
4. app shell を描画する。一覧領域だけが collection の ready を待つ。
5. `meta.cursor` があれば 6 へ進む。なければ `bootstrap` を実行する。`unreachable` なら空のローカルストアで 6 へ進み、status を `offline` にする。`401` / `403` も空のローカルストアで続行し、status を `unauthorized` / `forbidden` にする（`_authed` のガードがそれを見て `/login` / `/workspaces` へ遷移する）。bootstrap 後は `resync` で全タブが `TodoStore.reload()` する。
6. collection が `todoReader.findAll` でハイドレートする。
7. ルートが live query を購読して描画する。`cursor` がある場合、ここまでネットワークに触れない。
8. 全タブが `TabChannel` を購読し、`LeaderLock` を要求する。リーダーだけが relay ループと `subscribe` を開始する。

ミューテーションの経路:

```text
UI event
  → store が id を採番（create のみ）
  → createOptimisticAction.onMutate   collection を即時更新
  → mutationFn
      → usecase                        IDB tx: todos 更新 + outbox 追記
      → collection sync writer         確定値を write/commit し optimistic を解消
      → TabChannel                     changed {aggregateIds} と kick を送信
  → relay (leader tab, 非同期)          outbox claim → SyncGateway.push → finalize
```

ローカル書き込みが失敗した場合、`mutationFn` が throw して optimistic 状態が戻る。ブラウザ側の transport boundary はフォーム入力（`validator.ts`）と `validateSearch`（URL パラメータ）である。

`TabChannel` のメッセージ:

| メッセージ | 送信者 | 受信側の処理 |
| --- | --- | --- |
| `changed { aggregateIds }` | mutation または `applyRemoteChange` を commit したタブ | 該当行を IDB から再読し、collection の sync writer に write する（tombstone なら delete） |
| `kick` | mutation を commit したタブ | リーダーが relay tick を起動する |
| `status { state, pending, quarantined }` | リーダー | 同期インジケータを更新する。`state` は `online \| offline \| unauthorized \| forbidden \| outdated` |
| `handoff` | visible になったタブ | リーダーが hidden なら tick 完了後にロックを解放する |
| `resync` | bootstrap を終えたリーダー | 全行を再ハイドレートする |

### キーボードとパレット

- ショートカットとパレットは 1 つのプリミティブ `Command`（`apps/web/app/commands/registry.ts`）に載せる。コンポーネントは自分の状態で意味を持つコマンドだけを `useCommands` で登録する（選択中の行が `名前を変更` / `完了にする` / `削除` を、一覧が `j` / `k` を、シェルが `[` を登録する）。registry の内容がそのまま「今できること」であり、パレットは registry を並べるだけで文脈依存になる。
- キーを持たないコマンド（ログアウト、テーマ）はパレット専用、`hidden` のコマンド（`j` / `k` / `Escape`）はキーボード専用。
- コードの照合は `commands/chord.ts` の純粋関数。`"g h"` のような 2 文字シーケンスは prefix を 1 秒保持し、続きが無ければ prefix を捨てて 2 文字目を単独で照合する。`mod` は macOS で ⌘、他で Ctrl。`?` のような shift 付き記号は `event.key` の文字で照合し shift フラグを見ない。
- テキスト入力中（`input` / `textarea` / `contenteditable`、ただし checkbox 等は除く）は `whileTyping` のコマンド（⌘K）だけが発火する。`Enter` / `Space` はボタンやリンク上では要素自身の活性化に譲る。IME 変換中（`isComposing`）は無視する。
- 割り当て: `c` 新規作成（入力欄へフォーカス）、`j` / `k` / `↑` / `↓` 選択の移動、`e` / `Enter` 名前の変更、`x` 完了の切り替え、`⌫` / `Delete` 削除（確認なし。選択は隣の行へ移る）、`Escape` 選択解除、`[` サイドバー、`g h` / `g t` / `g a` 移動、`⌘K` / `?` パレット。
- 選択行は `store/todoListUi.tsx` の外部 store に置く。行は自分の `selected` フラグだけを購読し、選択の移動で再レンダリングされるのは出入りする 2 行だけ。行を所有しない場所からの操作は `intent`（`edit` は行が、`delete` は一覧が消費する）で所有者に依頼する。
- パレットは `cmdk` + Radix `Dialog`（`radix-ui`）。`shouldFilter={false}` にして `components/palette/search.ts` の正規化済み部分一致で絞り込み、Todo は先頭 10 件に制限する。collection 全体の live query はパレットが開いている間だけ購読する。何にも一致しない入力は「Todo として作成」になる。選んだアクションは `onCloseAutoFocus` で、ダイアログが消えてから実行する。閉じる前に実行すると、まだ生きている focus trap がインライン編集欄からフォーカスを奪い返す。

### テーマとモーション

- テーマは `store/theme.tsx` の `ThemeStore`（`light | dark | system`、`useSyncExternalStore` 互換）。`ThemeEnvironment` に localStorage / `matchMedia` / `<html data-theme>` と `<meta name="theme-color">` の書き込みを閉じ込め、テストは fake で回す。`system` のときだけ OS の変更に追随する。切り替えはパレットの `テーマ: ライト / ダーク / システムに合わせる`。
- ダークパレットは `tokens.css` の `:root[data-theme="dark"]` で neutral スケールを鏡写しにし、`neutral-50` が「ほぼ背景」、`neutral-900` が「ほぼ前景」の意味を両テーマで保つ。コンポーネントに `dark:` を足さない。Tailwind の `dark:` variant は `data-theme` を見るよう `@custom-variant` で定義する。
- `index.html` のインライン script と store のキー・値の一致は `store/__tests__/theme.test.ts` が `index.html` から script を取り出して jsdom で実行して固定する。
- モーショントークンは `styles/tokens.css`（`--speed-quick: .1s` / `--speed-regular: .25s` / `--speed-slow: .35s` / `--speed-exit: .15s` / `--ease-standard`）と `styles/theme.css` の `--animate-fade-in` / `fade-out` / `pop-in` / `slide-in-left`。keyframes は `opacity` と `transform` しか触らない。出現は `quick`、消失は `exit`。`prefers-reduced-motion` では全 speed を `0s` にし、クラス側も `motion-safe:` で付ける。

### ロードパス

- `index.html` の `<head>` に、bundle より先に走るインライン script とインライン `<style>` を置く。script は `localStorage["spa-template:theme"]` を読み（`light` / `dark` 以外は `prefers-color-scheme`）、`<html data-theme>` を設定する。`<style>` は shell が使うトークン（背景・前景・罫線）と `#root` に同梱した起動スケルトンのぶんだけを持ち、パレットの正本は `styles/tokens.css`。スケルトンは React の初回 render まで、つまり IDB を開く時間と初回起動の bootstrap の時間を埋める。メインの stylesheet は render-blocking の `<link rel="stylesheet">` だが、2 回目以降は Service Worker の precache から返る。
- フォントは `@fontsource-variable/inter` の latin 可変 woff2 1 本（`styles/fonts.css`、`font-weight: 100 900`、`font-display: swap`）。日本語はフォールバックの `Noto Sans JP`（システム）に任せ、Web フォントにしない。`body` の `font-family` / 背景 / 前景は `index.css` の `@layer base` で当てる。
- preload は `vite/preload.ts`（build 専用）。`transformIndexHtml` の `post` で bundle を走査し、html がまだ参照していない chunk 全部に `<link rel="modulepreload">`、`.woff2` に `<link rel="preload" as="font" crossorigin="anonymous">` を足す。Vite が入れるのは entry の静的 import ぶんだけで、`autoCodeSplitting` のルート chunk は `import()` が見つけた順に直列で取られるため。`crossorigin` が無いとフォントが二重取得になる。
- `build.target` は `baseline-widely-available`、`modulePreload.polyfill` は `false`。ES5 へのトランスパイルと polyfill は無く、`modulepreload` 非対応ブラウザではヒントが無視される。
- Service Worker は `vite-plugin-pwa`（`generateSW`、`registerType: "prompt"`、`injectRegister: false`）。`globPatterns` で JS / CSS / HTML / SVG / woff2 / manifest を全部 precache し、runtime caching は持たない。`navigateFallback` は `/index.html`、`navigateFallbackDenylist` は `/sync` と `/api`。登録は `main.tsx` が `virtual:pwa-register` の `registerSW` を `app/pwa/updateStore.ts` の `createAppUpdateStore` に渡して行う。store は `needRefresh` / `offlineReady` を公開し、`apply()` が waiting worker を有効化して再読み込み、`reload()` が `registration.update()` → 新 worker の到着を（上限付きで）待って `apply()`、来なければ素の再読み込みをする。`registerSW` の型は port（`RegisterServiceWorker`）で、`app/pwa/context.tsx` の既定値は no-op store。
- 更新の導線は 2 つ。`components/app/UpdatePrompt` が `needRefresh` でバナーとパレットのコマンド `新しいバージョンに更新` を出す（`offlineReady` の初回は「オフラインでも使える」の通知）。`SyncStatus` の `outdated`（`426`）は `update.reload()` を呼ぶ。素の `location.reload()` は precache 済みの古い shell を返すだけなので、先に worker の更新を取りにいく。
- 同期サーバーの静的配信は `/assets/*` に `public, max-age=31536000, immutable`、それ以外（`index.html`、`sw.js`、`manifest.webmanifest`、クライアントルートのフォールバック）に `no-cache` を付ける。
- manifest は `lang: "ja"`、アイコンは `public/icon.svg` 1 枚（`sizes: "any"`、`any` と `maskable`）。PNG の `apple-touch-icon` は無い。

## ライブラリ選定

| 役割 | 採用 | 備考 |
| --- | --- | --- |
| ビルド | Vite（Rolldown） | `build.target` を modern に絞り polyfill を捨てる |
| ルーター | `@tanstack/react-router` + `@tanstack/router-plugin` | `autoCodeSplitting: true`、`defaultPreload: "intent"` |
| reactive ストア | `@tanstack/db` / `@tanstack/react-db` | immutable 前提、live query、optimistic transaction |
| IndexedDB | `idb` | repository / UoW の抽象は自前にあるため schema 層は不要 |
| 同期サーバー | `hono` + `@hono/node-server` | fetch 標準、WebSocket 組み込み、静的配信 |
| 認証 | `better-auth`（`organization` plugin） | セッション、OAuth、workspace = organization |
| PWA | `vite-plugin-pwa` | precache と更新プロンプト |
| コマンドパレット | `cmdk` + `radix-ui` | 検索対象は collection |
| バリデーション | `zod` | IDB 行と同期ペイロードを境界で検証 |
| テスト | `vitest` + `fake-indexeddb` | IDB adapter を Node で integration test |

### 採用しないもの

- `@tanstack/browser-db-sqlite-persistence` — SQLite WASM + OPFS 前提で IndexedDB 実装がない
- `@tanstack/offline-transactions` — outbox が entity 書き込みと同一トランザクションにならない
- MobX — mutable なオブジェクトプール前提で immutable な domain 方針と衝突する
- Web Worker（Comlink）— 現在の規模では不要
- 外部 sync engine（ElectricSQL / PowerSync / Zero）— `SyncGateway` が port なので後から差し替え可能

## スコープ外と未決

- 招待メールの送信、パスワードリセット、メール検証は無い。`sendInvitationEmail` が接続点。
- `pruned_seq` はサーバー全体で 1 つであり、他 workspace の tombstone が prune されても古い cursor の replica は bootstrap し直す（安全側）。
- `index` chunk は 700 KB 超（react-dom・TanStack DB・zod・core・cmdk・radix）で Vite の警告が出る。パレットを `lazy()` で分けても `modulepreload` で並列に取られるため初回表示には効かない。対処は未決。
- 同期サーバーの水平スケール、Turso（remote libSQL）モードの検証はスコープ外。

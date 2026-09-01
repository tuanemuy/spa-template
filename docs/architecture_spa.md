# ADR: IndexedDB を中心に据えたローカルファースト SPA への移行

Status: Accepted (2026-09-01)

参考: `logs/20260901-how-is-linear-so-fast.md`

## 目的

UI が参照するデータベースをブラウザ内（IndexedDB）に置き、ミューテーションをローカルに適用してから非同期にサーバーへ同期する。ネットワークをユーザーの体感から消す。

## 決定

- CSR のみの SPA にする。SSR / RSC / server function は廃止する。
- UI が読む正本は IndexedDB とし、その上に TanStack DB collection をハイドレートして描画する。UI は IDB を直接読まない。
- ミューテーションは既存の usecase をブラウザ内で実行し、entity の書き込みと outbox への追記を同一 IDB トランザクションで行う。
- outbox はリーダータブの relay ループが同期サーバーへ送る。サーバーは同じ domain コードで event を適用し、他クライアントへ配信する。
- 同期は state-based とする。サーバーは aggregate ごとの最新 snapshot と単調増加の `sync_seq` を持つ。クライアントは行ごとに `syncSeq`、全体に `cursor` を持ち、snapshot を取り込んで自分の pending event をその上にリベースする。
- 競合の意味論は domain の純粋関数 `applyTodoEvent` が決める。同期層は順序と配送だけを担う。
- 同期サーバーは単一プロセス・単一ライターで動かす。水平スケールはスコープ外。
- タブ間の変更通知は BroadcastChannel で行う。IndexedDB は永続化のみを共有する。
- IndexedDB は workspace ごとに分離し、起動時に `navigator.storage.persist()` を要求する。
- 静的アセットと同期 API は同一オリジンで配信する。
- hexagonal 構成と UoW・outbox・port 群を維持し、同期に必要な操作を port に追加する。

## 対応表

| Linear の要素 | 現行の対応物 | 移行後 |
| --- | --- | --- |
| ブラウザ内 DB | `TodoRepository` port + libSQL adapter | `adapters/indexeddb/` |
| IDB トランザクション | `UnitOfWorkProvider.run(fn)` | 1 UoW = 1 IDB `readwrite` トランザクション |
| トランザクションキュー | Outbox + `processOutboxEvents` | outbox を IDB に置き（`autoIncrement` で挿入順を固定）、relay をリーダータブで回す |
| 楽観的ミューテーション | `useOptimistic` 三層構成 | TanStack DB `createOptimisticAction` + ローカル書き込み |
| 衝突検知 | `Version` (OCC) | サーバー内部の並行リクエスト同士の整合性にのみ使う。クライアント間の競合は意図のリベースで解く |
| ID のクライアント採番 | `IdGenerator` port | `uuid` の `v7` をブラウザでそのまま使う。`createTodo` の id は呼び出し側が採番して渡す |
| MobX オブジェクトプール（プロパティ単位の observable） | なし | TanStack DB collection + 行単位の live query |
| 冪等な消費 | `IdempotencyStore` port | サーバーの `processed_events` で event id による重複排除 |
| Sync engine のロールバック | なし | `rejected` 応答に同梱された `SyncChange` を `applyRemoteChange` で適用 |
| 認証のショートカット | なし | セッション検証ではなく `meta.cursor` の有無で描画可否を決める。`401` は最初の同期リクエストで受ける |
| Web Worker 上の sync engine | なし | 採用しない。`adapters/indexeddb/` と `application/sync/` は DOM 非依存に保ち、後から worker へ移せる構造にする |

## 残す・消す・新設

### 残す

- `packages/core/src/domain/` 全体
- `packages/core/src/application/` の usecase・ports・errors・events・workers（`processOutboxEvents` / `pruneOutbox`）
- `packages/core/src/adapters/libsql/` と `adapters/node/`（同期サーバーの永続化と in-process relay）
- `packages/core/src/lib/`
- domain / application の unit test と libSQL の integration test
- Biome / vitest / tsgo のツーリング

### 消す

- `apps/web/app/server.*.ts`、`apps/web/app/worker/`
- `apps/web/app/presentation/` のうち server function 前提のもの（`serverAction.ts`、`errorResponseMiddleware.ts`、`appServerErrorAdapter.ts`、`head.ts`、`pagination.ts`）
- `apps/web/app/components/todo/**/action.ts`、`routes/todo/-action.tsx`、`TodoList`（RSC）
- `packages/core/src/application/di/containerStore.ts`
- `packages/core/src/application/todo/listTodos.ts`、`TodoRepository.findPage`、`domain/common/pagination.ts`
- `packages/core/src/config.ts` と `AppConfig`（SSR head 用）
- `@tanstack/react-start`、`@vitejs/plugin-rsc` への依存

### 新設

- `packages/core/src/domain/todo/applyEvent.ts` — `TodoTombstone`、`TodoState`、`applyTodoEvent`
- `packages/core/src/adapters/indexeddb/` — `client`（`idb` ラッパーとスキーマ / upgrade）、`todoRepository`、`outboxRepository`、`syncMetaRepository`、`unitOfWork`
- `packages/core/src/application/sync/` — `gateway`（`SyncGateway` port、`SyncChange`、`SYNC_PROTOCOL_VERSION`）、`applyPushedEvent`（サーバー側の適用）、`applyRemoteChange`、`bootstrap`、`relayDispatcher`（`SyncGateway.push` を `EventDispatcher` に写す）
- `packages/core/src/application/di/browser.ts` — `BrowserContainer`
- `packages/core/src/application/di/syncServer.ts` — 同期サーバー用コンテナ（`serverNode.ts` を改名・縮小）
- `apps/web/app/store/` — TanStack DB collection、custom sync（IDB → collection）、optimistic action
- `apps/web/app/sync/` — `LeaderLock` / `TabChannel` port とその Web Locks / BroadcastChannel 実装、`RelayTrigger` の BroadcastChannel 実装、relay runner、接続状態の公開
- `apps/sync-server/` — Hono + `@hono/node-server` の同期サーバー。本番では `apps/web/dist` の静的配信も担う

### 変更する usecase

- `CreateTodoInput` に `id: string` を追加する。採番は呼び出し側（ブラウザでは store、サーバーでは `applyPushedEvent`）が行い、usecase は `TodoId.create` で検証するだけとする。
- その他の usecase は変更しない。

### コンテナ

- `RequestContainer` から `config` を外す。
- `RelayContainer = SharedDeps & { outboxRepository }` を切り出し、`processOutboxEvents` と `pruneOutbox` はこれを受け取る。`WorkerContainer` は `RelayContainer & { idempotencyStore }` とする。
- `BrowserContainer = RequestContainer & RelayContainer & { todoRepository, syncMetaRepository }` とする。`todoRepository` は collection のハイドレートと `changed` 受信時の再読に使う read-only 参照。

## ドメインの追加

### Tombstone

```ts
type TodoTombstone = Readonly<{ id: TodoId; deletedAt: Date; version: Version }>;
type TodoState = Todo | TodoTombstone;
```

`TodoRepository.delete` は両 adapter とも soft delete で、行を `TodoTombstone` に置き換える。`findById` / `findAll` は tombstone を除外する。

### `applyTodoEvent`

```ts
type ApplyResult =
  | { kind: "applied"; state: TodoState; eventDrafts: readonly EventDraft<TodoEvent>[] }
  | { kind: "noop" }
  | { kind: "missing" };

function applyTodoEvent(current: TodoState | null, event: TodoEvent, now: Date): ApplyResult;
```

| event | `current` | 結果 |
| --- | --- | --- |
| `todo.created { title }` | `null` | `applied`。`createdAt` / `updatedAt` は `event.occurredAt` |
| `todo.created` | `Todo` / tombstone | `noop` |
| `todo.toggled { completed }` | `Todo` | 既にその状態なら `noop`。それ以外は `Todo.complete` / `Todo.reopen` |
| `todo.renamed { title }` | `Todo` | 同じ title なら `noop`。それ以外は `Todo.rename` |
| `todo.deleted` | `Todo` | `applied`（tombstone）。`deletedAt` は `now` |
| `toggled` / `renamed` / `deleted` | tombstone | `noop` |
| `toggled` / `renamed` / `deleted` | `null` | `missing` |

`now` は呼び出し側の `Clock` で、`created` 以外の `updatedAt` に使う。サーバーの適用とクライアントのリベースは同じ関数を使う。

### 並び順

一覧の並び順は `id` の降順とする。UUIDv7 が作成時刻を符号化しているため `createdAt` に依存しない。

## ブラウザ側の構成

### レイヤー配置

```text
apps/web/app/
  routes/            TanStack Router (file-based, CSR)
  components/        UI
  store/             TanStack DB collection + optimistic actions   ← presentation
  sync/              leader lock, tab channel, relay runner, status ← presentation
  presentation/      validator, errorDisplay など残るユーティリティ
packages/core/src/
  adapters/indexeddb/                                              ← adapter
  application/sync/                                                ← application
  application/di/browser.ts
```

TanStack DB は UI が購読する read model であり presentation 層に属する。domain / application からは参照しない。collection の行型は `TodoView` とし、ハイドレートと再読は `toTodoView` を通す。

### ストレージ

- DB 名は `spa-template:<workspaceId>`。認証導入までは `workspaceId = "local"`。
- 起動時に `navigator.storage.persist()` を要求する。拒否された場合も動作は変えない。
- ログアウトは `countPending() === 0` を条件に DB を削除する。pending がある場合は同期完了を待つか、quarantine を含む全 pending の破棄を明示的に選ばせる。
- `todos` ストア: `{ id, title, status, version, createdAt, updatedAt, deletedAt, syncSeq }`。`deletedAt` が非 null の行が tombstone。ローカルで作成した行の `syncSeq` は `0`。ローカルの mutation は `syncSeq` を変えない。
- `outbox` ストア: key は `seq`（`autoIncrement`）。`{ seq, id, type, payload, occurredAt, aggregateId, createdAt, attempts, claimedAt, claimedBy, nextAttemptAt, processedAt, failedAt, lastError }`。index は `id`（unique）と `aggregateId`。順序は常に `seq` とし、`createdAt` を順序に使わない。
- `meta` ストア: `{ cursor: number | null }`。

### スキーマ更新

- IDB の version はスキーマ変更ごとに上げ、`openDB` の `upgrade` で移行する。
- `blocking` を受けた接続は閉じ、アプリを `reloadRequired` にして再読み込みを促す。`blocked` は 1 秒間隔で再試行する。
- Service Worker は `registerType: "prompt"` とし、新しい SW が waiting になったら更新を促す。更新は `updateSW()` の後にリロードする。
- 同期 API は `X-Sync-Protocol: <SYNC_PROTOCOL_VERSION>` ヘッダを要求する。不一致は `426`。クライアントは `426` で status を `outdated` にし、relay を止め、SW 更新とリロードを促す。

### 起動シーケンス

1. `<head>` のインライン script が `localStorage` からテーマ設定を読み、bundle 到着前に app shell を正しい配色で描画する。
2. `createBrowserContainer(workspaceId)` が `idb` で DB を開き、`BrowserContainer` を組み立てる。`navigator.storage.persist()` を要求する。
3. app shell を描画する。一覧領域だけが collection の ready を待つ。
4. `meta.cursor` があれば 5 へ進む。なければ `bootstrap` を実行する。完了まで一覧はスケルトンを表示する。`unreachable` なら空のローカルストアで 5 へ進み、status を `offline` にする。`401` なら status を `unauthorized` にしログインへ遷移する。`bootstrap` は `online` イベントと relay tick で `cursor` が入るまで再試行する。
5. custom collection が `sync` の中で `todoRepository.findAll` を呼び、`begin / write / commit / markReady` でハイドレートする。
6. ルートが live query を購読して描画する。`cursor` がある場合、ここまでネットワークに触れない。
7. 全タブが `TabChannel` を購読し、`LeaderLock` を要求する。リーダーだけが relay ループと `SyncGateway.subscribe` を開始し、取得直後に relay tick を 1 回走らせる。

### 描画粒度

- リストコンポーネントは行 id の並びだけを購読する。`select` で `id` だけを射影し、他フィールドの変更で再 emit されないことを保証する。
- 行コンポーネントは自分の id で live query を購読する。1 フィールドの変更はその行だけを再レンダリングし、リストと他の行は巻き込まない。
- collection は aggregate 単位で定義し、個別に遅延ハイドレートできる構造にする。起動時にハイドレートするのは初期画面が必要とする collection だけとする。

### ミューテーションの経路

```text
UI event
  → store が id を採番（create のみ、idGenerator.next()）
  → createOptimisticAction.onMutate   collection を即時更新（同期的）
  → mutationFn
      → usecase (例 changeTodoStatus)  IDB tx: todos 更新 + outbox 追記
      → collection sync writer         確定値を write/commit し optimistic を解消
      → TabChannel                     changed {aggregateIds} を送信
      → RelayTrigger.kick()            リーダーへ kick を送信
  → relay (leader tab, 非同期)          outbox claim → SyncGateway.push → finalize
```

`ServiceArgs` の `container` に `BrowserContainer` を渡す。ブラウザ側の transport boundary はフォーム入力（`validator.ts`）と `validateSearch`（URL パラメータ）である。

### タブ間の伝播

`TabChannel` のメッセージは 4 種類とする。`kick` は `RelayTrigger` の BroadcastChannel 実装が送る。

| メッセージ | 送信者 | 受信側の処理 |
| --- | --- | --- |
| `changed { aggregateIds }` | mutation を commit したタブ、`applyRemoteChange` を commit したリーダー | 該当行を `todoRepository.findManyIncludingDeleted` で再読し、`toTodoView` を通して collection の sync writer に write する（tombstone なら delete） |
| `kick` | mutation を commit したタブ（`RelayTrigger`） | リーダーが relay tick を起動する |
| `status { state, pending, quarantined }` | リーダー | 同期インジケータを更新する。`state` は `online | offline | unauthorized | outdated` |
| `handoff` | visible になったタブ | リーダーが hidden なら現在の tick 完了後にロックを解放する |

### Unit of Work の不変条件

- 1 UoW は `todos` と `outbox` にまたがる 1 つの IDB `readwrite` トランザクションである。`run(fn)` の内部で IDB 以外の Promise を `await` してはならない。この制約を `UnitOfWorkContext` の JSDoc に明記する。
- 読み取りはトランザクション内で即時に実行し、書き込みは `PendingBatch` に溜める。`fn` が解決したら、溜めた書き込みと outbox 行を同じトランザクションに発行し、commit を待って `run` を解決する。
- `fn` が throw した場合、または書き込みの発行が失敗した場合は `tx.abort()` を呼んでから rethrow する。
- OCC は `findById` で読んだ `version` と `save` 時点の格納値を同一トランザクション内で比較する。IDB は同一ストアへの `readwrite` を直列化するため `ConflictError` は発生しない。クライアントの `version` はローカル専用であり同期には使わない。

### Outbox と relay

- `OutboxRepository` に `countPending()`、`listQuarantined()`、`findPendingByAggregate(aggregateId)`、`discardQuarantined(aggregateId)`、`requeueQuarantined(aggregateId)`、`pruneQuarantined(olderThan)` を追加する。
- `claimPending` は挿入順を保証する。IDB adapter は `seq`、libSQL adapter は `(created_at, id)` を挿入順とする。
- `claimPending` は aggregate 単位で扱う。ある aggregate の先頭の未 processed 行が due でない（`nextAttemptAt > now`）か quarantine 済みなら、その aggregate の行は返さない。`limit` に達しても最後の aggregate の pending 行をすべて含めてから返す。同一 aggregate の event はバッチを跨がない。
- quarantine は常に aggregate 単位で行う。1 行が quarantine になったら同一 aggregate の未 processed 行もすべて quarantine する。
- `requeueQuarantined(aggregateId)` は該当 aggregate の quarantine 行の `attempts` を `0` に戻し、`failedAt` / `nextAttemptAt` / `lastError` を消す。`discardQuarantined(aggregateId)` は該当行を削除し、`applyRemoteChange` の手順 3 で該当 aggregate を再計算する。
- relay は `processOutboxEvents` を使い、dispatcher は `relayDispatcher` とする。サーバーの per-event 結果は次のとおり `EventDispatchOutcome` に写す。

| サーバー結果 | `EventDispatchOutcome` | `finalize` |
| --- | --- | --- |
| `applied` / `noop` | `success` | `processed` |
| `retryable` | `failure` | `attempts + 1`、backoff。`maxAttempts` 超で quarantine（aggregate 単位） |
| network error / timeout / 応答なし | `unreachable` | `released`。`attempts` と `nextAttemptAt` は変えず claim だけ解放する |
| `rejected { reason, change }` | `permanent { detail: change }` | `attempts` に関係なく quarantine（`nextAttemptAt: null`、aggregate 単位） |
| `401` | 全行 `unreachable` | `released`。dispatcher は status を `unauthorized` にし、relay ループは次の tick 前に停止する |
| `426` | 全行 `unreachable` | `released`。dispatcher は status を `outdated` にし、relay ループは次の tick 前に停止する |

- `FinalizeOutboxArgs` は `{ processed, failures, released, now }`。`OutboxFailure` は `{ id, error, nextAttemptAt }`。
- `processOutboxEvents` のバッチループは `success` と `permanent` の合計が `0` のバッチで終了する。
- `processOutboxEvents` は `finalize` 完了後に `options.onFinalized({ permanent })` を呼ぶ。relay runner はここで `permanent.detail` を `applyRemoteChange(change, { advanceCursor: false })` に流す。
- `retryable` の既定値は `maxAttempts: 10`、backoff は `min(2^(attempts-1) × 2s, 5min)`。
- relay の起動契機は `kick` の受信、ロック取得直後、`online` イベント、WebSocket 再接続、60 秒のフォールバックポーリングの 5 つとする。
- `pruneProcessed`（7 日）、`pruneQuarantined`（30 日）、tombstone の削除（`deletedAt` から 30 日、`syncSeq > 0` の行のみ）はリーダーの relay tick に載せる。

### quarantine の UI

- quarantine は aggregate ごとに「同期できなかった変更」として一覧に出す。各項目は「再試行」（`requeueQuarantined`）と「破棄」（`discardQuarantined`）を持つ。
- `status.quarantined > 0` の間はインジケータに件数を出す。

### リーダー選出

- `LeaderLock` の実装は Web Locks API `navigator.locks.request("sync-relay")`。タブの終了・クラッシュ時の解放はブラウザに任せる。
- リーダーは tick ごとに `navigator.locks.query()` で自分が holder であることを確認し、違えばループを止める。
- visible になったタブは `handoff` を送る。hidden のリーダーは現在の tick 完了後にロックを解放し、再度ロックを要求する。`handoff` から 5 秒以内にロックを取得できなかった visible タブは `steal: true` で要求する。
- リーダーは `freeze` イベント（Page Lifecycle API）でロックを解放し、`resume` で再要求する。

### サーバーからの変更の取り込み

同期の単位は `SyncChange = { seq, aggregateId, snapshot: TodoSnapshot | null }` とする。`snapshot === null` は tombstone を表す。`seq` / `aggregateId` の契約は固定し、大きな aggregate を扱う場合は `snapshot` と並列に `patch` を追加する。

購読手順は次の順とする。切断後の再接続も同じ手順で行う。

1. `SyncGateway.subscribe()` で WebSocket を張り、受信した変更をバッファする。
2. `SyncGateway.pull(since = cursor)` で差分を取得し `applyRemoteChange` に流す。
3. バッファを `seq` 順に並べ、`seq > cursor` のものを適用する。以降は WebSocket の受信をそのまま適用する。

WebSocket が切断されている間、リーダーは 30 秒ごとに `pull` する。

`applyRemoteChange(change, { advanceCursor })` は `todos` / `outbox` / `meta` にまたがる 1 つの IDB トランザクションで次を行う。

1. `todos` の行を読む。`change.seq < row.syncSeq` なら何もしない。
2. `snapshot` から `TodoState` を作り（`null` なら tombstone、それ以外は `Todo.reconstruct`）、OCC を経由しない `replace` で `syncSeq = change.seq` として書く。
3. `findPendingByAggregate` で未 processed かつ未 quarantine の outbox 行を `seq` 順に取り、`todoEventDecoders` で decode して `applyTodoEvent` で畳み込む。`missing` は捨てる。結果を `replace` で書く（`syncSeq` は変えない）。`eventDrafts` は outbox に追加しない。
4. `advanceCursor` が真なら `meta.cursor = max(cursor, seq)` にする。

commit 後に `changed { aggregateIds }` を broadcast する。

自分が push した event の echo も同じ経路で適用する。pending 中はリベースが吸収し、ack 後は `updatedAt` と `version` がサーバー値に揃う。

### bootstrap

1. `SyncGateway.pull(since = 0, limit)` を `hasMore` が偽になるまで繰り返し、変更をメモリに集める。
2. 1 つの IDB トランザクションで `todos` を全消去し、集めた snapshot を `syncSeq` 付きで書き、`meta.cursor` を最後のレスポンスの `cursor` にし、pending outbox 行を持つ全 aggregate を `applyRemoteChange` の手順 3 でリベースする。
3. commit 後に collection を再ハイドレートし、`changed` を broadcast する。

途中で失敗したら `todos` と `cursor` に触れず終了する。サーバーが `410` を返した場合も同じ手順でやり直す。outbox は保持する。

### エラーとロールバック

ローカル書き込みが失敗した場合、`mutationFn` が throw して TanStack DB が optimistic 状態を戻す。エラー表示は既存の `SerializedError` / `displayError` を使う。

push の結果は event ごとに次のとおり扱う。

| 結果 | relay の扱い | UI |
| --- | --- | --- |
| `applied` / `noop` | processed | なし |
| `retryable` | backoff 付きリトライ、`maxAttempts` 超で quarantine | pending のまま |
| `unreachable` | claim 解放。`online` / 再接続で kick | offline 表示 |
| `rejected` | quarantine（同一 aggregate へカスケード）。同梱の `change` でローカルをロールバック | 「同期できなかった変更」に追加 |
| `unauthorized` | relay 停止 | ログインへ遷移 |
| `outdated` | relay 停止 | 更新とリロードを促す |

## 競合解決

event は意図であり、サーバーは受け取った event を現在のサーバー状態に対して `applyTodoEvent` で適用する。既存の domain event は set 意味論なのでそのまま使う。

| event | 同じ aggregate への他の変更との関係 |
| --- | --- |
| `todo.created` | 同 id が既にあれば no-op |
| `todo.toggled` | 既にその状態なら no-op。rename と可換 |
| `todo.renamed` | rename 同士のみが競合。サーバー到着順（`sync_seq`）の LWW |
| `todo.deleted` | 削除済みなら no-op。後から届く rename / toggle は no-op |
| `toggled` / `renamed` / `deleted` で id が未作成かつ tombstone なし | `retryable`。`created` の到着を待つ |

- `expectedVersion` の一致はクライアント間の競合判定に使わない。
- 1 event = 1 UoW とする。複数 aggregate にまたがる mutation はサーバー側でアトミックにならない。

## 同期サーバーの構成

`apps/sync-server/` に Hono アプリを置き、`@hono/node-server` v2 の組み込み WebSocket を使う。永続化は libSQL adapter と `LibsqlUnitOfWorkProvider` を使う。

### 配置

- 本番は `apps/sync-server` が `apps/web/dist` を静的配信し、`/sync/*` を同一オリジンで提供する。
- 開発は Vite dev server が `/sync` を `apps/sync-server` へプロキシする。
- セッショントークンは HttpOnly Cookie に置き、WebSocket も同じ Cookie で認証する。

### 不変条件

- 同期サーバーは 1 プロセスで動かし、push の適用は `withWriteLock` で直列化する。
- `sync_seq` の採番と行の書き込みは同一トランザクションで行う。
- WebSocket への配信は commit 後に commit 順で行う。プロセス内の emitter を使い、接続は購読者として登録してから応答を返す。

### スキーマ

- `todos` に `deleted_at`（tombstone）と `sync_seq` を追加する。`sync_seq` は書き込みごとに `sync_counter` テーブルから採番する。
- `processed_events (event_id, processed_at)` を追加する。
- `sync_counter` に `pruned_seq` を持つ。

### port の追加

- `TodoRepository.delete` は soft delete。`findById` / `findAll` は tombstone を除外する。
- `TodoRepository.findByIdIncludingDeleted(id): Promise<Versioned<TodoState> | null>`。
- `TodoRepository.findManyIncludingDeleted(ids): Promise<ReadonlyMap<TodoId, TodoState>>`（read-only）。
- `TodoRepository.findAll(): Promise<readonly Todo[]>`（read-only、`id` 降順）。
- `TodoRepository.replace(state: TodoState, syncSeq: number)`。OCC を経由しない。
- `TodoRepository` の JSDoc を更新し、read-only 参照は `findManyIncludingDeleted` と `findAll` の 2 つに限ると明記する。
- `UnitOfWorkContext.markProcessed(eventId)`。`processed_events` への書き込みを apply と同一トランザクションに入れる。既存の `IdempotencyStore` port は consumer スコープ用として残す。

### エンドポイント

全エンドポイントは `X-Sync-Protocol` ヘッダを要求し、不一致は `426` を返す。

- `POST /sync/push` — event の配列を受け取り、配列順に 1 件ずつ `applyPushedEvent` を実行する。レスポンスは event ごとに `{ id, result }` で、`result` は `applied | noop | retryable { reason } | rejected { reason, change }`。`change` は該当 aggregate の現在の `SyncChange`（行がなければ `snapshot: null`、`seq` は最新の `sync_seq`）。
- `GET /sync/pull?since=<seq>&limit=<n>` — `since` より大きい `sync_seq` の行を `sync_seq` 昇順で `{ changes, cursor, hasMore }` として返す。`cursor` はサーバーの現在の最大 `sync_seq`。`since = 0` は bootstrap で tombstone を除外する。`0 < since < pruned_seq` は `410`。`limit` の上限は 500。
- `GET /sync/ws` — 接続後、commit ごとに `SyncChange` を配信する。過去分の再送はしない。

認証はスコープ外とする。`401` は `SyncGateway` のエラー経路で受け、relay 停止とログイン遷移につなげる。認証を導入する際は `applyPushedEvent` の手順 2 に actor の検証を加える。

### `applyPushedEvent`

1 event = 1 UoW。

1. `event.id` が `processed_events` にあれば `noop`。
2. `findByIdIncludingDeleted` で現在の状態を読む。
3. `applyTodoEvent(current, event, clock.now())` を適用する。`missing` は `retryable`。`applied` は `insert` / `save` / `replace` で書き、`eventDrafts` をサーバーの outbox に入れる（既存の relay / consumer 用。WebSocket 配信とは独立）。
4. `markProcessed(event.id)`。

エラーは次のとおり `result` に写す。

| エラー | `result` |
| --- | --- |
| `BusinessRuleError` | `rejected(business)` |
| `ConflictError`、`SystemError`、想定外の throw | `retryable`（ログに残す） |

### バリデーション

1. envelope（Hono handler）— `events` は配列かつ長さ 100 以下、ボディサイズ上限。違反は `400` でリクエスト全体を拒否する。
2. event（Hono handler）— `todoEventDecoders` と共有する zod スキーマを `type` の discriminated union にして 1 件ずつ検証する。`{ id: uuid v7, type, aggregateId, occurredAt: iso datetime, payload }` の形、`aggregateId === payload.todoId`、`IdGenerator.validate` を見る。違反はその event だけ `rejected(validation)` にする。`occurredAt` が `now - 30日` より古い event は `rejected(stale)`。`now` より未来の `occurredAt` は `now` に丸める。
3. domain（`applyPushedEvent`）— `TodoTitle.create` などの `BusinessRuleError` は `rejected(business)`。

### 保持と prune

サーバーの prune tick で次を削除する。

- outbox の processed 行: 7 日
- `processed_events`: 30 日（`rejected(stale)` の閾値と同じ値）
- tombstone: `deleted_at` から 30 日。削除した最大の `sync_seq` を `sync_counter.pruned_seq` に記録する

## ライブラリ選定

| 役割 | 採用 | 備考 |
| --- | --- | --- |
| ビルド | Vite 8（Rolldown） | `build.target` を modern に絞り polyfill を捨てる |
| ルーター | `@tanstack/react-router` + `@tanstack/router-plugin`（`autoCodeSplitting: true`、`defaultPreload: "intent"`） | ルート単位で chunk 分割 |
| reactive ストア | `@tanstack/db` / `@tanstack/react-db` | immutable 前提、live query、optimistic transaction |
| IndexedDB | `idb` | repository / UoW の抽象は自前にあるため schema 層は不要 |
| 同期サーバー | `hono` + `@hono/node-server` | fetch 標準、WebSocket 組み込み、静的配信 |
| PWA | `vite-plugin-pwa` | Phase 6 の precache。`registerType: "prompt"` |
| コマンドパレット | `cmdk` | 検索対象は collection |
| バリデーション | `zod` | IDB 行と同期ペイロードを境界で検証 |
| テスト | `vitest` + `fake-indexeddb` | IDB adapter を Node で integration test |

### 採用しないもの

- `@tanstack/browser-db-sqlite-persistence` — SQLite WASM + OPFS 前提で IndexedDB 実装がない
- `@tanstack/offline-transactions` — outbox が entity 書き込みと同一トランザクションにならない
- `sonnes/indexeddb-collection` — 成熟度不足
- MobX — mutable なオブジェクトプール前提で immutable な domain 方針と衝突する
- Web Worker（Comlink）— 現在の規模では不要
- 外部 sync engine（ElectricSQL / PowerSync / Zero）— `SyncGateway` を port にしてあるため後から差し替え可能

### 検証したバージョン（2026-09-01 時点）

- `@tanstack/db` 0.8.5 / `@tanstack/react-db` 0.1.95（beta）
- `@tanstack/react-router` 1.170.x / `@tanstack/router-plugin` 1.168.x
- `idb` 8.0.3、`fake-indexeddb` 6.2.5
- `vite-plugin-pwa` 1.3.0
- `@hono/node-server` v2

TanStack DB は Phase 2 の walking skeleton で custom collection の sync API を検証してから確定する。合わなければ `apps/web/app/store/` の中だけを Jotai `atomFamily` 実装に差し替える。

## 移行フェーズ

各フェーズの終わりで `pnpm typecheck && pnpm lint:fix && pnpm format && pnpm test:unit` を通し、commit する。

### Phase 1: 刈り込み（完了）

Cloudflare / Durable Objects / AWS / GCP のランタイム、`infra/`、Workers pool の vitest 設定を削除し、`packages/core` を domain / application / lib / adapters(libsql, node) の状態にした。

### Phase 2: walking skeleton

`domain/todo/applyEvent.ts` と port の追加、`CreateTodoInput.id`、`adapters/indexeddb/`（`client`・`todoRepository`・`outboxRepository.save`・`syncMetaRepository`・`unitOfWork`）、`di/browser.ts` を実装し、`apps/web` を TanStack Router 単体の CSR に組み替える。DB 名を `workspaceId` で分け、`navigator.storage.persist()` を要求し、`blocking` でのリロードを入れる。起動 → IDB からハイドレート → 一覧描画 → toggle が `todos` と `outbox` に同一トランザクションで書かれる → リロードしても残る、を縦に通す。TanStack DB の custom collection と `createOptimisticAction` を検証し、ストア選定を確定する。`fake-indexeddb` で adapter の integration test と `applyTodoEvent` の unit test を書く。次をテストで固定する。

- 行単位の live query で 1 行の toggle が他の行を再レンダリングしないこと
- `id` だけを射影した list query が title の変更で再 emit しないこと
- `fn` の throw で UoW が abort し、`todos` と `outbox` のどちらにも書き込みが残らないこと
- outbox の `seq` が挿入順に単調増加すること

### Phase 3: 全ミューテーションと outbox

add / rename / delete（soft delete）を移植する。IDB 版 `OutboxRepository` の残り（`claimPending` の aggregate 境界と due 判定、`finalize` の `released`、aggregate 単位の quarantine、`countPending` / `listQuarantined` / `findPendingByAggregate` / `discardQuarantined` / `requeueQuarantined` / `pruneQuarantined`）と `EventDispatchOutcome` の 4 値化、`onFinalized` を実装する。`LeaderLock` / `TabChannel` port と実装、`RelayTrigger` の BroadcastChannel 実装、`handoff` と `steal` の timeout、`freeze` / `resume`、`changed` / `kick` / `status`、quarantine の UI、pending 条件付きのログアウトを実装し、2 タブ間で mutation が伝播することを確認する。`SyncGateway` は常に `unreachable` を返す null adapter で動かし、pending インジケータと `online` 契機の kick を確認する。port の fake で relay runner を Node でテストする。次をテストで固定する。

- 先頭行が backoff 中の aggregate が `claimPending` に含まれないこと
- 1 行の quarantine が同一 aggregate の後続行に及ぶこと
- `requeueQuarantined` 後に挿入順で再送されること

### Phase 4: 同期サーバー

`apps/sync-server` を作り、tombstone・`sync_seq`・`processed_events`・`pruned_seq` を libSQL schema に足して push / pull / ws と静的配信、Vite のプロキシを実装する。`applyPushedEvent`・`relayDispatcher`・HTTP 版 `SyncGateway`・`bootstrap`・`applyRemoteChange`・`X-Sync-Protocol` を実装して、2 タブ・2 ブラウザで変更が伝播することを確認する。次をテストで固定する。

- toggle × rename の可換、rename × rename の LWW、delete 優先
- `rejected` の quarantine、カスケード、`change` によるロールバック（cursor が進まないこと）
- `unreachable` が `attempts` を増やさないこと、`401` で relay が止まること、`426` で status が `outdated` になること
- ws 先行購読 → pull → バッファ適用で取りこぼしがないこと
- 購読者登録と commit の競合で配信が漏れないこと
- `seq < syncSeq` の change が無視されること
- 自分の echo を適用しても pending が消えないこと
- `created` → `renamed` が同一バッチで配列順に適用されること
- 初回起動がオフラインでも操作でき、後の bootstrap で pending が再適用されること
- bootstrap 中の `401` でログインへ遷移すること
- `410` からの bootstrap やり直し
- 並行 push の `ConflictError` が `retryable` になること
- `occurredAt` が 30 日より古い event が `rejected(stale)` になること

### Phase 5: 速さのデザイン

1 文字 / 2 文字のキーボードショートカット、`cmdk` のコマンドパレット、`tokens.css` へのアニメーショントークン（`--speed-quick: .1s` / `--speed-regular: .25s` / `--speed-slow: .35s`、`transform` と `opacity` のみ）を入れる。

### Phase 6: ロード最適化

app shell CSS の `<head>` インライン化、テーマの事前適用、可変フォント 1 本化（`font-display: swap`、preload に `crossorigin="anonymous"`）、`vite-plugin-pwa` による precache と更新プロンプト、ルート chunk の `modulepreload`、`defaultPreload: "intent"` を入れる。

### Phase 7: ドキュメント

CLAUDE.md の Frontend / Reference runtimes 節と `docs/frontend_implementation_example.md`、`docs/test.md` を SPA 版に書き直す。`docs/runtime_node.md` は同期サーバーの運用ガイドに改める。

## CLAUDE.md への影響

- Frontend 節の「server component をデフォルトにする」「mutation は server component → client island → React 19 primitives の三層」「per-fragment streaming」は廃止する。置き換わる原則は「UI は collection の live query だけを読む」「行は自分の id で購読し、リストは id の並びだけを購読する」「mutation は optimistic action 経由で usecase を呼ぶ」「IDB を UI から直接読まない」「タブ間の通知は BroadcastChannel、IDB は永続化のみ」である。
- Input validation の「transport boundary」は、ブラウザ側ではフォーム入力と `validateSearch`、サーバー側では `POST /sync/push` のペイロードになる。
- Key concepts の Outbox に「network 到達不能は失敗に数えない（`unreachable`）」「quarantine は aggregate 単位で、`rejected` は即 quarantine する」「outbox の順序は挿入順（IDB では `autoIncrement`）」を加える。
- Key concepts に「競合の意味論は `applyTodoEvent` が決め、同期層は順序と配送だけを担う」「同期サーバーは単一ライター」「IDB UoW は throw で abort する」を加える。
- Reference runtimes 節は削除し、ブラウザランタイムと同期サーバーの 2 つの entry point を記述する。
- Principles / Architecture / Error handling の各節はそのまま有効である。

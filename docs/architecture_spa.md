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
- IndexedDB は workspace ごとに分離し、起動時に `navigator.storage.persist()` を要求する。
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
| Web Worker 上の sync engine | 採用しない。`adapters/indexeddb/` と `application/sync/` は DOM 非依存に保つ |

## 構成

### 残す

- `packages/core/src/domain/`、`application/`（usecase・ports・errors・events・workers）、`lib/`
- `packages/core/src/adapters/libsql/`（同期サーバーの永続化。usecase 側の UoW / outbox は Phase 8 で削除）
- domain / application の unit test と libSQL の integration test
- Biome / vitest / tsgo のツーリング

### 消す

- `apps/web/app/server.*.ts`、`apps/web/app/worker/`
- `apps/web/app/presentation/` のうち server function 前提のもの
- `apps/web/app/components/todo/**/action.ts`、`routes/todo/-action.tsx`、`TodoList`（RSC）
- `packages/core/src/application/di/containerStore.ts`
- `packages/core/src/application/todo/listTodos.ts`、`TodoRepository.findPage`、`domain/common/pagination.ts`
- `packages/core/src/config.ts` と `AppConfig`
- `@tanstack/react-start`、`@vitejs/plugin-rsc` への依存

### 新設

- `packages/core/src/domain/todo/applyEvent.ts` — `applyTodoEvent`（`TodoTombstone` / `TodoState` は Phase 8 で `entity.ts` に移動）
- `packages/core/src/adapters/indexeddb/` — `client`、`todoRepository`、`outboxRepository`、`syncMetaRepository`、`unitOfWork`
- `packages/core/src/application/sync/` — `gateway`（`SyncGateway` port、`SyncChange`、`SYNC_PROTOCOL_VERSION`）、`applyPushedEvent`、`applyRemoteChange`、`bootstrap`、`relayDispatcher`
- `packages/core/src/application/di/browser.ts` — `BrowserContainer`
- `packages/core/src/application/di/syncServer.ts` — 同期サーバー用コンテナ
- `apps/web/app/store/` — TanStack DB collection、custom sync（IDB → collection）、optimistic action
- `apps/web/app/sync/` — `LeaderLock` / `TabChannel` port とその Web Locks / BroadcastChannel 実装、relay runner、接続状態の公開
- `apps/sync-server/` — Hono + `@hono/node-server` の同期サーバー。本番では `apps/web/dist` の静的配信も担う

### レイヤー配置

```text
apps/web/app/
  routes/            TanStack Router (file-based, CSR)
  components/        UI
  store/             TanStack DB collection + optimistic actions   ← presentation
  sync/              leader lock, tab channel, relay runner, status ← presentation
  presentation/      validator, errorDisplay
packages/core/src/
  adapters/indexeddb/                                              ← adapter
  application/sync/                                                ← application
  application/di/browser.ts
```

TanStack DB は UI が購読する read model であり presentation 層に属する。domain / application からは参照しない。

### コンテナ

- `RelayContainer = SharedDeps & { outboxRepository }`。`processOutboxEvents` と `pruneOutbox` はこれを受け取る。
- `BrowserContainer = RequestContainer & RelayContainer & ReplicaContainer & { todoReader }`。`todoReader` は collection のハイドレートと再読に使う read-only 参照（Phase 8 で `todoRepository` から改名）。

### usecase

- `CreateTodoInput` は `id` を受け取る。採番は呼び出し側が行い、usecase は `TodoId.create` で検証する。
- その他の usecase は変更しない。

## 不変条件

### ドメイン

- 削除は tombstone への置き換えとする。`TodoState = Todo | TodoTombstone`。`findById` / `findAll` は tombstone を除外する。
- event は意図であり set 意味論を持つ。適用は純粋関数 `applyTodoEvent(current: TodoState | null, event, now): ApplyResult` が行う。

```ts
type ApplyResult =
  | { kind: "applied"; state: TodoState; eventDrafts: readonly EventDraft<TodoEvent>[] }
  | { kind: "noop" }
  | { kind: "missing" };
```

- 同じ結果になる event は `noop`。tombstone への event は `noop`。未作成 aggregate への `created` 以外は `missing`。
- 同一フィールドへの競合はサーバー到着順（`sync_seq`）の LWW。異なるフィールドへの event は可換。delete は後続の event に優先する。
- サーバーの適用とクライアントのリベースは同じ関数を使う。
- 1 event = 1 UoW。複数 aggregate にまたがる mutation はアトミックにならない。
- 一覧の並び順は `id` の降順とする。UUIDv7 が作成時刻を符号化する。

### Unit of Work（IndexedDB）

- 1 UoW は `todos` と `outbox` にまたがる 1 つの IDB `readwrite` トランザクションである。`run(fn)` の内部で IDB 以外の Promise を `await` してはならない。
- `fn` が throw した場合は `tx.abort()` を呼んでから rethrow する。`todos` と `outbox` のどちらにも書き込みが残らない。
- OCC は同一トランザクション内で完結する。クライアントの `version` はローカル専用であり同期には使わない。

### Outbox と relay

- outbox の順序は挿入順とする。IDB adapter は `autoIncrement` の `seq`、libSQL adapter は `(created_at, id)`。
- `claimPending` は aggregate 単位で扱う。同一 aggregate の event はバッチを跨がない。先頭の未 processed 行が due でないか quarantine 済みの aggregate は返さない。
- quarantine は aggregate 単位で行う。1 行が quarantine になったら同一 aggregate の未 processed 行もすべて quarantine する。
- quarantine はユーザーに「同期できなかった変更」として見せ、aggregate ごとに再試行（`requeueQuarantined`）と破棄（`discardQuarantined`）を提供する。
- `EventDispatchOutcome` は `success | failure | unreachable | permanent` の 4 値とする。

| outcome | `finalize` |
| --- | --- |
| `success` | processed |
| `failure` | `attempts + 1`、backoff。`maxAttempts` 超で quarantine |
| `unreachable` | claim だけ解放する。`attempts` と `nextAttemptAt` は変えない |
| `permanent` | `attempts` に関係なく quarantine |

- relay は `processOutboxEvents` を使う。`finalize` 後に `onFinalized({ permanent })` を呼び、`permanent.detail` の `SyncChange` を `applyRemoteChange(change, { advanceCursor: false })` に流す。
- relay はリーダータブだけが回す。`LeaderLock` は Web Locks API で実装し、リーダーは tick ごとに自分が holder であることを確認する。visible になったタブは `handoff` を送り、hidden のリーダーは tick 完了後にロックを解放する。
- relay の起動契機は `kick` の受信、ロック取得直後、`online` イベント、WebSocket 再接続、フォールバックポーリングとする。
- processed 行、quarantine 行、同期済み tombstone の prune はリーダーの relay tick に載せる。

### 同期プロトコル

- 同期の単位は `SyncChange = { seq, aggregateId, snapshot | null }`。`snapshot === null` は tombstone。
- サーバーは push の適用を直列化し、`sync_seq` の採番と行の書き込みを同一トランザクションで行う。WebSocket への配信は commit 後に commit 順で行い、接続は購読者として登録してから応答を返す。
- `applyPushedEvent` は 1 event = 1 UoW で、`processed_events` にある event は `noop`、`missing` は `retryable`、`BusinessRuleError` は `rejected(business)`、`ConflictError` / `SystemError` / 想定外の throw は `retryable` とする。`rejected` は該当 aggregate の現在の `SyncChange` を同梱する。
- クライアントは `change.seq < row.syncSeq` の change を無視する。それ以外は snapshot を `replace` で書き、`syncSeq = change.seq` とし、該当 aggregate の pending outbox 行を `applyTodoEvent` で畳み込んで書き、`meta.cursor` を進める。すべて 1 つの IDB トランザクションで行う。
- 自分が push した event の echo も同じ経路で適用する。
- 購読は `subscribe`（WebSocket、受信をバッファ）→ `pull(since = cursor)` → バッファを `seq` 順に適用、の順で行う。再接続も同じ手順とする。切断中は定期的に `pull` する。
- bootstrap は `pull(since = 0)` を `hasMore` が偽になるまで繰り返し、1 つの IDB トランザクションで `todos` を全消去して snapshot を書き、`cursor` を設定し、pending を持つ aggregate をリベースする。途中で失敗したら `todos` と `cursor` に触れない。outbox は常に保持する。
- サーバーは tombstone と `processed_events` を一定期間で prune し、prune 済み `sync_seq` 以前の `pull` に `410` を返す。クライアントは `410` で bootstrap をやり直す。
- 全エンドポイントは `X-Sync-Protocol: <SYNC_PROTOCOL_VERSION>` を要求し、不一致は `426`。クライアントは `426` で status を `outdated` にして relay を止め、Service Worker の更新とリロードを促す。
- 全リクエストは Cookie のセッションと `X-Sync-Workspace`（ws は `?workspace=`）を伴う。サーバーは `MembershipReader` で両者を `Actor { userId, workspaceId }` に解決してからハンドラを実行し、セッション無しは `401`、非メンバーは `403` を返す。クライアントは `401` で status を `unauthorized` にして relay を止め `/login` へ、`403` で `forbidden` にして `/workspaces` へ遷移する。ローカルデータはどちらでも消さない。応答（ws は `ready`）は解決した user を返し、gateway は自分の `userId` と照合して違えば `unauthorized` にする。開いたソケットはサーバーが一定間隔（既定 60 秒）で同じ認可を再実行し、失効していれば閉じる。
- `SyncStore` は workspace 単位で開く（`apply(workspaceId, fn)`）。他 workspace の aggregate は「存在しない」として読まれ、書き込みは `ConflictError` で拒否される。`sync_seq` はサーバー全体で 1 本のまま、workspace は行を分割するだけとする。

### エンドポイント

- `POST /sync/push` — event の配列を受け取り、配列順に `applyPushedEvent` を実行する。レスポンスは event ごとに `{ id, result }`、`result` は `applied | noop | retryable { reason } | rejected { reason, change }`。
- `GET /sync/pull?since=<seq>&limit=<n>` — `since` より大きい `sync_seq` の行を昇順で `{ changes, cursor, hasMore }` として返す。`since = 0` は tombstone を除外する。
- `GET /sync/ws` — commit ごとに `SyncChange` を配信する。過去分の再送はしない。

バリデーションは 3 段とする。envelope の違反は `400` でリクエスト全体を拒否する。event の形の違反はその event だけ `rejected(validation)` にする。domain の `BusinessRuleError` は `rejected(business)` にする。

### ブラウザランタイム

- DB 名は `spa-template:<userId>:<workspaceId>`。`workspaceId` は Better Auth の organization id で、`userId` とともに session hint（`localStorage` の `spa-template:session`）から読む。user を名前に含めるのは、同じブラウザで別アカウントがログインしても store と outbox を共有させないため。ログアウトはこのユーザーの全 workspace DB を対象に、pending outbox が空であることを条件に削除し、hint を消し、最後にサーバーのセッションを終了する（到達不能なら Cookie の失効に任せる）。pending がある場合は同期完了を待つか、破棄を明示的に選ばせる。
- IDB の version はスキーマ変更ごとに上げ、`upgrade` で移行する。`blocking` を受けた接続は閉じ、再読み込みを促す。
- Service Worker は `registerType: "prompt"` とし、更新をユーザーに促す。
- UI は collection の live query だけを読む。リストは行 id の並びだけを購読し、行は自分の id で購読する。1 フィールドの変更はその行だけを再レンダリングする。
- collection は aggregate 単位で定義し、起動時にハイドレートするのは初期画面が必要とするものだけとする。

起動シーケンス:

1. `<head>` のインライン script が `localStorage` からテーマ設定を読み、bundle 到着前に app shell を正しい配色で描画する。
2. `main.tsx` が `localStorage` の session hint を読む。無ければ runtime を作らず公開ルート（`/login` / `/workspaces` / `/invite/$id`）だけを描画し、ログインフローが hint を書いてリロードする。
3. `createBrowserContainer(userId, workspaceId)` が DB を開き、`BrowserContainer` を組み立てる。
4. app shell を描画する。一覧領域だけが collection の ready を待つ。
5. `meta.cursor` があれば 6 へ進む。なければ `bootstrap` を実行する。`unreachable` なら空のローカルストアで 6 へ進み、status を `offline` にする。`401` / `403` も空のローカルストアで続行し、status を `unauthorized` / `forbidden` にする（`_authed` のガードがそれを見て `/login` / `/workspaces` へ遷移する）。
6. collection が `todoRepository.findAll` でハイドレートする。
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

## ライブラリ選定

| 役割 | 採用 | 備考 |
| --- | --- | --- |
| ビルド | Vite（Rolldown） | `build.target` を modern に絞り polyfill を捨てる |
| ルーター | `@tanstack/react-router` + `@tanstack/router-plugin` | `autoCodeSplitting: true`、`defaultPreload: "intent"` |
| reactive ストア | `@tanstack/db` / `@tanstack/react-db` | immutable 前提、live query、optimistic transaction |
| IndexedDB | `idb` | repository / UoW の抽象は自前にあるため schema 層は不要 |
| 同期サーバー | `hono` + `@hono/node-server` | fetch 標準、WebSocket 組み込み、静的配信 |
| PWA | `vite-plugin-pwa` | precache と更新プロンプト |
| コマンドパレット | `cmdk` | 検索対象は collection |
| バリデーション | `zod` | IDB 行と同期ペイロードを境界で検証 |
| テスト | `vitest` + `fake-indexeddb` | IDB adapter を Node で integration test |

### 採用しないもの

- `@tanstack/browser-db-sqlite-persistence` — SQLite WASM + OPFS 前提で IndexedDB 実装がない
- `@tanstack/offline-transactions` — outbox が entity 書き込みと同一トランザクションにならない
- MobX — mutable なオブジェクトプール前提で immutable な domain 方針と衝突する
- Web Worker（Comlink）— 現在の規模では不要
- 外部 sync engine（ElectricSQL / PowerSync / Zero）— `SyncGateway` を port にしてあるため後から差し替え可能

## 移行フェーズ

各フェーズの終わりで `pnpm typecheck && pnpm lint:fix && pnpm format && pnpm test:unit` を通し、commit する。

### Phase 1: 刈り込み（完了）

Cloudflare / Durable Objects / AWS / GCP のランタイムと `infra/` を削除し、`packages/core` を domain / application / lib / adapters(libsql, node) の状態にする。

### Phase 2: walking skeleton（完了）

`applyTodoEvent`、port の追加、`CreateTodoInput.id`、`adapters/indexeddb/`、`di/browser.ts` を実装し、`apps/web` を TanStack Router 単体の CSR に組み替える。起動 → IDB からハイドレート → 一覧描画 → toggle が `todos` と `outbox` に同一トランザクションで書かれる → リロードしても残る、を縦に通す。

テストで固定する:

- 行単位の live query で 1 行の toggle が他の行を再レンダリングしないこと
- `id` だけを射影した list query が title の変更で再 emit しないこと
- `fn` の throw で UoW が abort し、`todos` と `outbox` のどちらにも書き込みが残らないこと
- outbox の `seq` が挿入順に単調増加すること

実装時の補足:

- add も Phase 2 で移植した。`CreateTodoInput.id` の変更が Phase 2 に置かれている以上、採番元である store の create action まで通さないと walking skeleton が空のまま終わるため。rename / delete の UI は Phase 3 のまま。
- IDB 版 `OutboxRepository` は現行 port の 4 メソッド（`save` / `claimPending` / `finalize` / `pruneProcessed`）をすべて実装した。`claimPending` は行単位で、aggregate 単位の claim / quarantine と `requeueQuarantined` / `discardQuarantined` は Phase 3 で足す。
- `BrowserContainer.todoRepository` は `Pick<TodoRepository, "findAll">` に絞った。行の再読（Phase 3 の `changed` 受信）に必要な read-only の by-id 読みは、そのとき port に足す。
- `application/di/serverNode.ts` と `env.ts` は削除した。Node サーバーの entry point がなくなり参照元が消えたため。Phase 4 の `di/syncServer.ts` が同じ役割を担う。`drizzle.config.ts` と `db:generate` は `packages/core` に移した。
- libSQL の `todos` から `(created_at, id)` の index を落とした（migration `0001`）。並びは `id` の降順のみ。
- 起動時の `navigator.storage.persist()` は `apps/web/app/store/runtime.ts` が要求する。core の `adapters/indexeddb/` は `indexedDB` 以外の DOM API に触れない。

### Phase 3: 全ミューテーションと outbox（完了）

add / rename / delete を移植する。IDB 版 `OutboxRepository` の残り、`EventDispatchOutcome` の 4 値化、`onFinalized`、`LeaderLock` / `TabChannel`、quarantine の UI、pending 条件付きのログアウトを実装する。`SyncGateway` は常に `unreachable` を返す null adapter で動かし、2 タブ間で mutation が伝播することを確認する。relay runner は port の fake で Node でテストする。

テストで固定する:

- 先頭行が backoff 中の aggregate が `claimPending` に含まれないこと
- 1 行の quarantine が同一 aggregate の後続行に及ぶこと
- `requeueQuarantined` 後に挿入順で再送されること
- `unreachable` が `attempts` を増やさないこと

実装時の補足:

- `EventDispatchOutcome` は `success | failure | unreachable | permanent` の 4 値。`permanent` は `detail`（型引数。sync relay では `SyncChange | null`）を運び、`processOutboxEvents` は `finalize` の後に `onFinalized({ processed, failed, released, permanent })` を呼ぶ。`OutboxRepository.finalize` は `released` を受け取り、claim だけを解放する。
- `OutboxRepository` に `listQuarantined` / `requeueQuarantined` / `discardQuarantined` / `countUnprocessed` を足した。aggregate 単位の claim と quarantine のカスケードは port 契約であり、`application/ports/__tests__/outboxRepository.contract.ts` の共通スイートを IDB / libSQL 両 adapter の integration test から実行する。libSQL 側も同じ契約で実装した（Phase 4 の同期サーバーが同じ port を使う）。
- `claimPending` の `limit` は aggregate 単位で解釈する。先頭の aggregate は `limit` を超えても全行を取り、次の aggregate を足すと `limit` を超える場合はそこで止める。
- `DEFAULT_MAX_ATTEMPTS` を 2 から 5 に上げた。`failure` は「今は受け取れない」の意味なので、数回の backoff を経てから quarantine する。
- `SyncGateway` port（`push` のみ）、`SyncChange`、`SYNC_PROTOCOL_VERSION`、`UnreachableSyncGateway` を `application/sync/gateway.ts` に、`push` の結果を `EventDispatchOutcome` へ写す `createRelayDispatcher` を `application/sync/relayDispatcher.ts` に置いた。ADR では Phase 4 の項目だが、null adapter を relay に繋ぐのに必要なため前倒しした。`pull` / `subscribe` は Phase 4 で足す。
- `BrowserContainer.todoRepository` の型は `TodoReader`（`application/ports/todoReader.ts`、`findAll` + `findStates`）。`findStates` は tombstone も返す。`changed` を受けたタブが「削除された」と「この行を知らない」を区別するために必要で、OCC トークンを伴う `TodoRepository.findById` とは別の port にした。フィールド名は ADR のまま `todoRepository`。
- `apps/web/app/sync/` に `ports.ts`（`TabChannel` / `LeaderLock` / `TabMessage` の zod schema）、`broadcastTabChannel.ts`、`webLocksLeaderLock.ts`（Web Locks 非対応環境では常にリーダー）、`relayRunner.ts`、`statusStore.ts` / `useSyncStatus.ts` を置いた。runner は DOM 非依存で、visibility は関数として注入し、`main.tsx` が `visibilitychange` と `online` を配線する。
- 同期状態は `SyncStatusStore`（`useSyncExternalStore` 互換）に載せる。リーダーは tick ごとに IDB から `countUnprocessed` / `listQuarantined` を読んで store と channel に流す。`status` メッセージには件数だけを載せ、フォロワーは受信時に自分の接続で `listQuarantined` を読み直す。初期 state は `offline` で、最初の push が成功するまで変わらない。
- `unauthorized` / `outdated` を受けたリーダーはロックを解放し、再取得しない。次にロックを取ったタブも最初の push で同じ結果を受けて止まる。
- `requeueQuarantined` / `discardQuarantined` はどのタブからでも実行でき、実行後に `kick` してリーダーから status を再送させる。
- `AppRuntime.logout()` は `listIndexedDbWorkspaces(userId)` でこのユーザーの全 workspace DB を数え、各 `countUnprocessed` の pending + quarantined の合計が 0 でなければ `unsynced` を返して何もしない。`discardUnsynced: true` で `BrowserRuntime.destroy()`（接続を閉じて `deleteIndexedDb`）を実行し、残りの DB も削除する。他タブの接続は `versionchange` を受けて `blocking` で閉じ、再読み込みを促す。
- delete は `TodoBoard` が所有する（optimistic 削除で行が unmount されるため、行にエラー UI を置けない）。rename は `TodoItem` のインライン編集で、行が所有する。
- 2 タブ間の伝播は `apps/web/app/store/__tests__/tabPropagation.test.ts` で固定した。`bootstrapRuntime` を 2 つ起こし、fake の bus / lock で繋いで add / rename / toggle / delete と quarantine の requeue / discard、ログアウトの拒否を確認する。relay runner 単体は `apps/web/app/sync/__tests__/relayRunner.test.ts`。
- 同期済み tombstone の prune は `syncSeq` を持たないため Phase 4 に送った。

### Phase 4: 同期サーバー（完了）

`apps/sync-server` を作り、tombstone・`sync_seq`・`processed_events` を libSQL schema に足して push / pull / ws・静的配信・Vite のプロキシを実装する。`applyPushedEvent`・`relayDispatcher`・HTTP 版 `SyncGateway`・`bootstrap`・`applyRemoteChange`・`X-Sync-Protocol` を実装し、2 タブ・2 ブラウザで変更が伝播することを確認する。

テストで固定する:

- toggle × rename の可換、rename × rename の LWW、delete 優先
- `rejected` の quarantine、カスケード、`change` によるロールバックで cursor が進まないこと
- `401` で relay が止まること、`426` で status が `outdated` になること
- ws 先行購読 → pull → バッファ適用で取りこぼしがないこと
- 購読者登録と commit の競合で配信が漏れないこと
- `seq < syncSeq` の change が無視されること
- 自分の echo を適用しても pending が消えないこと
- `created` → `renamed` が同一バッチで配列順に適用されること
- 初回起動がオフラインでも操作でき、後の bootstrap で pending が再適用されること
- `410` からの bootstrap やり直しで outbox が保持されること
- 並行 push の `ConflictError` が `retryable` になること

実装時の補足:

- port は 2 つ足した。サーバー側は `application/ports/syncStore.ts` の `SyncStore`（`apply(fn)` が単一ライターのトランザクション、`findChange` / `pull` / `pruneTombstones` / `pruneProcessedEvents`）、クライアント側は `application/ports/replicaUnitOfWork.ts` の `ReplicaUnitOfWorkProvider`（`todos` + `outbox` + `meta` にまたがる 1 つの IDB `readwrite` トランザクション。OCC なし）。コンテナは `ReplicaContainer`（`BrowserContainer` に合成）と `SyncServerContainer`（`di/syncServer.ts`）。
- `application/sync/` は `change.ts`（`SyncChange` / `TodoSnapshot` と変換）、`wire.ts`（envelope / push / pull / ws フレームの zod schema、`SYNC_PROTOCOL_VERSION`、`toWireEvent`）、`applyPushedEvent.ts`（`decodePushedEvent` と、直列化して commit 直後に `onCommitted` を呼ぶ `createPushApplier`）、`applyRemoteChange.ts`（`rebaseAggregate` / `foldPending` を `bootstrap` と共有）、`downlink.ts`（subscribe → `ready` → pull → バッファ排出。`gone` と cursor 無しは `bootstrap`）。relay runner がリーダー取得時に `connect`、解放時に `disconnect`、切断中は tick ごとに `catchUp` する。
- `SyncGateway` に `pull` と `subscribe` を足した。HTTP 実装は `adapters/http/syncGateway.ts`（`fetch` と `WebSocket` を注入可能）。`400` は「この build が作った envelope を拒否された」なので全 event を `retryable` として返し、outbox の再試行予算で quarantine に落とす。無限に黙って再送しない。
- WebSocket は `@hono/node-server` 2.x 内蔵の `upgradeWebSocket` + `ws`。ブラウザは upgrade にヘッダを付けられないので `/sync/ws?protocol=<N>` で版を渡す。サーバーは hub に登録してから `{ type: "ready", userId }` を送り、クライアントは `ready` を受けてから `pull` する（`onOpen` は 101 応答より後に走るため、`open` だけでは登録完了を保証できない）。配信は `createPushApplier` の直列区間内で commit 直後に行うので、並行 push でも `seq` 順が崩れない。
- `applyTodoEvent` の `now` にはサーバー・クライアントとも `event.occurredAt` を渡す。サーバーの適用結果とクライアントのリベース結果（`updatedAt` まで）が一致し、echo で行が揺れない。
- クライアントは `change.seq < row.syncSeq` のときだけ無視する（等しければ再適用）。`rejected` のロールバックはサーバーの現在値（すでに適用済みの `seq`）を quarantine 後に畳み直す操作なので、等号で弾くと巻き戻らない。
- libSQL の `todos` に `deleted_at` / `sync_seq` を足し（migration `0002`）、`sync_state` テーブルに `seq`（最後に採番した値。tombstone の prune で `MAX(sync_seq)` が下がっても再利用しないため）と `pruned_seq`（prune 済み tombstone の最大 `seq`。`0 < since < pruned_seq` の pull が `410`）を持つ。`LibsqlTodoRepository.delete` も tombstone 書き込みに変えた。usecase 経路で書かれた行は `sync_seq = 0` のまま `pull` に現れない。
- IDB の行に `syncSeq` を optional で足した（DB version は据え置き。無い行は未同期）。`IndexedDbTodoRepository` の `save` / `delete` は既存の `syncSeq` を引き継ぐ。同期済み tombstone の prune は `ReplicaUnitOfWorkContext.pruneSyncedTombstones`（`syncSeq` あり・未処理 outbox 行なし・retention 超過）で、リーダーの prune tick に載せた。quarantine 行はユーザーが再試行 / 破棄を選ぶまで prune しない。
- 起動時の bootstrap は `bootstrapRuntime` が `meta.cursor` 無しのときだけ実行し、結果を初期 status にする。`401` はログイン画面が無いので status を `unauthorized` にして空ストアで続行する。bootstrap 後は `TabMessage` の `resync` で全タブが `TodoStore.reload()` する。
- `apps/sync-server` は `src/app.ts`（`createSyncApp`。`upgradeWebSocket` と `staticRoot` を注入）、`changeHub.ts`、`env.ts`（`PORT` / `HOSTNAME` / `DATABASE_URL` / `STATIC_ROOT` / `SYNC_RETENTION_MS` / `SYNC_PRUNE_INTERVAL_MS`）、`database.ts`（PRAGMA + migration）、`main.ts`（prune タイマー、SIGTERM）。`testing/` の `createTestSyncServer`（temp-file libSQL + `app.request`）と `createInProcessSyncGateway`（`app.request` + hub 直結）を `apps/web` の E2E から使う。migration の適用は `adapters/libsql/migrate.ts` の `runMigrations`。
- `pnpm dev` は web と sync-server を並列に起動する（`dev:web` / `dev:sync` で個別）。Vite は `/sync` を `SYNC_SERVER_URL`（既定 `http://localhost:3001`）へ ws 込みでプロキシする。本番は `pnpm build` 後に `STATIC_ROOT=../web/dist pnpm start`。
- テストの対応: 可換 / LWW / delete 優先と同一バッチ順序は `application/sync/__tests__/applyPushedEvent.integration.test.ts`、`ConflictError → retryable` は同 `applyPushedEvent.test.ts`、`seq < syncSeq` の無視・echo で pending が残ること・ロールバックで cursor が進まないことは `applyRemoteChange.integration.test.ts`、オフライン初回起動と `410` からのやり直しで outbox が残ることは `bootstrap.integration.test.ts` / `downlink.integration.test.ts`、ws 先行購読のバッファは `downlink.integration.test.ts`、購読者登録と commit の競合は `apps/sync-server/src/__tests__/app.integration.test.ts`、実ソケットと `426` は同 `server.integration.test.ts`、`401` / `426` で relay が止まることは `apps/web/app/sync/__tests__/relayRunner.test.ts`、2 ブラウザ間の伝播・quarantine とロールバック・オフライン後の同期は `apps/web/app/store/__tests__/syncRoundTrip.integration.test.ts`。サーバーはクライアントと同じ domain を持つため usecase が通した event を `rejected(business)` にできず、E2E の rejection は gateway 側でサーバーの実 `findChange` を添えて模擬している。

### Phase 5: 速さのデザイン（完了）

1 文字 / 2 文字のキーボードショートカット、`cmdk` のコマンドパレット、アニメーショントークン（`--speed-quick: .1s` / `--speed-regular: .25s` / `--speed-slow: .35s`、`transform` と `opacity` のみ）を入れる。

実装時の補足:

- ショートカットとパレットは 1 つのプリミティブ `Command`（`apps/web/app/commands/registry.ts`）に載せた。コンポーネントは自分の状態で意味を持つコマンドだけを `useCommands` で登録する（選択中の行が `名前を変更` / `完了にする` / `削除` を、一覧が `j` / `k` を、シェルが `[` を登録する）ので、registry の内容がそのまま「今できること」になり、パレットは registry を並べるだけで文脈依存になる。キーを持たないコマンド（ログアウト）はパレット専用、`hidden` のコマンド（`j` / `k` / `Escape`）はキーボード専用。
- コードの照合は `commands/chord.ts` の純粋関数。`"g h"` のような 2 文字シーケンスは prefix を 1 秒保持し、続きが無ければ prefix を捨てて 2 文字目を単独で照合する。`mod` は macOS で ⌘、他で Ctrl。`?` のような shift 付き記号は `event.key` の文字で照合し shift フラグを見ない。
- テキスト入力中（`input` / `textarea` / `contenteditable`、ただし checkbox 等は除く）は `whileTyping` のコマンド（⌘K）だけが発火する。`Enter` / `Space` はボタンやリンク上では要素自身の活性化に譲る。IME 変換中（`isComposing`）は無視する。
- 割り当て: `c` 新規作成（入力欄へフォーカス）、`j` / `k` / `↑` / `↓` 選択の移動、`e` / `Enter` 名前の変更、`x` 完了の切り替え、`⌫` / `Delete` 削除（確認なし。選択は隣の行へ移る）、`Escape` 選択解除、`[` サイドバー、`g h` / `g t` / `g a` 移動、`⌘K` / `?` パレット。
- 選択行は `store/todoListUi.tsx` の外部 store に置く。行は自分の `selected` フラグだけを購読するので、選択の移動で再レンダリングされるのは出入りする 2 行だけ。パレットのように行を所有しない場所からの操作は `intent`（`edit` は行が、`delete` は一覧が消費する）で所有者に依頼する。削除の所有権（一覧）はそのまま。
- パレットは `cmdk` + Radix `Dialog`（`radix-ui`）。`shouldFilter={false}` にして `components/palette/search.ts` の正規化済み部分一致で自前に絞り込み、Todo は先頭 10 件に制限する（collection 全体の live query はパレットが開いている間だけ購読する）。何にも一致しない入力は「Todo として作成」になる。選んだアクションは `onCloseAutoFocus` で、つまりダイアログが消えてから実行する。閉じる前に実行すると、まだ生きている focus trap がインライン編集欄からフォーカスを奪い返すため。
- モーショントークンは `styles/tokens.css`（`--speed-quick` / `--speed-regular` / `--speed-slow` / `--speed-exit: .15s` / `--ease-standard`）と `styles/theme.css` の `--animate-fade-in` / `fade-out` / `pop-in` / `slide-in-left`。keyframes は `opacity` と `transform` しか触らない。出現は `quick`、消失は `exit`（150ms のフェード）。`prefers-reduced-motion` では全 speed を `0s` にし、クラス側も `motion-safe:` で付ける。
- テストの対応: コード照合と registry の優先順位・入力中の抑制・prefix のタイムアウトは `commands/__tests__/`、検索は `components/palette/__tests__/search.test.ts`、`j` / `k` / `x` / `e` / `⌫` / `c` / `Escape` と行クリックは `components/todo/__tests__/TodoBoard.test.tsx`、⌘K での開閉・文脈依存のコマンド・Todo 検索・クエリからの作成は `components/palette/__tests__/CommandPalette.test.tsx`（jsdom。`ResizeObserver` と `scrollIntoView` をスタブする）。

### Phase 6: ロード最適化（完了）

app shell CSS の `<head>` インライン化、テーマの事前適用、可変フォント 1 本化（`font-display: swap`、preload に `crossorigin="anonymous"`）、`vite-plugin-pwa` による precache と更新プロンプト、ルート chunk の `modulepreload` を入れる。

実装時の補足:

- `index.html` の `<head>` に、bundle より先に走るインライン script とインライン `<style>` を置いた。script は `localStorage["spa-template:theme"]` を読み（`light` / `dark` 以外は `prefers-color-scheme`）、`<html data-theme>` を設定する。`<style>` は shell が使うトークン（背景・前景・罫線）と `#root` に同梱した起動スケルトンのぶんだけを持ち、パレットの正本は `styles/tokens.css` のまま。スケルトンは React の初回 render（`createRoot().render` が `#root` の中身を置き換える）まで、つまり IDB を開く時間と初回起動の bootstrap の時間を埋める。メインの stylesheet は Vite が `<head>` に入れる `<link rel="stylesheet">` のままで render-blocking だが、2 回目以降は Service Worker の precache から返るので待ちは生じない。
- テーマは `store/theme.tsx` の `ThemeStore`（`light | dark | system`、`useSyncExternalStore` 互換）。`ThemeEnvironment` に localStorage / `matchMedia` / `<html data-theme>` と `<meta name="theme-color">` の書き込みを閉じ込め、テストは fake で回す。`system` のときだけ OS の変更に追随する。ダークパレットは `tokens.css` の `:root[data-theme="dark"]` で、neutral スケールを鏡写しにして `neutral-50` が「ほぼ背景」、`neutral-900` が「ほぼ前景」の意味を両テーマで保つので、既存コンポーネントに `dark:` を足していない（Tailwind の `dark:` variant は `data-theme` を見るよう `@custom-variant` で定義してある）。切り替えはパレットの `テーマ: ライト / ダーク / システムに合わせる`（`AppFrame` の `ThemeCommands`、キーなし）。インライン script と store のキー・値の一致は `store/__tests__/theme.test.ts` が `index.html` から script を取り出して jsdom で実行して固定する。
- フォントは `@fontsource-variable/inter` の latin 可変 woff2 1 本（`styles/fonts.css`、`font-weight: 100 900`、`font-display: swap`）。日本語はフォールバックの `Noto Sans JP`（システム）に任せ、Web フォントにはしない。`body` の `font-family` / 背景 / 前景を `index.css` の `@layer base` で当てる。
- preload は自前の Vite plugin `vite/preload.ts`（build 専用）。`transformIndexHtml` の `post` で bundle を走査し、html がまだ参照していない chunk 全部に `<link rel="modulepreload">`、`.woff2` に `<link rel="preload" as="font" crossorigin="anonymous">` を足す。Vite が入れるのは entry の静的 import ぶんだけで、`autoCodeSplitting` のルート chunk は `import()` が見つけた順に直列で取られるため。純粋関数 `preloadTags` を `vite/__tests__/preload.test.ts` で固定する。`build.target` は `baseline-widely-available`、`modulePreload.polyfill` は `false`（`modulepreload` 非対応ブラウザではヒントが無視されるだけ）。
- Service Worker は `vite-plugin-pwa`（`generateSW`、`registerType: "prompt"`、`injectRegister: false`）。`globPatterns` で JS / CSS / HTML / SVG / woff2 / manifest を全部 precache し、runtime caching は持たない。`navigateFallback` は `/index.html`、`navigateFallbackDenylist` に `/sync` を入れて同期 API が shell にフォールバックしないようにする。登録は `main.tsx` が `virtual:pwa-register` の `registerSW` を `app/pwa/updateStore.ts` の `createAppUpdateStore` に渡して行う（IDB を開く前に始めて precache を並走させる）。store は `needRefresh` / `offlineReady` を公開し、`apply()` が waiting worker を有効化して再読み込み、`reload()` が `registration.update()` → 新 worker の到着を（上限付きで）待って `apply()`、来なければ素の再読み込みをする。`registerSW` の型は port（`RegisterServiceWorker`）にして virtual module をテストから切り離し、`app/pwa/context.tsx` の既定値は no-op store なので provider なしでも描画できる。
- 更新の導線は 2 つ。`components/app/UpdatePrompt` が `needRefresh` でバナーとパレットのコマンド `新しいバージョンに更新` を出す（`offlineReady` の初回は「オフラインでも使える」の通知）。`SyncStatus` の `outdated`（`426`）は `update.reload()` を呼ぶ。素の `location.reload()` だと precache 済みの古い shell が返るだけなので、先に worker の更新を取りにいく。
- 同期サーバーの静的配信に `Cache-Control` を足した。`/assets/*` は `public, max-age=31536000, immutable`、それ以外（`index.html`、`sw.js`、`manifest.webmanifest`、クライアントルートのフォールバック）は `no-cache`。`apps/sync-server/src/__tests__/app.integration.test.ts` で固定する。
- manifest は `lang: "ja"`、アイコンは `public/icon.svg` 1 枚（`sizes: "any"`、`any` と `maskable`）。PNG の `apple-touch-icon` は用意していない。
- 残している改善: `index` chunk が 700 KB 超（react-dom・TanStack DB・zod・core・cmdk・radix）で Vite の警告が出る。次の一手はパレット（`cmdk` + Radix `Dialog`）を `lazy()` で分けることだが、`modulepreload` で並列に取られるため初回表示には効かず、Phase 6 では見送った。

### Phase 7: ドキュメント（完了）

CLAUDE.md の Frontend / Reference runtimes 節と `docs/frontend_implementation_example.md`、`docs/test.md` を SPA 版に書き直す。`docs/runtime_node.md` は同期サーバーの運用ガイドに改める。

実装時の補足:

- CLAUDE.md は Frontend 節を全面的に書き換えた（read path / write path / cross-tab / keyboard-first / loading と motion の 5 つ）。RSC 由来の「三層構成」「per-fragment streaming」「`router.invalidate()`」は消え、所有権の規則（in-item は行、list membership は一覧、delete は必ず一覧）だけが残った。理由が RSC ではなくなった（optimistic 削除で行が unmount される）ので、根拠の文だけ差し替えている。
- Reference runtimes 節は「移行中」の但し書きを外して `## Runtimes` にした。Layers の Presentation は `apps/web/app/` 全体を指すよう改めた。`store/` と `sync/` が presentation 層であることは ADR の「レイヤー配置」に書いてあるが、CLAUDE.md 側の層の定義には反映されていなかった。
- Key concepts に `Sync` を新設し、Unit of Work に IDB の制約（非 IDB の `await` 禁止、throw で abort、replica 側は OCC なし）を足した。Input validation はブラウザ側（フォーム + `validateSearch`）とサーバー側（`wire.ts` の 3 段）の両方を書いた。`application → presentation` の catch は「server function 境界」から「dispatch した component が `transaction.isPersisted` の rejection を受ける」に変わる。
- `docs/frontend_implementation_example.md` は全面的に書き直した。RSC owner パターンの 4 分類は消え、代わりに起動シーケンス、read model（collection の 4 つの書き込み経路、live query の粒度）、mutation（optimistic action、所有権、エラー、境界バリデーション）、ドメイン追加の 8 ステップ、ルート、タブ間協調、コマンド / パレット、テーマ・モーション・PWA、ロードパス、アンチパターンで構成した。
- `docs/test.md` は現行の 2 層（root の `vitest.config.ts` / `vitest.config.integration.ts`）に合わせ、port contract suite（`outboxRepository.contract.ts` を IDB / libSQL 双方から実行する）、増えた fake（`createFakeTabBus` / `createFakeLockManager` / `createInProcessSyncGateway`）、5 つのハーネス、「どの領域が何を固定しているか」の対応表を足した。unit が node 環境で、jsdom はファイル単位の pragma で opt-in することも明記した。
- `docs/runtime_node.md` は同期サーバーの運用ガイドとして書き直した。ファイル名は ADR の記述に合わせて据え置き。env は `.env` を読まない（`process.env` のみ）こと、`SYNC_RETENTION_MS` が「replica がオフラインでいられる上限」であること、`no-cache` を外すと precache 済みの古い shell が固定化すること、プロトコル版を上げるときはサーバーを先にデプロイすること、バックアップからの巻き戻しは `sync_seq` を巻き戻すので全 replica の bootstrap が要ることを書いた。単一プロセス制約の理由も libSQL の driver と `sync_seq` / hub の 2 点に分けて明示した。
- ADR の対象外だが `docs/backend_implementation_example.md` も直した。削除済みの `adapters/d1/`、`di/serverCloudflare.ts`、`di/containerStore.ts`、`domain/common/pagination.ts`、`presentation/errorResponse.ts` を参照したままだったため。特に「Outbox は順序保証なし」という記述は Phase 3 の aggregate 単位スケジューリングと矛盾するので、「同一 aggregate 内では順序が保たれる（だからサーバーは `missing` を `retryable` にできる）／aggregate を跨ぐと保証はない」に改めた。`EventDispatcher` のシグネチャ（バッチ受け取り）、4 つの outcome、`maxAttempts` の既定値 5、quarantine のカスケードと `requeueQuarantined` / `discardQuarantined` も追記した。
- README の「移行中、Phase 1–4 完了」の但し書きを外し、4 つの doc へのリンクを足した。
- コード側の JSDoc も 2 箇所直した。`TodoListSkeleton` と `RoutePendingFallback` が RSC のストリーミングを説明したままだったため。

## CLAUDE.md への影響

- Frontend 節の「server component をデフォルトにする」「三層構成」「per-fragment streaming」を廃止し、「UI は collection の live query だけを読む」「行は自分の id で購読し、リストは id の並びだけを購読する」「mutation は optimistic action 経由で usecase を呼ぶ」「IDB を UI から直接読まない」「タブ間の通知は BroadcastChannel、IDB は永続化のみ」に置き換える。
- Input validation の transport boundary は、ブラウザ側ではフォーム入力と `validateSearch`、サーバー側では `POST /sync/push` のペイロードとする。
- Key concepts の Outbox に「順序は挿入順」「`unreachable` は失敗に数えない」「quarantine は aggregate 単位」を加える。
- Key concepts に「競合の意味論は domain の純粋関数が決め、同期層は順序と配送だけを担う」「同期サーバーは単一ライター」「IDB UoW は throw で abort する」を加える。
- Reference runtimes 節は削除し、ブラウザランタイムと同期サーバーの 2 つの entry point を記述する。
- Principles / Architecture / Error handling の各節はそのまま有効である。

### Phase 8: テンプレートとしての整理（完了）

Phase 7 までで動くものが揃ったので、テンプレートとして読まれる前提で「使われていないもの」と「同じ判断が複数箇所にあるもの」を消した。

- **libSQL の usecase パスを削除。** `adapters/libsql/unitOfWork.ts`、`pendingBatch.ts`、`repositories/{todoRepository,outboxRepository,idempotencyStore}.ts`、`_occ_guard` / `outbox_events` テーブル、`adapters/node/`、`ports/idempotencyStore.ts`、`WorkerContainer`。migration は履歴ごと捨てて `0000` 1 本に作り直した（テンプレートに既存データベースはない。Phase 2 / 4 の `0001` / `0002` への言及は当時の記録）。同期サーバーが使うのは `LibsqlSyncStore` だけで、それ以外はテストと docs からしか参照されていなかった。usecase の integration test は IndexedDB adapter（`fake-indexeddb`）の上で走らせる。
- **状態遷移をエンティティに一本化。** `Todo.setStatus` / `Todo.rename` / `Todo.delete` が唯一の遷移で、変化がなければ `eventDrafts: []` を返す。usecase も `applyTodoEvent` もこれを呼ぶだけになり、削除の `deletedAt` は event の `occurredAt` と同じ `now` になる（以前は adapter の `Clock` が別の値を打っていた）。`TodoRepository.delete` は domain が作った `TodoTombstone` を受け取る（`TransactionalRepository<TEntity, TId, TDeleted>`）。`TodoState` / `TodoTombstone` は `entity.ts` に移動。
- **エンティティ操作は VO を受け取る。** `Todo.create({ id: TodoId, title: TodoTitle })`、`Todo.rename(todo, title: TodoTitle)`。VO の構築は usecase の境界（トランザクションの外）で行う。生の値を受けるのは `reconstruct` と event decoder だけ。
- **status の語彙を統一。** `TODO_STATUSES` タプルを VO に置き、`TodoStatus` 型・zod の `z.enum`・`TodoView` がそこから派生する。event は `todo.toggled { completed: boolean }` から `todo.statusChanged { status }` に、action は `toggleTodo(id, completed)` から `setTodoStatus(id, status)` に変えた。boolean が存在するのはチェックボックスの DOM 境界だけ。
- **decoder registry を `application/events/registry.ts` に切り出し。** `application/sync/` が `workers/` に依存する逆向きの import を解消し、`findDecoder` が string キーの lookup を一箇所に閉じ込める。
- **relay worker を純粋関数に分解。** `processOutboxBatch` は claim → `decodeEntries` → dispatch → `reconcile`（outcome を行の disposition に写す）→ `planFinalize`（`finalize` の引数と `onFinalized` の内容を作る）→ finalize。`reconcile` と `planFinalize` は export された純粋関数。
- **型で言い切る小物。** `foldPending<TBase extends TodoState | null>` で `state ?? base` のコメント頼みを消した。`relayRunner` の `halted` は `transport` から導出する。`sync/gateway.ts` の re-export（ミニ barrel）を消し、`SyncChange` は `sync/change.ts` から import する。
- **presentation と domain の線引き。** presentation は domain の型・定数・述語を読んでよく（`TodoTitle.maxLength` を zod schema と `maxLength` 属性が共有する）、遷移は usecase 経由のみ。CLAUDE.md に明文化した。

### Phase 9: 認証と複数人ワークスペース（完了）

Better Auth を同期サーバーに載せ、workspace を organization + membership として持ち、クライアントは Linear の「認証のショートカット」（セッション検証ではなく `localStorage` のヒントで描画可否を決める）をそのまま採用する。

実装時の補足:

- **サーバー。** `apps/sync-server/src/auth.ts` が `betterAuth`（email + password、`GITHUB_*` / `GOOGLE_*` が揃った provider、`organization` plugin）を組み立て、`createSyncApp` に `authenticate`（`Request` + workspace id → `Actor | unauthenticated | forbidden`）と `auth`（`/api/auth/*` の handler と provider 一覧）を注入する。`/sync/*` は protocol（`426`）→ workspace ヘッダ（`400`）→ `authenticate`（`401` / `403`）の順に通り、ハンドラは `c.get("actor")` だけを見る。`GET /api/auth-config` はログイン画面がボタンを出すための provider 一覧。招待メールは送らず、accept URL（`/invite/<id>`）をログに出し、メンバー画面が同じ URL を表示する。
- **スキーマ。** Better Auth の 7 テーブル（`user` / `session` / `account` / `verification` / `organization` / `member` / `invitation`）は `packages/core/src/adapters/libsql/authSchema.ts` に drizzle で宣言し、`schema.ts` が re-export する。プロパティ名は Better Auth のフィールド名（drizzle adapter がプロパティで列を引く）、SQL 名はこのスキーマの snake_case。`todos.workspace_id`（`organization.id` への FK、`(workspace_id, sync_seq)` の index）を足し、migration は Phase 8 と同じく `0000_init` として再生成した。既存の開発 DB は作り直す。
- **core。** `application/sync/actor.ts`（`Actor`）、`application/ports/membershipReader.ts`（`isMember`。libSQL 実装は `member` を読む）、`SyncServerContainer.membershipReader`。`SyncStore.apply(workspaceId, fn)` / `findChange(workspaceId, id)` / `pull({ workspaceId, … })` に変え、`writeState` は他 workspace の id への upsert を `setWhere` で無効化して `ConflictError("AGGREGATE_FOREIGN")` を投げる。`applyPushedEvent(container, actor, event)` と `createPushApplier.apply(actor, wire)`、`onCommitted({ workspaceId, change })`。`ChangeHub` は workspace ごとの部屋を持つ。`processed_events` は分割しない（event id は UUIDv7）。
- **wire v2。** `SYNC_PROTOCOL_VERSION = 2`、`X-Sync-Workspace` / `?workspace=`、`workspaceIdSchema`。gateway の outcome と `TransportState` / `SyncState` に `forbidden` を足し、`403` を写す。`createHttpSyncGateway` は `workspaceId` を必須にした。
- **クライアント。** `apps/web/app/auth/`: `client.ts`（`better-auth/react` + `organizationClient`）、`sessionHint.ts`（zod で検証する `localStorage` のヒント。storage は注入可能）、`context.tsx`（`SessionProvider` / `useRequiredSession`）、`logout.ts`（`signOutEverywhere`: ローカル → hint → サーバーの順）、`redirect.ts`（同一オリジンのパスだけを許す）。`main.tsx` は hint が無ければ runtime を作らず、`RuntimeProvider` は `null` を許す（`useOptionalRuntime`）。`bootstrapRuntime` の `workspaceId` は必須になり `DEFAULT_WORKSPACE_ID` は消えた。
- **ルート。** `routes/_authed.tsx`（`beforeLoad` が router context の hint を同期的に見て `/login` へ redirect。component の `SyncGuard` が status の `unauthorized` / `forbidden` で遷移する）の下に `todo/` を移した。`/login`（`useSession` が既にあれば継続。hint の userId と一致すれば `redirect` 先へフルリロード、違えば `/workspaces` へ。OAuth の callback もここ）、`/workspaces`（一覧・作成・届いた招待の受諾。選択は hint を書いて `/todo` へリロード）、`/invite/$id`（受諾 / 辞退）、`/todo/members`（メンバー一覧・招待リンク発行・取り消し・除名）。公開ページの `SignedIn` だけが Better Auth のセッションをネットワークで確認する。
- **テスト。** `createTestSyncServer` は `X-Test-User` ヘッダを user id として扱い、membership は本物の `member` テーブルを読む（`seedWorkspace` で用意）。`createInProcessSyncGateway({ userId, workspaceId })`。固定したもの: workspace 越しの read / write が拒否されること（`syncStore.integration` / `applyPushedEvent.integration`）、`401` / `403` / `400`（`app.integration`）、実ソケットでの `401`（`server.integration`）、`forbidden` で relay が止まること（`relayRunner.test` / `syncRoundTrip.integration`）、hint の round trip と壊れた storage への耐性（`auth/__tests__/sessionHint.test.ts`）。
- **残したもの。** `pruned_seq` はサーバー全体で 1 つなので、他 workspace の tombstone が prune されても古い cursor の replica は bootstrap し直す（安全側）。招待メールの送信、パスワードリセット、`activeOrganizationId` の利用（同期は常にヘッダの workspace を使う）は入れていない。

### Phase 10: 認証レビューの反映（完了）

Phase 9 のレビューで見つかった穴を塞いだ。

- **OAuth callback と Service Worker。** `navigateFallbackDenylist` に `/api` を足した。provider からの `/api/auth/callback/*` はトップレベルのナビゲーションなので、除外しないと SW がプリキャッシュの shell を返して往復が終わらない。
- **open redirect。** `safeRedirect` は接頭辞の検査をやめ、`new URL(value, origin)` で解決して origin を比較する。`//host` と `/\host` を同じに読むのはブラウザの URL パーサーなので、パーサーに判定させる。
- **wire v3。** 全応答が解決した user を返す（`X-Sync-User`、ws は `ready.userId`）。`createHttpSyncGateway` は `userId` を必須にし、他人の user で返った 2xx と `ready` を `unauthorized` にする。hint は資格情報ではないので、Cookie が誰のものかはサーバーに言わせる。
- **ソケットの再認可。** `/sync/ws` は `reauthorizeIntervalMs`（既定 60 秒）ごとに upgrade 時の `Request` で `authenticate` を再実行し、失効なら `4401` / `4403` で閉じる。除名や失効が「次のリクエスト」だけでなくストリームにも効く。
- **DB をユーザー単位に。** DB 名を `spa-template:<userId>:<workspaceId>` にした。別アカウントが同じブラウザでログインしても前の人の outbox を push しない。`logout` は `indexedDB.databases()` でこのユーザーの全 workspace DB を数え、まとめて削除する。
- **`/login` の副作用。** 既存セッションの継続処理を render 中から `useEffect` に移し、`LoginForm` の `onSignedIn` を消した（`useSession` がサインイン後に自動で更新される）。
- **本番の必須 env。** `NODE_ENV=production` のとき `BETTER_AUTH_SECRET` と `BETTER_AUTH_URL` を `env.ts` で必須にした。Better Auth の rate limit と secret の拒否も同じ変数で有効になる。
- **招待の信頼モデル。** メール検証が無いので「招待 URL + 宛先アドレス」が資格情報だと `auth.ts` と `docs/runtime_node.md` に明記した。`InvitationCard` の到達しない分岐（宛先違い・処理済み）は消し、`MembersPanel` は owner / admin にだけ管理 UI を出す。
- **テスト。** `redirect.test.ts`、`env.test.ts`、本物の Better Auth の Cookie で `createAuthenticate` を通す `auth.integration.test.ts`、他人の user での `unauthorized`（gateway 単体・実ソケット）、除名後にソケットが閉じること、ログアウトが全 workspace DB を数えて消すこと。

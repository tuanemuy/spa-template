# ADR: IndexedDB を中心に据えたローカルファースト SPA への移行

Status: Accepted (2026-09-01)

参考: `logs/20260901-how-is-linear-so-fast.md`

## 目的

UI が参照するデータベースをブラウザ内（IndexedDB）に置き、ミューテーションをローカルに適用してから非同期にサーバーへ同期する。ネットワークをユーザーの体感から消す。

## 決定

- CSR のみの SPA にする。SSR / RSC / server function は廃止する。
- UI が読む正本は IndexedDB とし、その上に TanStack DB collection をハイドレートして描画する。
- ミューテーションは既存の usecase をブラウザ内で実行し、entity の書き込みと outbox への追記を同一 IDB トランザクションで行う。
- outbox はリーダータブの relay ループが同期サーバーへ送る。サーバーは同じ domain / application コードで event を適用し、他クライアントへ配信する。
- 同期は state-based とする。サーバーは aggregate ごとの最新 snapshot と単調増加の `sync_seq` を持ち、クライアントは snapshot を取り込んで自分の pending event をその上にリベースする。
- タブ間の変更通知は BroadcastChannel で行う。IndexedDB は永続化のみを共有する。
- hexagonal 構成と UoW・outbox・port 群を維持する。`TodoRepository` / `OutboxRepository` / `UnitOfWorkContext` / `EventDispatchOutcome` には同期に必要な操作を追加する。

## 対応表

| Linear の要素 | 現行の対応物 | 移行後 |
| --- | --- | --- |
| ブラウザ内 DB | `TodoRepository` port + libSQL adapter | `adapters/indexeddb/` |
| IDB トランザクション | `UnitOfWorkProvider.run(fn)` | 1 UoW = 1 IDB `readwrite` トランザクション |
| トランザクションキュー | Outbox + `processOutboxEvents` | outbox を IDB に置き、relay をリーダータブで回す |
| 楽観的ミューテーション | `useOptimistic` 三層構成 | TanStack DB `createOptimisticAction` + ローカル書き込み |
| 衝突検知 | `Version` (OCC) | サーバー内部の並行リクエスト同士の整合性にのみ使う。クライアント間の競合は意図のリベースで解く |
| ID のクライアント採番 | `IdGenerator` port | `uuid` の `v7` をブラウザでそのまま使う（`validate` は UUIDv7 パターン） |
| MobX オブジェクトプール | なし | TanStack DB collection + 行単位の live query |
| 冪等な消費 | `IdempotencyStore` port | サーバーの `processed_events` で event id による重複排除 |
| Sync engine のロールバック | なし | `rejected` 応答に同梱された snapshot を `applyRemoteChange` で適用 |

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
- `apps/web/app/presentation/` のうち server function 前提のもの（`serverAction.ts`、`errorResponseMiddleware.ts`、`appServerErrorAdapter.ts`、`head.ts`）
- `apps/web/app/components/todo/**/action.ts`、`routes/todo/-action.tsx`、`TodoList`（RSC）
- `packages/core/src/application/di/containerStore.ts`
- `@tanstack/react-start`、`@vitejs/plugin-rsc` への依存

### 新設

- `packages/core/src/adapters/indexeddb/` — `client`（`idb` ラッパーとスキーマ / upgrade）、`todoRepository`、`outboxRepository`、`syncMetaRepository`（cursor・leader heartbeat）、`unitOfWork`
- `packages/core/src/application/sync/` — `SyncGateway` port、`applyEvent`（サーバーの適用とクライアントのリベースで共有）、`applyRemoteChange`、`bootstrap`、relay 起動関数
- `packages/core/src/application/di/browser.ts` — ブラウザ用コンテナ
- `packages/core/src/application/di/syncServer.ts` — 同期サーバー用コンテナ（`serverNode.ts` を改名・縮小）
- `apps/web/app/store/` — TanStack DB collection、custom sync（IDB → collection）、optimistic action
- `apps/web/app/sync/` — リーダー選出、BroadcastChannel、relay 起動、接続状態の公開
- `apps/sync-server/` — Hono + `@hono/node-server` の同期サーバー

## ブラウザ側の構成

### レイヤー配置

```text
apps/web/app/
  routes/            TanStack Router (file-based, CSR)
  components/        UI
  store/             TanStack DB collection + optimistic actions   ← presentation
  sync/              leader election, BroadcastChannel, status     ← presentation
  presentation/      validator, errorDisplay など残るユーティリティ
packages/core/src/
  adapters/indexeddb/                                              ← adapter
  application/sync/                                                ← application
  application/di/browser.ts
```

TanStack DB は UI が購読する read model であり presentation 層に属する。domain / application からは参照しない。UI は IDB を直接読まず、collection の live query だけを読む。

### 起動シーケンス

1. `<head>` のインライン script が `localStorage` からテーマ設定を読み、bundle 到着前に app shell を正しい配色で描画する。
2. `createBrowserContainer()` が `idb` で DB を開き、`RequestContainer` を組み立てる。
3. `meta.cursor` の有無で分岐する。あれば 4 へ進む。なければ `bootstrap` が全件 `pull` を IDB に書き、cursor を保存するまで app shell のスケルトンを表示する。空リストは描画しない。
4. custom collection が `sync` の中で `todoRepository.findAll` を呼び、`begin / write / commit / markReady` でハイドレートする。
5. ルートが live query を購読して描画する。cursor がある場合、ここまでネットワークに触れない。
6. 全タブが BroadcastChannel `sync` を購読する。リーダータブだけが Web Lock `sync-relay` を取り、relay ループと `SyncGateway.subscribe` を開始する。

### 描画粒度

- リストコンポーネントは行 id の並びだけを購読する。
- 行コンポーネントは自分の id で live query を購読する。1 フィールドの変更はその行だけを再レンダリングし、リストと他の行は巻き込まない。
- collection は aggregate 単位で定義し、個別に遅延ハイドレートできる構造にする。起動時にハイドレートするのは初期画面が必要とする collection だけとする。

### ミューテーションの経路

```text
UI event
  → createOptimisticAction.onMutate   collection を即時更新（同期的）
  → mutationFn
      → usecase (例 changeTodoStatus)  IDB tx: todos 更新 + outbox 追記
      → collection sync writer         確定値を write/commit し optimistic を解消
      → BroadcastChannel               changed {aggregateIds} と kick を送信
  → relay (leader tab, 非同期)          outbox claim → SyncGateway.push → finalize
```

usecase は変更しない。`ServiceArgs` の `container` にブラウザ用コンテナを渡す。

### タブ間の伝播

BroadcastChannel `sync` のメッセージは 3 種類とする。

| メッセージ | 送信者 | 受信側の処理 |
| --- | --- | --- |
| `changed { aggregateIds }` | mutation を commit したタブ、`applyRemoteChange` を commit したリーダー | 該当行を IDB から再読し、collection の sync writer に write する（削除済みなら delete） |
| `kick` | mutation を commit したタブ | リーダーが relay tick を起動する |
| `status { online, pending, quarantined }` | リーダー | 同期インジケータを更新する |

### Unit of Work の不変条件

- 1 UoW は `todos` と `outbox` にまたがる 1 つの IDB `readwrite` トランザクションである。`run(fn)` の内部で IDB 以外の Promise を `await` してはならない。トランザクションが auto commit し、後続の書き込みが `TransactionInactiveError` になる。この制約を `UnitOfWorkContext` の JSDoc に明記する。
- クライアントの OCC は `findById` で読んだ `version` と `save` 時点の格納値を同一トランザクション内で比較する。他の writer は割り込めないため `ConflictError` は発生しない。契約を満たすために実装はするが、クライアントの `version` はローカル専用であり同期には使わない。

### Outbox と relay

- outbox の行は `{ id, type, payload, occurredAt, aggregateId, attempts, claimedAt, nextAttemptAt, processedAt, failedAt }` とし、`OutboxRepository` 契約を IDB で実装する。
- `OutboxRepository` に `countPending()` と `listQuarantined()` を追加し、同期インジケータと「同期できなかった変更」の表示に使う。
- relay は `processOutboxEvents` を使う。dispatcher は `SyncGateway.push(events)` を呼ぶ HTTP 実装で、サーバーの per-event 結果を `EventDispatchOutcome` に写す。
- `EventDispatchOutcome` に `unreachable` を追加する。network error・timeout・応答なしはこれに分類し、`attempts` と `nextAttemptAt` を変更せず claim だけを解放する。オフライン期間の長さは quarantine に影響しない。
- relay の起動契機は `kick` の受信、`online` イベント、WebSocket 再接続、フォールバックのポーリング間隔の 4 つとする。
- `claimPending` は `(createdAt, id)` 順で返すが厳密な順序は保証しない。因果順（`created → renamed`）はサーバーが未作成 id への event を `retryable` として返すことで自己修復する。
- `pruneProcessed` はリーダーの relay tick に載せる。
- リーダー選出は Web Locks API `navigator.locks.request("sync-relay", ...)` で行う。リーダーは `meta.leaderHeartbeat` を 5 秒ごとに更新する。他タブは heartbeat が 15 秒更新されなければ `steal: true` でロックを奪う。

### サーバーからの変更の取り込み

同期の単位は `SyncChange = { seq, aggregateId, snapshot: TodoSnapshot | null }` とする。`snapshot === null` は tombstone を表す。

購読手順は次の順とする。切断後の再接続も同じ手順で行う。

1. `SyncGateway.subscribe(since = cursor)` で WebSocket を張り、受信した変更をバッファする。
2. `SyncGateway.pull(since = cursor)` で差分を取得し `applyRemoteChange` に流す。
3. バッファのうち `seq > cursor` のものを適用し、以降は WebSocket の受信をそのまま適用する。

`applyRemoteChange` は 1 つの IDB トランザクションで次を行う。

1. `snapshot` が `null` ならローカル行を削除する。そうでなければ `Todo.reconstruct` で再水和し、OCC を経由しない `replace` でローカル行を上書きする。
2. その `aggregateId` の outbox 行のうち未 processed かつ未 quarantine のものを `applyEvent` で snapshot の上に再適用する。遷移が返す `eventDrafts` は outbox に追加しない。削除済み aggregate への event は捨てる。
3. `meta.cursor` を `max(cursor, seq)` に更新する。

commit 後に `changed { aggregateIds }` を broadcast する。

自分が push した event の echo も同じ経路で適用する。pending 中はリベースが吸収し、ack 後は `updatedAt` と `version` がサーバー値に揃う。

サーバーが cursor 失効（`410`）を返した場合、`todos` ストアを全消去して `bootstrap` をやり直す。outbox は保持する。

### エラーとロールバック

ローカル書き込みが失敗した場合、`mutationFn` が throw して TanStack DB が optimistic 状態を戻す。エラー表示は既存の `SerializedError` / `displayError` を使う。

push の結果は event ごとに次のとおり扱う。

| 結果 | relay の扱い | UI |
| --- | --- | --- |
| `applied` / `noop` | outbox 行を processed にする | なし |
| `retryable`（サーバーが判定） | `attempts` + backoff。`maxAttempts` 超で quarantine | pending のまま |
| `unreachable`（network / timeout） | `attempts` を増やさず claim を解放。`online` / 再接続で kick | offline 表示 |
| `rejected`（validation / business / forbidden） | quarantine（`nextAttemptAt: null`）。同梱された snapshot を `applyRemoteChange` に流してローカルをロールバックする | 「同期できなかった変更」として通知 |
| `unauthorized` | relay を停止する | ログインへ遷移 |

## 競合解決

event は意図であり、サーバーは受け取った event を現在のサーバー状態に対して domain の遷移関数で適用する。既存の domain event は set 意味論（`toggled { completed }`、`renamed { title }`）なのでそのまま使う。

| event | サーバーでの適用 | 同じ aggregate への他の変更との関係 |
| --- | --- | --- |
| `todo.created { title }` | `Todo.create`（client 採番の id を使う） | 同 id が既にあれば no-op |
| `todo.toggled { completed }` | `Todo.complete` / `Todo.reopen` | 既にその状態なら no-op。rename と可換 |
| `todo.renamed { title }` | `Todo.rename` | rename 同士のみが競合。サーバー到着順の LWW |
| `todo.deleted` | soft delete | 削除済みなら no-op。後から届く rename / toggle は捨てる |
| `toggled` / `renamed` / `deleted` で id が未作成かつ tombstone なし | `retryable` | `created` の到着を待つ |

- LWW の順序はサーバー到着順（`sync_seq`）とする。`occurredAt` は診断用に保存するだけで、domain 遷移に渡す `now` はサーバーの `Clock` である。
- クライアント間の競合判定に `expectedVersion` の一致は要求しない。OCC はサーバー内部の並行リクエスト同士の整合性にのみ使う。
- 競合の意味論は domain が決める。同期層は順序と配送だけを担う。

## 同期サーバーの構成

`apps/sync-server/` に Hono アプリを置き、`@hono/node-server` v2 の組み込み WebSocket を使う。永続化は libSQL adapter と `LibsqlUnitOfWorkProvider` を使う。

### スキーマ

- `todos` に `deleted_at`（tombstone）と `sync_seq` を追加する。`sync_seq` は書き込みごとに `sync_counter` テーブルから同一トランザクション内で採番する。
- `processed_events (event_id, processed_at)` を追加する。
- tombstone の保持期間は 30 日とする。prune 時に削除した最大の `sync_seq` を `sync_counter.pruned_seq` に記録する。

### port の追加

- `TodoRepository.delete` は soft delete とする。`findById` / `findAll` は tombstone を除外する。
- `TodoRepository.findByIdIncludingDeleted(id)` を追加し、`applyEvent` が「削除済み」と「未作成」を区別するために使う。
- `TodoRepository.replace(todo)` を追加し、クライアントの `applyRemoteChange` が OCC を経由せずに snapshot を書くために使う。
- `UnitOfWorkContext.markProcessed(eventId)` を追加し、`processed_events` への書き込みを apply と同一トランザクションに入れる。既存の `IdempotencyStore` port は worker スコープ用として残す。

### エンドポイント

- `POST /sync/push` — event の配列を受け取り、1 件ずつ `applyEvent` を `UnitOfWorkProvider.run` 内で実行する。1 event = 1 UoW とし、1 件の失敗は他に波及しない。レスポンスは event ごとに `{ id, result }` で、`result` は `applied | noop | retryable { reason } | rejected { reason, snapshot }` とする。リクエスト全体を 400 で落とすのは envelope が壊れているときだけ。
- `GET /sync/pull?since=<seq>` — `since` より大きい `sync_seq` の行を `SyncChange[]` と最新 cursor で返す。`since` を省略した場合は tombstone を除いた全件。`since < pruned_seq` の場合は `410`。
- `GET /sync/ws?since=<seq>` — 接続直後に `since` 以降の差分を流し、以降は push が適用されるたびに `SyncChange` を配信する。

認証はスコープ外とするが、最初の同期リクエストの `401` を `SyncGateway` のエラー経路で受け、relay 停止とログイン遷移につなげられる構造にする。

### サーバー側バリデーション

1. transport boundary（Hono handler）— zod で envelope の形と DoS 対策を見る。`events` は長さ 100 以下、ボディサイズ上限、各 event は `{ id: uuid, type: 既知の event type, aggregateId: string, occurredAt: iso datetime, payload: unknown }`。違反は 400 でリクエスト全体を拒否する。
2. event decode（application 層）— `todoEventDecoders` を per-event で通す。payload の形違いと `IdGenerator.validate` 不通過は `rejected(validation)`、`TodoTitle.create` の `BusinessRuleError` は `rejected(business)`。`buildEventDecoder` の失敗を per-event の `rejected` に読み替える薄い層を挟む。
3. domain 適用（`applyEvent`）— tombstone あり → no-op、`created` の id 重複 → no-op、`event.id` が `processed_events` にある → noop。aggregate の所有者 ≠ actor を `ForbiddenError` → `rejected(forbidden)` にする位置をここに設ける。

## ライブラリ選定

| 役割 | 採用 | 備考 |
| --- | --- | --- |
| ビルド | Vite 8（Rolldown） | `build.target` を modern に絞り polyfill を捨てる |
| ルーター | `@tanstack/react-router` + `@tanstack/router-plugin`（`autoCodeSplitting: true`） | ルート単位で chunk 分割 |
| reactive ストア | `@tanstack/db` / `@tanstack/react-db` | immutable 前提、live query、optimistic transaction |
| IndexedDB | `idb` | repository / UoW の抽象は自前にあるため schema 層は不要 |
| 同期サーバー | `hono` + `@hono/node-server` | fetch 標準、WebSocket 組み込み |
| PWA | `vite-plugin-pwa` | Phase 6 の precache |
| コマンドパレット | `cmdk` | 検索対象は collection |
| バリデーション | `zod` | IDB 行と同期ペイロードを境界で検証 |
| テスト | `vitest` + `fake-indexeddb` | IDB adapter を Node で integration test |

### 採用しないもの

- `@tanstack/browser-db-sqlite-persistence` — SQLite WASM + OPFS 前提で IndexedDB 実装がない
- `@tanstack/offline-transactions` — outbox が entity 書き込みと同一トランザクションにならない
- `sonnes/indexeddb-collection` — 成熟度不足
- MobX — mutable なオブジェクトプール前提で immutable な domain 方針と衝突する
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

`adapters/indexeddb/` と `di/browser.ts` を実装し、`apps/web` を TanStack Router 単体の CSR に組み替える。起動 → IDB からハイドレート → 一覧描画 → toggle が IDB に書かれる → リロードしても残る、を縦に通す。行単位の live query で 1 行の toggle が他の行を再レンダリングしないことを確認する。TanStack DB の custom collection と `createOptimisticAction` を検証し、ストア選定を確定する。`fake-indexeddb` で adapter の integration test を書く。

### Phase 3: 全ミューテーションと outbox

add / rename / delete を移植する。IDB 版 `OutboxRepository`（`countPending` / `listQuarantined` を含む）を実装し、`processOutboxEvents` を Web Locks のリーダー上で回す。BroadcastChannel の `changed` / `kick` / `status` を実装し、2 タブ間で mutation が伝播することを確認する。`SyncGateway` は常に `unreachable` を返す null adapter で動かし、pending インジケータと `online` 契機の kick を確認する。

### Phase 4: 同期サーバー

`apps/sync-server` を作り、tombstone・`sync_seq`・`processed_events` を libSQL schema に足して push / pull / ws を実装する。`applyEvent` を両側で共有し、HTTP 版 `SyncGateway`・`bootstrap`・`applyRemoteChange` を実装して、2 タブ・2 ブラウザで変更が伝播することを確認する。次をテストで固定する。

- toggle × rename の可換、rename × rename の LWW、delete 優先
- `rejected` の quarantine と snapshot によるロールバック
- `unreachable` が `attempts` を増やさないこと
- ws 先行購読 → pull → バッファ適用で取りこぼしがないこと
- 自分の echo を適用しても pending が消えないこと
- `410` からの bootstrap やり直し

### Phase 5: 速さのデザイン

1 文字 / 2 文字のキーボードショートカット、`cmdk` のコマンドパレット、`tokens.css` へのアニメーショントークン（`--speed-quick: .1s` / `--speed-regular: .25s` / `--speed-slow: .35s`、`transform` と `opacity` のみ）を入れる。

### Phase 6: ロード最適化

app shell CSS の `<head>` インライン化、テーマの事前適用、可変フォント 1 本化、`vite-plugin-pwa` による precache、ルート chunk の `modulepreload` を入れる。

### Phase 7: ドキュメント

CLAUDE.md の Frontend / Reference runtimes 節と `docs/frontend_implementation_example.md`、`docs/test.md` を SPA 版に書き直す。`docs/runtime_node.md` は同期サーバーの運用ガイドに改める。

## CLAUDE.md への影響

- Frontend 節の「server component をデフォルトにする」「mutation は server component → client island → React 19 primitives の三層」「per-fragment streaming」は廃止する。置き換わる原則は「UI は collection の live query だけを読む」「行は自分の id で購読し、リストは id の並びだけを購読する」「mutation は optimistic action 経由で usecase を呼ぶ」「IDB を UI から直接読まない」「タブ間の通知は BroadcastChannel、IDB は永続化のみ」である。
- Input validation の「transport boundary」は、ブラウザ側では UI 入力（フォーム）、サーバー側では `POST /sync/push` のペイロードになる。
- Key concepts の Outbox に「network 到達不能は失敗に数えない（`unreachable`）」を加える。
- Reference runtimes 節は削除し、ブラウザランタイムと同期サーバーの 2 つの entry point を記述する。
- Principles / Architecture / Error handling の各節はそのまま有効である。

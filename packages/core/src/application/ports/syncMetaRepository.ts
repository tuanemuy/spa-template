/**
 * Per-workspace sync bookkeeping on the client.
 *
 * `cursor` is the highest server `sync_seq` this replica has fully applied.
 * Its *presence* is the "do we have something to show?" signal at startup:
 * a replica with a cursor renders straight from local storage without
 * touching the network; one without has never bootstrapped and must pull
 * a snapshot first (or start empty when offline).
 */
export interface SyncMetaRepository {
  getCursor(): Promise<number | null>;
  setCursor(cursor: number): Promise<void>;
}

import type { SyncMetaRepository } from "@repo/core/application/ports/syncMetaRepository";
import type { IndexedDbDatabase } from "./client";
import { mapIdbError } from "./helpers";
import { META_CURSOR_KEY } from "./schema";

export class IndexedDbSyncMetaRepository implements SyncMetaRepository {
  constructor(private readonly db: IndexedDbDatabase) {}

  getCursor(): Promise<number | null> {
    return mapIdbError("Failed to read sync cursor", async () => {
      const row = await this.db.get("meta", META_CURSOR_KEY);
      return row?.value ?? null;
    });
  }

  setCursor(cursor: number): Promise<void> {
    return mapIdbError("Failed to write sync cursor", async () => {
      await this.db.put("meta", { key: META_CURSOR_KEY, value: cursor });
    });
  }
}

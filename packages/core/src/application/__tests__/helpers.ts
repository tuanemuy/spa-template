// Test harness for application-layer integration tests.
//
// Each test gets an isolated, migrated libSQL database from the adapter
// harness (`adapters/libsql/__tests__/helpers.ts`) and a container that
// exposes both the request and worker scopes — the suites exercise
// usecases and worker pipelines together. Production code uses one scope
// or the other, never this fat shape.
import {
  createTestContainer as createLibsqlTestContainer,
  type TestContainer as LibsqlTestContainer,
} from "@repo/core/adapters/libsql/__tests__/helpers";
import type {
  RequestContainer,
  WorkerContainer,
} from "@repo/core/application/di/types";
import { content } from "@repo/core/config";
import { afterEach, beforeEach } from "vitest";

export type TestContainer = RequestContainer &
  WorkerContainer &
  Pick<LibsqlTestContainer, "db" | "client" | "close">;

export async function createTestContainer(): Promise<TestContainer> {
  const libsql = await createLibsqlTestContainer();
  return {
    config: {
      ...content,
      appUrl: "http://localhost:3000",
    },
    unitOfWorkProvider: libsql.unitOfWorkProvider,
    outboxRepository: libsql.outboxRepository,
    idempotencyStore: libsql.idempotencyStore,
    clock: libsql.clock,
    idGenerator: libsql.idGenerator,
    logger: libsql.logger,
    db: libsql.db,
    client: libsql.client,
    close: libsql.close,
  };
}

/**
 * Suite hook that yields a fresh `TestContainer` per test and closes
 * (and deletes) its database afterwards.
 */
export function setupTestContainer(): () => TestContainer {
  let container: TestContainer | null = null;
  beforeEach(async () => {
    container = await createTestContainer();
  });
  afterEach(() => {
    container?.close();
    container = null;
  });
  return () => {
    if (container === null) {
      throw new Error(
        "setupTestContainer(): container accessed outside a test",
      );
    }
    return container;
  };
}

import { describe, expect, it } from "vitest";
import {
  clearSessionHint,
  type HintStorage,
  readSessionHint,
  SESSION_STORAGE_KEY,
  writeSessionHint,
} from "../sessionHint";

function memoryStorage(initial: Record<string, string> = {}): HintStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

const hint = {
  userId: "u1",
  userName: "Alice",
  workspaceId: "w1",
  workspaceName: "Team",
};

describe("session hint", () => {
  it("round-trips through storage", () => {
    const storage = memoryStorage();
    writeSessionHint(hint, storage);
    expect(readSessionHint(storage)).toEqual(hint);
    clearSessionHint(storage);
    expect(readSessionHint(storage)).toBeNull();
  });

  it("reads null for anything that is not the shape this build writes", () => {
    for (const raw of [
      "{",
      "null",
      JSON.stringify({ userId: "u1" }),
      JSON.stringify({ ...hint, workspaceId: "" }),
      JSON.stringify({ ...hint, extra: true }),
    ]) {
      expect(
        readSessionHint(memoryStorage({ [SESSION_STORAGE_KEY]: raw })),
      ).toBeNull();
    }
  });

  it("tolerates storage that throws or is absent", () => {
    const broken: HintStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    expect(readSessionHint(broken)).toBeNull();
    expect(() => writeSessionHint(hint, broken)).not.toThrow();
    expect(() => clearSessionHint(broken)).not.toThrow();
    expect(readSessionHint(null)).toBeNull();
  });
});

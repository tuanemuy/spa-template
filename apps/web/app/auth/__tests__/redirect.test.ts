import { describe, expect, it } from "vitest";
import { safeRedirect } from "../redirect";

const ORIGIN = "https://app.example";

describe("safeRedirect", () => {
  it("keeps a path on this origin, with its query and hash", () => {
    expect(safeRedirect("/todo", ORIGIN)).toBe("/todo");
    expect(safeRedirect("/todo?x=1#row", ORIGIN)).toBe("/todo?x=1#row");
    expect(safeRedirect("/", ORIGIN)).toBe("/");
  });

  it("refuses anything that would leave the origin", () => {
    for (const value of [
      "https://evil.example/",
      "//evil.example/",
      "/\\evil.example",
      "/\\\\evil.example",
      "javascript:alert(1)",
      "todo",
      "",
    ]) {
      expect(safeRedirect(value, ORIGIN)).toBeNull();
    }
  });

  it("is null when there is nothing to honour", () => {
    expect(safeRedirect(undefined, ORIGIN)).toBeNull();
    expect(safeRedirect("/todo", "")).toBeNull();
  });
});

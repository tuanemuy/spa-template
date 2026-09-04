import { describe, expect, it } from "vitest";
import { matchesQuery, searchLabels, searchTitles } from "../search";

const rows = [
  { id: "5", title: "牛乳を買う" },
  { id: "4", title: "Buy milk" },
  { id: "3", title: "milk the cow" },
  { id: "2", title: "ＭＩＬＫ shake" },
  { id: "1", title: "unrelated" },
];

describe("matchesQuery", () => {
  it("is case-, width- and order-insensitive and needs every term", () => {
    expect(matchesQuery("Buy milk", "MILK buy")).toBe(true);
    expect(matchesQuery("ＭＩＬＫ shake", "milk")).toBe(true);
    expect(matchesQuery("Buy milk", "milk cow")).toBe(false);
    expect(matchesQuery("anything", "   ")).toBe(true);
  });
});

describe("searchTitles", () => {
  it("returns prefix matches first, then the rest, within the limit", () => {
    expect(searchTitles(rows, "milk", 10).map((r) => r.id)).toEqual([
      "3",
      "2",
      "4",
    ]);
    expect(searchTitles(rows, "milk", 2).map((r) => r.id)).toEqual(["3", "2"]);
  });

  it("returns the first rows in order for an empty query", () => {
    expect(searchTitles(rows, "", 2).map((r) => r.id)).toEqual(["5", "4"]);
  });
});

describe("searchLabels", () => {
  const items = [
    { label: "ホームへ移動", group: "移動" },
    { label: "名前を変更", group: "Todo" },
  ];

  it("matches against the group as well as the label", () => {
    expect(searchLabels(items, "移動")).toHaveLength(1);
    expect(searchLabels(items, "todo 名前")).toEqual([items[1]]);
    expect(searchLabels(items, "")).toBe(items);
  });
});

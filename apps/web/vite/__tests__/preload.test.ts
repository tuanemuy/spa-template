import { describe, expect, it } from "vitest";
import { type BundleFile, preloadTags } from "../preload";

const html = `<html><head>
<script type="module" crossorigin src="/assets/index-abc.js"></script>
<link rel="modulepreload" crossorigin href="/assets/react-def.js">
<link rel="stylesheet" crossorigin href="/assets/index-ghi.css">
</head><body></body></html>`;

const files: BundleFile[] = [
  { fileName: "assets/index-abc.js", kind: "chunk" },
  { fileName: "assets/react-def.js", kind: "chunk" },
  { fileName: "assets/todo-jkl.js", kind: "chunk" },
  { fileName: "assets/about-mno.js", kind: "chunk" },
  { fileName: "assets/index-ghi.css", kind: "asset" },
  { fileName: "assets/inter-latin-pqr.woff2", kind: "asset" },
  { fileName: "assets/icon-stu.svg", kind: "asset" },
];

describe("preloadTags", () => {
  it("modulepreloads every chunk the html does not reference yet", () => {
    const hrefs = preloadTags(html, files, "/")
      .filter((tag) => tag.attrs?.rel === "modulepreload")
      .map((tag) => tag.attrs?.href);
    expect(hrefs).toEqual(["/assets/todo-jkl.js", "/assets/about-mno.js"]);
  });

  it("preloads the font with crossorigin=anonymous, ahead of the chunks", () => {
    const tags = preloadTags(html, files, "/");
    expect(tags[0]?.attrs).toEqual({
      rel: "preload",
      as: "font",
      type: "font/woff2",
      crossorigin: "anonymous",
      href: "/assets/inter-latin-pqr.woff2",
    });
    expect(tags.filter((tag) => tag.attrs?.as === "font")).toHaveLength(1);
  });

  it("ignores stylesheets and other assets", () => {
    const hrefs = preloadTags(html, files, "/").map((tag) => tag.attrs?.href);
    expect(hrefs).not.toContain("/assets/index-ghi.css");
    expect(hrefs).not.toContain("/assets/icon-stu.svg");
  });

  it("honours a non-root base", () => {
    const tags = preloadTags(html, files, "/app/");
    expect(tags.map((tag) => tag.attrs?.href)).toContain(
      "/app/assets/todo-jkl.js",
    );
  });
});

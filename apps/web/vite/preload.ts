import type { HtmlTagDescriptor, Plugin } from "vite";

/** The parts of a build output entry the preload tags depend on. */
export type BundleFile = Readonly<{
  fileName: string;
  kind: "chunk" | "asset";
}>;

/**
 * `<link>` tags for everything in the bundle that `index.html` does not
 * reference yet: every lazily imported chunk (the route chunks) gets a
 * `modulepreload`, and the web font a `preload` with
 * `crossorigin="anonymous"`. Vite only preloads the entry's static
 * imports; the route chunks would otherwise load one after another as
 * `import()` discovers them.
 *
 * The font must be preloaded with `crossorigin` because font fetches are
 * CORS requests even on the same origin — without it the preload and the
 * CSS-initiated fetch do not share a response.
 */
export function preloadTags(
  html: string,
  files: readonly BundleFile[],
  base: string,
): HtmlTagDescriptor[] {
  const fonts: HtmlTagDescriptor[] = [];
  const chunks: HtmlTagDescriptor[] = [];
  for (const file of files) {
    const href = `${base}${file.fileName}`;
    if (html.includes(href)) continue;
    if (file.kind === "chunk") {
      chunks.push({
        tag: "link",
        attrs: { rel: "modulepreload", crossorigin: true, href },
        injectTo: "head",
      });
    } else if (file.fileName.endsWith(".woff2")) {
      fonts.push({
        tag: "link",
        attrs: {
          rel: "preload",
          as: "font",
          type: "font/woff2",
          crossorigin: "anonymous",
          href,
        },
        injectTo: "head",
      });
    }
  }
  return [...fonts, ...chunks];
}

/**
 * Build-only: the dev server serves modules on demand and the font from
 * its own URL space, so there is nothing to preload there.
 */
export function preloadPlugin(): Plugin {
  let base = "/";
  return {
    name: "spa-template:preload",
    apply: "build",
    configResolved(config) {
      base = config.base;
    },
    transformIndexHtml: {
      order: "post",
      handler(html, ctx) {
        if (ctx.bundle === undefined) return html;
        const files: BundleFile[] = Object.values(ctx.bundle).map((output) => ({
          fileName: output.fileName,
          kind: output.type,
        }));
        return preloadTags(html, files, base);
      },
    },
  };
}

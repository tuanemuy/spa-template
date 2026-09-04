/**
 * A post-login destination taken from the URL is honoured only when it
 * resolves to a path on this origin. It is resolved with the URL parser
 * rather than checked as a prefix: browsers read `//host` and `/\host`
 * alike as protocol-relative, and only the parser knows every spelling.
 */
export function safeRedirect(
  value: string | undefined,
  origin: string = currentOrigin(),
): string | null {
  if (value === undefined || !value.startsWith("/")) return null;
  let url: URL;
  try {
    url = new URL(value, origin);
  } catch {
    return null;
  }
  if (url.origin !== origin) return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

function currentOrigin(): string {
  return typeof location === "undefined" ? "" : location.origin;
}

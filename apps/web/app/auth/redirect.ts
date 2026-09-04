/**
 * A post-login destination taken from the URL is only honoured when it
 * is a path on this origin — anything else would be an open redirect.
 */
export function safeRedirect(value: string | undefined): string | null {
  if (value === undefined) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  return value;
}

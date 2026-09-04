/**
 * Palette search, pure. Everything it searches is already in memory (the
 * registry's commands, the todo collection), so a plain normalised
 * substring match is both fast enough and predictable: each
 * whitespace-separated term must occur somewhere in the text.
 */
export function normalizeText(text: string): string {
  return text.normalize("NFKC").toLowerCase().trim();
}

function terms(query: string): readonly string[] {
  return normalizeText(query).split(/\s+/).filter(Boolean);
}

export function matchesQuery(text: string, query: string): boolean {
  const haystack = normalizeText(text);
  return terms(query).every((term) => haystack.includes(term));
}

/**
 * Rows whose title matches, prefix matches first, at most `limit`. An
 * empty query returns the first `limit` rows in the given order.
 */
export function searchTitles<T extends Readonly<{ title: string }>>(
  rows: readonly T[],
  query: string,
  limit: number,
): readonly T[] {
  const needle = normalizeText(query);
  if (needle === "") return rows.slice(0, limit);
  const prefix: T[] = [];
  const rest: T[] = [];
  for (const row of rows) {
    if (!matchesQuery(row.title, query)) continue;
    (normalizeText(row.title).startsWith(needle) ? prefix : rest).push(row);
    if (prefix.length >= limit) break;
  }
  return [...prefix, ...rest].slice(0, limit);
}

export function searchLabels<
  T extends Readonly<{ label: string; group: string }>,
>(items: readonly T[], query: string): readonly T[] {
  if (normalizeText(query) === "") return items;
  return items.filter((item) =>
    matchesQuery(`${item.group} ${item.label}`, query),
  );
}

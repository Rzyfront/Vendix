/**
 * Normalizes the PUC code prefixes a selector accepts into the value of the
 * `code_prefixes` query param (`'5,6,7'`; `!NN` excludes a branch, e.g.
 * `'!54,!59,5,6,7'`), or `null` when there is no
 * restriction. Sorted and de-duplicated so equal sets share the first-page
 * cache of the lookup service.
 */
export function codePrefixesParam(
  prefixes: readonly string[] | null | undefined,
): string | null {
  const clean = Array.from(
    new Set((prefixes ?? []).map((p) => p.trim()).filter((p) => /^!?\d+$/.test(p))),
  ).sort();
  return clean.length ? clean.join(',') : null;
}

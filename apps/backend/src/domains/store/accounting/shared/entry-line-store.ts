/**
 * F9 · M5a (F9-R5): the single rule that decides the store of a journal entry
 * line. A line keeps its own store when it brings one; otherwise it copies the
 * store of the entry header. An entry of the organization (header without a
 * store) leaves its lines without a store too, so they read as «Sin
 * establecimiento (organización)», never as the first store.
 *
 * Every writer of `accounting_entry_lines` goes through this function (auto
 * entries, manual entries create/update, reversals, platform entries); reports
 * read the same rule back with `COALESCE(line.store_id, entry.store_id)`.
 */
export function entryLineStoreId(
  line_store_id: number | null | undefined,
  header_store_id: number | null | undefined,
): number | null {
  return line_store_id ?? header_store_id ?? null;
}

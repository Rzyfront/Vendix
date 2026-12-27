import { STAGING_IGNORED_TABLE_STATUSES, isStagingTableReplaced } from '../../staging/staging.types';
import { failedAiPages, handwrittenPages, type HandwrittenTable } from '../document/reread-pages';
import { isReceivedXmlRegistered } from './received-xml-delivery';

/**
 * Whether the registered documents were all the import had, by the same rules
 * as `can_confirm`: nothing else to load, no card open and no page the AI
 * could not read or has not read. Only then it closes.
 */
export function onlyReceivedXmlLeft(
  tables: readonly (HandwrittenTable & { id: bigint; target_key: string | null; decided_by: unknown })[],
  sources: readonly { id: number; pages_failed_ai: unknown; pages_pending?: number[] | null }[],
  open_decisions: readonly { table_id: bigint | null }[],
): boolean {
  const live = tables.filter((t) => !isStagingTableReplaced(t) && !STAGING_IGNORED_TABLE_STATUSES.includes(t.status));
  if (!live.some(isReceivedXmlRegistered)) return false;
  if (live.some((t) => !(t.target_key === 'received_documents_xml' && isReceivedXmlRegistered(t)))) return false;
  if (open_decisions.some((d) => d.table_id === null || live.some((t) => t.id.toString() === d.table_id?.toString()))) return false;
  return sources.every(
    (s) =>
      (s.pages_pending ?? []).length === 0 &&
      failedAiPages({ pages_failed_ai: s.pages_failed_ai, handwritten: handwrittenPages(s.id, tables) }).length === 0,
  );
}

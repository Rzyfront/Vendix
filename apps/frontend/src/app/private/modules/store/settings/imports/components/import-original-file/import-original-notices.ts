import type { ImportRunView } from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_ORIGINAL_COPY } from '../../constants/copy/apply';
import type { ImportConfirmNotice } from '../../services/apply.api';

/**
 * What the person must know of the files of a confirmed import: the same
 * cases «Cargar» answers once in its `notices`, read from the import itself so
 * they are there in any tab, for anyone and also when the original is deleted
 * later. A confirmed import keeps every file that finished uploading, so one
 * without a copy never arrived, unless a retry inherited it that way.
 */
export function importOriginalNotices(
  view: Pick<ImportRunView, 'sources' | 'retry_of'> | null,
): ImportConfirmNotice[] {
  const states = new Set((view?.sources ?? []).map((source) => source.original));
  const codes: ImportConfirmNotice['code'][] = [];
  if (states.has('deleted')) codes.push('original_deleted');
  if (states.has('none')) codes.push(view?.retry_of ? 'original_unavailable' : 'upload_incomplete');
  return codes.map((code) => ({ code, message: IMPORT_ORIGINAL_COPY.notices[code] }));
}

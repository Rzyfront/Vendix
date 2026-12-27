import { IMPORT_ENABLED_SCOPE } from '../../../../../../../shared/constants/import-decisions';
import type { ImportRowChoice, ImportTargetKey } from '../../../../../../../shared/constants/imports-contract';
import { importChoicesOn } from '../../constants/copy/review';
import type { ImportExistingGroup, ImportReviewRow } from '../../services/review.api';

/** What the person may do with a repeated row (ODD §18.4.3). The server decides; here it is only offered. */

const CHOICE_TARGETS: readonly ImportTargetKey[] = ['products', 'customers', 'suppliers'];

/** As the person reads them: what changes first, what changes nothing last. */
const CHOICE_ORDER: readonly ImportRowChoice[] = ['update', 'replace', 'create_separate', 'keep'];

const inOrder = (offered: readonly ImportRowChoice[]): ImportRowChoice[] => CHOICE_ORDER.filter((choice) => offered.includes(choice));

/** The repeated rows of this module can be chosen in this phase. */
export const importChoosable = (target: ImportTargetKey | null): boolean =>
  importChoicesOn() && !!target && CHOICE_TARGETS.includes(target);

/** Answers a row takes; none when there is nothing to choose. */
export function importRowChoices(row: ImportReviewRow, target: ImportTargetKey | null): ImportRowChoice[] {
  const offered = inOrder(row.existing_choices ?? []);
  return importChoosable(target) && !row.excluded && offered.length > 1 ? offered : [];
}

/** Answers for a whole group: a customer of another store can be added here, never replaced. */
export const importGroupOptions = (group: ImportExistingGroup): ImportRowChoice[] =>
  inOrder(IMPORT_ENABLED_SCOPE.existing_choices).filter((choice) => group !== 'other_store' || choice !== 'replace');

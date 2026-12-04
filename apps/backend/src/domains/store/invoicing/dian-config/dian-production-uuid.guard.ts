import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { isDianUuid } from '../providers/fiscal-production-readiness.service';

/**
 * F5 fix (P1-1): the wizard is permissive only where nothing reaches the DIAN.
 *
 * In `test` any text is saved and reported as pending («Software ID: no tiene
 * formato válido»), because the test set (DIAN_TEST_SET_010) judges it before a
 * single document is sent. A `production` configuration emits right away: a
 * mistyped "9547" reaches the DIAN as-is, the batch is discarded without a
 * verdict and the authorized consecutive is burned. So in production the shape
 * is enforced on every write (create and PATCH), even on a row that is already
 * `production/enabled`.
 *
 * Only values that are actually being written are checked: empty or absent
 * means "keep what is stored" (see `update()`), never a wipe.
 */
export function assertProductionDianUuids(
  environment: string | null | undefined,
  values: { software_id?: string | null; test_set_id?: string | null },
): void {
  if (environment !== 'production') return;

  const invalid: string[] = [];
  const software_id = (values.software_id ?? '').trim();
  const test_set_id = (values.test_set_id ?? '').trim();
  if (software_id && !isDianUuid(software_id)) invalid.push('Software ID');
  if (test_set_id && !isDianUuid(test_set_id)) invalid.push('Test Set ID');
  if (invalid.length === 0) return;

  const fields = invalid.join(' y el ');
  throw new VendixHttpException(
    ErrorCodes.DIAN_CONFIG_005,
    `En producción el ${fields} debe tener el formato que entrega la DIAN ` +
      '(8-4-4-4-12 caracteres, por ejemplo 1a2b3c4d-1a2b-1a2b-1a2b-1a2b3c4d5e6f). ' +
      'Cópialo de nuevo desde el portal de habilitación de la DIAN.',
    { fields: invalid },
  );
}

/**
 * Values to judge on an update. Normally only what the request writes, so a
 * legacy production row with an older value can still be renamed or edited.
 * When the update MOVES the row into production (only possible at org level;
 * the store level refuses it and goes through `promoteToProduction`), the
 * stored values are judged too: `test` accepted any text (verifier B2).
 */
export function productionUuidCandidates(
  dto: { environment?: string | null; software_id?: string | null; test_set_id?: string | null },
  stored: { environment?: string | null; software_id?: string | null; test_set_id?: string | null },
): { software_id?: string | null; test_set_id?: string | null } {
  const promoting =
    dto.environment === 'production' && stored.environment !== 'production';
  if (!promoting) {
    return { software_id: dto.software_id, test_set_id: dto.test_set_id };
  }
  return {
    software_id: dto.software_id || stored.software_id,
    test_set_id: dto.test_set_id || stored.test_set_id,
  };
}

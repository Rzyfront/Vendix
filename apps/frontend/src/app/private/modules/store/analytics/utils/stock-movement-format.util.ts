import { formatPanelDateTime, formatStoreDateTime } from '../../../../../shared/utils/date.util';
import { StockMovementReport } from '../interfaces/inventory-analytics.interface';

/**
 * QUI-618 — display helpers of the inventory movements log.
 *
 * `date` is an INSTANT (UTC ISO from the API). The screen shows it on the
 * STORE's wall clock, never the browser's, so a movement made at 23:00 in the
 * store is not shown on the next day.
 */

/** Store-local `DD/MM/YYYY HH:mm` of a movement; `''` when missing or invalid. */
export function formatMovementDateTime(
  value: string | null | undefined,
  tz: string,
): string {
  if (!value) return '';
  return formatPanelDateTime(value, tz);
}

/** Raw UTC instant for the tooltip (`DD/MM/YYYY HH:mm UTC`); `''` when missing or invalid. */
export function formatMovementUtc(value: string | null | undefined): string {
  const utc = value ? formatStoreDateTime(value, 'UTC') : '';
  return utc ? `${utc} UTC` : '';
}

const REFERENCE_LABELS: Record<
  NonNullable<StockMovementReport['reference_type']>,
  string
> = {
  purchase: 'Orden de Compra',
  sale: 'Orden de Venta',
  transfer: 'Transferencia',
  return: 'Devolución',
};

/**
 * Source document of a movement (`Orden de Compra #12`), or `''` when the
 * movement did not record one. Never invents an id.
 */
export function formatMovementReference(
  row: Pick<StockMovementReport, 'reference_id' | 'reference_type'>,
): string {
  if (!row.reference_id) return '';
  const label = row.reference_type ? REFERENCE_LABELS[row.reference_type] : '';
  return label ? `${label} #${row.reference_id}` : `#${row.reference_id}`;
}

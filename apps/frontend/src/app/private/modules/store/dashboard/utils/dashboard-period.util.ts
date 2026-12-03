/**
 * Period selector shared by the store dashboard and the organization overview
 * (Mis Tiendas, QUI-1035). Both views offer the same presets and name the
 * previous comparable period the same way, so the "vs ayer" / "vs mes ant."
 * sub-labels always describe the comparison the backend actually made.
 */

export interface PeriodPresetOption {
  value: string;
  label: string;
}

/** Presets of the period selector, in display order. */
export const PERIOD_PRESET_OPTIONS: readonly PeriodPresetOption[] = [
  { value: 'today', label: 'Hoy' },
  { value: 'yesterday', label: 'Ayer' },
  { value: 'thisWeek', label: 'Esta Semana' },
  { value: 'lastWeek', label: 'Semana Pasada' },
  { value: 'thisMonth', label: 'Este Mes' },
  { value: 'lastMonth', label: 'Mes Pasado' },
  { value: 'thisYear', label: 'Este Año' },
  { value: 'lastYear', label: 'Año Pasado' },
  { value: 'custom', label: 'Personalizado' },
];

/** What the previous equivalent period is called, per selected preset. */
export function getPeriodComparisonLabel(preset: string): string {
  switch (preset) {
    case 'today':
      return 'ayer';
    case 'yesterday':
      return 'día ant.';
    case 'thisWeek':
    case 'lastWeek':
      return 'semana ant.';
    case 'thisMonth':
    case 'lastMonth':
      return 'mes ant.';
    case 'thisYear':
    case 'lastYear':
      return 'año ant.';
    default:
      return 'período ant.';
  }
}

/** Visible label of a preset value ('' when unknown). */
export function getPeriodPresetLabel(preset: string): string {
  return PERIOD_PRESET_OPTIONS.find((o) => o.value === preset)?.label ?? '';
}

export type CustomRangeResult =
  | { valid: true; date_from: string; date_to: string }
  | { valid: false; error: string };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validates a "Personalizado" range before it is sent: both dates are required
 * and the start cannot be after the end. Dates are `YYYY-MM-DD`, so a string
 * comparison is a calendar comparison (no timezone shift).
 */
export function validateCustomRange(
  start: string | null | undefined,
  end: string | null | undefined,
): CustomRangeResult {
  const from = (start ?? '').trim();
  const to = (end ?? '').trim();
  if (!from || !to) {
    return { valid: false, error: 'Elige la fecha de inicio y la fecha de fin.' };
  }
  if (!ISO_DATE.test(from) || !ISO_DATE.test(to)) {
    return { valid: false, error: 'Las fechas no tienen un formato válido.' };
  }
  if (from > to) {
    return {
      valid: false,
      error: 'La fecha de inicio no puede ser posterior a la fecha de fin.',
    };
  }
  return { valid: true, date_from: from, date_to: to };
}

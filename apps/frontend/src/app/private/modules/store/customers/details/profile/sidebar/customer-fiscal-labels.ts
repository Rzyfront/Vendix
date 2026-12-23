// Fiscal responsibility labels live in the shared
// `fiscal-responsibilities.constants.ts` (it also normalizes raw RUT codes).
const TAX_REGIME_LABELS: Record<string, string> = {
  COMUN: 'Régimen común',
  SIMPLIFICADO: 'Régimen simplificado',
  GRAN_CONTRIBUYENTE: 'Gran contribuyente',
  AUTORRETENEDOR: 'Autorretenedor',
  ESPECIAL: 'Régimen especial',
  NO_APLICA: 'No aplica',
};

/** Human label of a tax regime code; «—» when empty. */
export function getTaxRegimeLabel(regime: string | null | undefined): string {
  return regime ? (TAX_REGIME_LABELS[regime] ?? regime) : '—';
}


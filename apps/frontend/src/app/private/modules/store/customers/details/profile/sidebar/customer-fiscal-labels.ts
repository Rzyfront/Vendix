const TAX_REGIME_LABELS: Record<string, string> = {
  COMUN: 'Régimen común',
  SIMPLIFICADO: 'Régimen simplificado',
  GRAN_CONTRIBUYENTE: 'Gran contribuyente',
  AUTORRETENEDOR: 'Autorretenedor',
  ESPECIAL: 'Régimen especial',
  NO_APLICA: 'No aplica',
};

const FISCAL_RESPONSIBILITY_LABELS: Record<string, string> = {
  'R-99-PN': 'No aplica - Persona natural consumidor',
  'O-13': 'Gran contribuyente',
  'O-14': 'Informante de precios de transferencia',
  'O-15': 'Autorretenedor',
  'O-16': 'Obligado a llevar libros',
  'O-17': 'Responsable de IVA (legacy)',
  'O-19': 'Responsable de INC',
  'O-22': 'No responsable de IVA (legacy)',
  'O-32': 'Responsable de ICUI (bebidas azucaradas)',
  'O-33': 'Responsable de INC (ultraprocesados)',
  'O-47': 'Régimen simple de tributación',
  'O-48': 'Responsable de IVA',
  'O-49': 'No responsable de IVA',
};

/** Human label of a tax regime code; «—» when empty. */
export function getTaxRegimeLabel(regime: string | null | undefined): string {
  return regime ? (TAX_REGIME_LABELS[regime] ?? regime) : '—';
}

/** Human label of a DIAN fiscal responsibility code (falls back to the code). */
export function getFiscalResponsibilityLabel(code: string): string {
  return FISCAL_RESPONSIBILITY_LABELS[code] ?? code;
}

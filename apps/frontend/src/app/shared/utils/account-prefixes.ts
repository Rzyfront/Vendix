/**
 * Única fuente de los prefijos PUC que aceptan los selectores de cuenta del
 * frontend. Espeja las reglas del backend (`*_ACCOUNT_RULE`): si una cambia,
 * cambia aquí y en ningún otro sitio. Un prefijo con `!` excluye esa rama.
 */

/** Ingreso: 41 y 42, sin 4175 (devoluciones en ventas, que es contra-ingreso). */
export const REVENUE_ACCOUNT_PREFIXES: readonly string[] = ['41', '42', '!4175'];

/**
 * Retención por pagar según el tipo del concepto (`withholdingConceptAccountRule`):
 * retefuente 2365, reteiva 2367, reteica 2368.
 */
export function withholdingAccountPrefixesFor(
  type: string | null | undefined,
): readonly string[] {
  switch (type) {
    case 'reteiva':
      return ['2367'];
    case 'reteica':
      return ['2368'];
    default:
      return ['2365'];
  }
}

/** Gasto de la categoría de gasto: clases 5, 6 y 7 sin 54 (renta) ni 59 (cierre). */
export const EXPENSE_CATEGORY_ACCOUNT_PREFIXES: readonly string[] = [
  '5',
  '6',
  '7',
  '!54',
  '!59',
];

/** Gasto por depreciación o amortización (5160, 5165, 5260, 5265) o costos indirectos (73). */
export const DEPRECIATION_EXPENSE_ACCOUNT_PREFIXES: readonly string[] = [
  '5160',
  '5165',
  '5260',
  '5265',
  '73',
];

/** Depreciación acumulada: 1592 y 1597. */
export const ACCUMULATED_DEPRECIATION_ACCOUNT_PREFIXES: readonly string[] = [
  '1592',
  '1597',
];

/** Costo del activo fijo: 150 a 158 (nunca 159). */
export const FIXED_ASSET_COST_ACCOUNT_PREFIXES: readonly string[] = [
  '150',
  '151',
  '152',
  '153',
  '154',
  '155',
  '156',
  '157',
  '158',
];

import {
  ACCUMULATED_DEPRECIATION_ACCOUNT_PREFIXES,
  DEPRECIATION_EXPENSE_ACCOUNT_PREFIXES,
  EXPENSE_CATEGORY_ACCOUNT_PREFIXES,
  FIXED_ASSET_COST_ACCOUNT_PREFIXES,
  REVENUE_ACCOUNT_PREFIXES,
  withholdingAccountPrefixesFor,
} from './account-prefixes';

describe('account-prefixes (fuente única)', () => {
  it('ingreso: 41 y 42 sin 4175', () => {
    expect(REVENUE_ACCOUNT_PREFIXES.join(',')).toBe('41,42,!4175');
  });

  it('retenciones por tipo: retefuente 2365, reteiva 2367 y reteica 2368', () => {
    expect(withholdingAccountPrefixesFor('retefuente')).toEqual(['2365']);
    expect(withholdingAccountPrefixesFor('reteiva')).toEqual(['2367']);
    expect(withholdingAccountPrefixesFor('reteica')).toEqual(['2368']);
    expect(withholdingAccountPrefixesFor(null)).toEqual(['2365']);
  });

  it('gasto de categoría: clases 5, 6 y 7 sin 54 ni 59', () => {
    expect(EXPENSE_CATEGORY_ACCOUNT_PREFIXES).toEqual(['5', '6', '7', '!54', '!59']);
  });

  it('activos fijos: gasto, depreciación acumulada y costo 150 a 158', () => {
    expect(DEPRECIATION_EXPENSE_ACCOUNT_PREFIXES).toEqual(['5160', '5165', '5260', '5265', '73']);
    expect(ACCUMULATED_DEPRECIATION_ACCOUNT_PREFIXES).toEqual(['1592', '1597']);
    expect(FIXED_ASSET_COST_ACCOUNT_PREFIXES.length).toBe(9);
    expect(FIXED_ASSET_COST_ACCOUNT_PREFIXES).not.toContain('159');
  });
});

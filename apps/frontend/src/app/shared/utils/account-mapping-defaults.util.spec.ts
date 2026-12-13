import {
  accountCodeNameLabel,
  defaultAccountLabel,
  inheritedHintFor,
  withholdingMappingKeyFor,
} from './account-mapping-defaults.util';

describe('account-mapping-defaults.util', () => {
  const rows = [
    { mapping_key: 'expense.approved.expense', account_code: '519595', description: 'Gastos Diversos', effective_account_code: '519595', effective_account_name: 'Otros' },
    { mapping_key: 'invoice.validated.revenue', account_code: '413595', plan_account_name: 'Venta de otros' },
    { mapping_key: 'sin.cuenta', account_code: '' },
  ];

  it('prefiere la cuenta efectiva y su nombre', () => {
    expect(inheritedHintFor(rows, 'expense.approved.expense')).toEqual({ code: '519595', name: 'Otros' });
  });

  it('sin cuenta efectiva usa la de la fila y el nombre del plan', () => {
    expect(inheritedHintFor(rows, 'invoice.validated.revenue')).toEqual({ code: '413595', name: 'Venta de otros' });
  });

  it('toma la primera llave que tenga cuenta y devuelve null si ninguna', () => {
    expect(inheritedHintFor(rows, 'sin.cuenta', 'invoice.validated.revenue')?.code).toBe('413595');
    expect(inheritedHintFor(rows, 'no.existe')).toBeNull();
    expect(inheritedHintFor(null, 'x')).toBeNull();
  });

  it('el rótulo dice qué cuenta se usará', () => {
    expect(defaultAccountLabel({ code: '519595', name: 'Otros' })).toBe('Por defecto: 519595 · Otros');
    expect(defaultAccountLabel({ code: '519595', name: '' })).toBe('Por defecto: 519595');
    expect(defaultAccountLabel(null)).toBe('Por defecto');
    expect(accountCodeNameLabel(' ', 'x')).toBe('');
  });

  it('la llave de la retención sigue el tipo del concepto', () => {
    expect(withholdingMappingKeyFor('reteiva')).toBe('withholding.practiced.reteiva_payable');
    expect(withholdingMappingKeyFor('reteica')).toBe('withholding.practiced.reteica_payable');
    expect(withholdingMappingKeyFor('retefuente')).toBe('withholding.practiced.retefuente_payable');
    expect(withholdingMappingKeyFor(null)).toBe('withholding.practiced.retefuente_payable');
  });
});

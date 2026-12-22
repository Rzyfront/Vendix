import {
  accountCodeNameLabel,
  defaultAccountBlockedTextFor,
  defaultAccountLabel,
  defaultAccountProblemFor,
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

  describe('R4 — una cuenta por defecto que el motor no usa no se muestra como default', () => {
    const blocking = ['meaning_mismatch', 'missing', 'not_postable', 'inactive'] as const;

    for (const status of blocking) {
      it(`con estado ${status} no hay cuenta heredada y sí aviso`, () => {
        const blockedRows = [
          { mapping_key: 'expense.approved.expense', account_code: '519595', account_status: status },
        ];
        expect(inheritedHintFor(blockedRows, 'expense.approved.expense')).toBeNull();
        expect(defaultAccountProblemFor(blockedRows, 'expense.approved.expense')).toBe(
          'La cuenta por defecto no sirve: los asientos irán a Partidas por clasificar. Corrígela en Mapeos.',
        );
      });
    }

    it('con estado equivalent u ok sigue mostrando la cuenta y no hay aviso', () => {
      for (const status of ['equivalent', 'ok'] as const) {
        const okRows = [
          { mapping_key: 'k', account_code: '519595', effective_account_code: '519595', effective_account_name: 'Otros', account_status: status },
        ];
        expect(inheritedHintFor(okRows, 'k')).toEqual({ code: '519595', name: 'Otros' });
        expect(defaultAccountProblemFor(okRows, 'k')).toBeNull();
      }
    });

    it('el rótulo de lista avisa en vez de nombrar la cuenta', () => {
      const blockedRows = [{ mapping_key: 'k', account_status: 'missing' as const }];
      expect(defaultAccountLabel(null, defaultAccountBlockedTextFor(blockedRows, 'k'))).toBe(
        'Por defecto: no sirve, va a Partidas por clasificar',
      );
      expect(defaultAccountBlockedTextFor([{ mapping_key: 'k', account_status: 'ok' }], 'k')).toBeNull();
    });

    it('QUI-1248: nombra la transitoria del plan de la tienda', () => {
      const named = [
        { mapping_key: 'k', account_status: 'missing' as const, suspense_account_code: '289505', suspense_account_name: 'Cuentas en revisión' },
      ];
      expect(defaultAccountProblemFor(named, 'k')).toContain('irán a Cuentas en revisión.');
      expect(defaultAccountBlockedTextFor(named, 'k')).toBe('no sirve, va a Cuentas en revisión');
    });

    it('QUI-1248: si el plan no tiene transitoria, dice que quedan pendientes', () => {
      const pending = [
        { mapping_key: 'k', account_status: 'missing' as const, suspense_account_code: null, suspense_account_name: null },
      ];
      expect(defaultAccountProblemFor(pending, 'k')).toContain('quedarán pendientes en Contabilidad');
      expect(defaultAccountBlockedTextFor(pending, 'k')).toBe('no sirve, queda pendiente');
    });
  });

  it('la llave de la retención sigue el tipo del concepto', () => {
    expect(withholdingMappingKeyFor('reteiva')).toBe('withholding.practiced.reteiva_payable');
    expect(withholdingMappingKeyFor('reteica')).toBe('withholding.practiced.reteica_payable');
    expect(withholdingMappingKeyFor('retefuente')).toBe('withholding.practiced.retefuente_payable');
    expect(withholdingMappingKeyFor(null)).toBe('withholding.practiced.retefuente_payable');
  });
});

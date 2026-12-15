import {
  changedMappingRows,
  mappingsStepConfirmation,
  proposalSource,
  SUGGESTION_LOAD_FAILED_NOTICE,
  suggestionFromPayload,
  suggestionPatch,
} from './account-mapping-suggestion.util';

/**
 * H4 — «Aplicar propuesta» only fills the industry accounts of keys that
 * still follow the system default, plus keys stuck on an account that cannot
 * take entries. Merchant customisations are never overwritten.
 */
describe('suggestionPatch (H4)', () => {
  const items = [
    { mapping_key: 'invoice.validated.revenue', account_id: 414010, differs_from_default: true },
    { mapping_key: 'sale.cost_of_goods', account_id: 614010, differs_from_default: true },
    { mapping_key: 'payment.received.cash', account_id: 110505, differs_from_default: false },
    { mapping_key: 'expense.approved.expense', account_id: 519595, differs_from_default: false },
  ];

  it('aplica la cuenta de la industria solo a conceptos que siguen el default', () => {
    const patch = suggestionPatch(
      items,
      {
        'invoice.validated.revenue': 413505,
        'sale.cost_of_goods': 613505,
        'payment.received.cash': 111005,
        'expense.approved.expense': 513530,
      },
      {
        'invoice.validated.revenue': 'default',
        'sale.cost_of_goods': 'store',
        'payment.received.cash': 'store',
        'expense.approved.expense': 'organization',
      },
      {},
    );
    expect(patch).toEqual({ 'invoice.validated.revenue': 414010 });
  });

  it('corrige un concepto personalizado que hoy apunta a una cuenta que no recibe asientos', () => {
    const patch = suggestionPatch(
      items,
      { 'expense.approved.expense': 5195, 'payment.received.cash': 111005 },
      { 'expense.approved.expense': 'store', 'payment.received.cash': 'store' },
      { 'expense.approved.expense': 5195 },
    );
    expect(patch).toEqual({
      'invoice.validated.revenue': 414010,
      'sale.cost_of_goods': 614010,
      'expense.approved.expense': 519595,
    });
  });

  it('no vuelve a proponer lo que el formulario ya tiene (propuesta aplicada o guardada)', () => {
    const patch = suggestionPatch(
      items,
      { 'invoice.validated.revenue': 414010, 'sale.cost_of_goods': '614010' },
      {},
      {},
    );
    expect(patch).toEqual({});
  });

  it('si el usuario cambia a mano un concepto roto, deja de tratarlo como roto', () => {
    const patch = suggestionPatch(
      items.slice(3),
      { 'expense.approved.expense': 513530 },
      { 'expense.approved.expense': 'store' },
      { 'expense.approved.expense': 5195 },
    );
    expect(patch).toEqual({});
  });
});

/**
 * r6 H2 — seeded and migrated organisation rows sit on exactly the system
 * code (413505/613505) without the merchant having chosen it: the wizard
 * must still propose the industry account (414010/614010) for them.
 */
describe('proposalSource (r6 H2)', () => {
  it('una fila de organización en el código del sistema cuenta como default', () => {
    expect(proposalSource({ source: 'organization', is_system_default: true })).toBe('default');
    expect(proposalSource({ source: 'store', is_system_default: true })).toBe('default');
  });

  it('una fila en otro código conserva su origen y no se sobrescribe', () => {
    expect(proposalSource({ source: 'organization', is_system_default: false })).toBe('organization');
    expect(proposalSource({ source: 'store' })).toBe('store');
    expect(proposalSource({})).toBe('default');
  });

  // r7 H12: «Las cuentas que personalizaste no se cambian».
  it('una fila que el comercio confirmó (origin user) no se propone aunque sea el código del sistema', () => {
    expect(
      proposalSource({ source: 'organization', is_system_default: true, origin: 'user' }),
    ).toBe('organization');
    expect(proposalSource({ source: 'default', is_system_default: true, origin: 'user' })).toBe('store');
    expect(proposalSource({ source: 'store', is_system_default: true, origin: 'system' })).toBe('default');
  });

  it('un restaurante con filas sembradas recibe 414010/614010 y su personalización se respeta', () => {
    const rows = [
      { mapping_key: 'invoice.validated.revenue', source: 'organization', is_system_default: true },
      { mapping_key: 'sale.cost_of_goods', source: 'organization', is_system_default: true },
      { mapping_key: 'expense.approved.expense', source: 'organization', is_system_default: false },
    ];
    const sources = Object.fromEntries(rows.map((r) => [r.mapping_key, proposalSource(r)]));
    const patch = suggestionPatch(
      [
        { mapping_key: 'invoice.validated.revenue', account_id: 414010, differs_from_default: true },
        { mapping_key: 'sale.cost_of_goods', account_id: 614010, differs_from_default: true },
        { mapping_key: 'expense.approved.expense', account_id: 519595, differs_from_default: true },
      ],
      {
        'invoice.validated.revenue': 413505,
        'sale.cost_of_goods': 613505,
        'expense.approved.expense': 513530,
      },
      sources,
      {},
    );
    expect(patch).toEqual({
      'invoice.validated.revenue': 414010,
      'sale.cost_of_goods': 614010,
    });
  });
});

/**
 * r8 H4 — a proposal that failed to load is not hidden silently: it becomes an
 * empty proposal with a notice; a backend notice (chart without the proposed
 * auxiliaries) reaches the step as is.
 */
describe('suggestionFromPayload (r8 H4)', () => {
  it('a failed request (null) becomes an empty proposal with a notice', () => {
    expect(suggestionFromPayload(null)).toEqual({
      industry: '',
      industry_label: '',
      notice: SUGGESTION_LOAD_FAILED_NOTICE,
      items: [],
    });
  });

  it('unwraps the API envelope and keeps the backend notice', () => {
    const body = { industry: 'retail', industry_label: 'Comercio', notice: 'sin auxiliares', items: [] };
    expect(suggestionFromPayload({ success: true, data: body })).toBe(body);
  });

  it('a payload without items is treated as a failure', () => {
    expect(suggestionFromPayload({ data: { message: 'x' } })).toEqual(
      jasmine.objectContaining({
        notice: SUGGESTION_LOAD_FAILED_NOTICE,
        items: [],
      }),
    );
  });
});

/**
 * P1 = B — what the person sees and saves in the wizard: concepts that
 * require their choice are never applied, and «Continuar» saves only the rows
 * that changed, each with its origin.
 */
describe('requires_choice y filas cambiadas (S6)', () => {
  const items = [
    { mapping_key: 'invoice.validated.revenue', account_id: 414010, differs_from_default: true },
    { mapping_key: 'payroll.approved.health_employer', account_id: 510569, differs_from_default: true },
  ];

  it('«Aplicar propuesta» nunca aplica un concepto que requiere tu elección', () => {
    const patch = suggestionPatch(
      items,
      { 'invoice.validated.revenue': 413505, 'payroll.approved.health_employer': 510568 },
      {},
      { 'payroll.approved.health_employer': 510568 },
      [{ mapping_key: 'payroll.approved.health_employer' }],
    );
    expect(patch).toEqual({ 'invoice.validated.revenue': 414010 });
  });

  it('una fila con origen system sigue al default y recibe la cuenta de la industria', () => {
    expect(proposalSource({ source: 'store', origin: 'system' })).toBe('default');
    expect(proposalSource({ source: 'store', origin: 'user' })).toBe('store');
  });

  it('«Continuar» manda solo lo cambiado, con origen system si vino de la propuesta y no se editó', () => {
    const rows = changedMappingRows(
      {
        'invoice.validated.revenue': 414010,
        'sale.cost_of_goods': 614099,
        'payment.received.cash': 110505,
        'expense.approved.expense': null,
      },
      {
        'invoice.validated.revenue': 413505,
        'sale.cost_of_goods': 613505,
        'payment.received.cash': 110505,
        'expense.approved.expense': 519595,
      },
      { 'invoice.validated.revenue': 414010, 'sale.cost_of_goods': 614010 },
    );
    expect(rows).toEqual([
      { mapping_key: 'invoice.validated.revenue', account_id: 414010, origin: 'system' },
      // The person edited the proposed account afterwards: it is theirs.
      { mapping_key: 'sale.cost_of_goods', account_id: 614099, origin: 'user' },
    ]);
  });

  it('sin cambios no manda nada (nunca un PUT de todas las claves)', () => {
    expect(changedMappingRows({ a: 1, b: '2' }, { a: 1, b: 2 }, {})).toEqual([]);
  });

  it('una clave nueva elegida a mano se manda como user', () => {
    expect(changedMappingRows({ a: 7 }, { a: null }, {})).toEqual([
      { mapping_key: 'a', account_id: 7, origin: 'user' },
    ]);
  });
});

/**
 * r5 H1 — «Continuar» sin cambios: la regla del paso es la del backend
 * (`prefill.accounting_mappings.complete`), nunca un conteo de filas. Una
 * organización nueva no tiene filas (los defaults viven en código).
 */
describe('mappingsStepConfirmation (r5 H1)', () => {
  const dest = 'van a Partidas por Clasificar (289590)';

  it('organización nueva sin filas y paso completo → avanza como configurado', () => {
    expect(
      mappingsStepConfirmation({ complete: true, inherited: false, suspense_count: 0, suspense_destination: dest }),
    ).toEqual({
      kind: 'advance',
      variant: 'info',
      message: 'Este paso ya está configurado. Avanzando al siguiente paso.',
    });
  });

  it('tienda que hereda una configuración completa sin filas → avanza (antes se bloqueaba)', () => {
    expect(
      mappingsStepConfirmation({ complete: true, inherited: true, suspense_count: 0, suspense_destination: dest }).kind,
    ).toBe('advance');
  });

  it('tienda que hereda una configuración incompleta → bloquea con el motivo', () => {
    expect(
      mappingsStepConfirmation({ complete: false, inherited: true, suspense_count: 3, suspense_destination: dest }),
    ).toEqual({
      kind: 'blocked',
      message:
        'La configuración fiscal heredada todavía no tiene una cuenta válida para cada concepto. Complétala en el asistente de configuración fiscal de la organización, paso «Mapeos contables».',
    });
  });

  it('vista propia con conceptos a la transitoria → avanza con aviso, sin decir «configurado»', () => {
    expect(
      mappingsStepConfirmation({ complete: false, inherited: false, suspense_count: 2, suspense_destination: dest }),
    ).toEqual({
      kind: 'advance',
      variant: 'warning',
      message:
        '2 concepto(s) siguen sin cuenta válida: sus asientos van a Partidas por Clasificar (289590). Puedes elegirlas luego en Contabilidad → Mapeos.',
    });
  });

  it('alcance organización: manda a este paso del asistente, no a Mapeos (solo lectura)', () => {
    expect(
      mappingsStepConfirmation({ complete: false, inherited: false, suspense_count: 2, suspense_destination: dest, scope: 'organization' }),
    ).toEqual({
      kind: 'advance',
      variant: 'warning',
      message:
        '2 concepto(s) siguen sin cuenta válida: sus asientos van a Partidas por Clasificar (289590). Puedes elegirlas luego volviendo a este paso del asistente fiscal; Contabilidad → Mapeos solo las muestra.',
    });
  });

  it('alcance tienda explícito mantiene el texto de siempre', () => {
    expect(
      mappingsStepConfirmation({ complete: false, inherited: false, suspense_count: 2, suspense_destination: dest, scope: 'store' }).message,
    ).toContain('Puedes elegirlas luego en Contabilidad → Mapeos.');
  });
});

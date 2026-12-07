import {
  STORE_VISIBILITY_ENTITY_MODELS,
  STORE_VISIBILITY_ORG_MODELS,
  isOrganizationOwnedForStore,
  storeVisibilityWhere,
  withStoreVisibility,
} from './store-visibility.helper';

/**
 * F1 · T1.3 / T1.4 (F1-R4, F1-R6, F1-R10) — tabla A y tabla B del ODD de F1.
 */
describe('storeVisibilityWhere (F1 T1.3/T1.4)', () => {
  const ORG = { fiscal_scope: 'ORGANIZATION' as const, store_id: 70 };
  const STORE = { fiscal_scope: 'STORE' as const, store_id: 70 };
  const ORG_REQUEST = { fiscal_scope: 'ORGANIZATION' as const, store_id: null };

  it.each([...STORE_VISIBILITY_ENTITY_MODELS, ...STORE_VISIBILITY_ORG_MODELS])(
    '%s: una petición de organización no agrega nada',
    (model) => {
      expect(storeVisibilityWhere(model, ORG_REQUEST)).toEqual({});
    },
  );

  it.each([...STORE_VISIBILITY_ENTITY_MODELS])(
    '%s: con fiscal_scope STORE la consulta queda idéntica (F1-R10)',
    (model) => {
      expect(storeVisibilityWhere(model, STORE)).toEqual({});
    },
  );

  it.each([
    'accounting_entries',
    'payroll_runs',
    'payroll_settlements',
    'withholding_calculations',
    'fiscal_transmissions',
  ] as const)(
    '%s bajo ORGANIZATION: solo la tienda, sin los de la entidad',
    (model) => {
      expect(storeVisibilityWhere(model, ORG)).toEqual({ store_id: 70 });
    },
  );

  it.each([
    'fiscal_obligations',
    'tax_declaration_drafts',
    'fiscal_close_sessions',
  ] as const)('%s bajo ORGANIZATION: la tienda y lo del NIT', (model) => {
    expect(storeVisibilityWhere(model, ORG)).toEqual({
      OR: [{ store_id: 70 }, { store_id: null }],
    });
  });

  it('fiscal_operation_events: los de la entidad solo de obligación, declaración o cierre', () => {
    expect(storeVisibilityWhere('fiscal_operation_events', ORG)).toEqual({
      OR: [
        { store_id: 70 },
        {
          store_id: null,
          resource_type: {
            in: [
              'fiscal_obligation',
              'tax_declaration_draft',
              'fiscal_close_session',
              'fiscal_close_check',
            ],
          },
        },
      ],
    });
  });

  it('fiscal_evidences: las de la entidad solo si cuelgan de lo que la tienda ve', () => {
    const where: any = storeVisibilityWhere('fiscal_evidences', ORG);
    expect(where.OR[0]).toEqual({ store_id: 70 });
    expect(where.OR[1].store_id).toBeNull();
    expect(where.OR[1].OR).toHaveLength(3);
  });

  it('fiscal_evidences: el padre debe ser de la tienda o del NIT, nunca de la tienda hermana (P2-3)', () => {
    const where: any = storeVisibilityWhere('fiscal_evidences', ORG);
    const ownOrEntity = { OR: [{ store_id: 70 }, { store_id: null }] };
    expect(where.OR[1].OR).toEqual([
      { fiscal_obligations: { some: ownOrEntity } },
      { tax_declarations: { some: ownOrEntity } },
      { operation_events: { some: { close_session: { is: ownOrEntity } } } },
    ]);
  });

  it.each(['invoice_resolutions', 'accounting_account_mappings'] as const)(
    '%s: configuración del NIT completa en lectura',
    (model) => {
      expect(storeVisibilityWhere(model, ORG)).toEqual({});
    },
  );

  it.each([STORE, ORG])('tabla B en %o: quita lo de otra tienda', (ctx) => {
    for (const model of [
      'accounts_payable',
      'payroll_novelties',
      'fixed_assets',
      'budgets',
    ] as const) {
      expect(storeVisibilityWhere(model, ctx)).toEqual({
        OR: [{ store_id: 70 }, { store_id: null }],
      });
    }
    expect(storeVisibilityWhere('accounts_receivable', ctx)).toEqual({
      store_id: 70,
    });
    // QUI-1142: solo las retenciones tardías de las compras de esta tienda.
    expect(storeVisibilityWhere('late_withholdings', ctx)).toEqual({
      store_id: 70,
    });
    expect(storeVisibilityWhere('employee_advances', ctx)).toEqual({
      employee: {
        employee_stores: { some: { store_id: 70, status: 'active' } },
      },
    });
    expect(storeVisibilityWhere('bank_accounts', ctx)).toEqual({});
  });

  describe('withStoreVisibility', () => {
    it('sin nada que agregar devuelve el mismo where', () => {
      const where = { id: 1 };
      expect(withStoreVisibility(where, 'accounting_entries', STORE)).toBe(
        where,
      );
    });

    it('conserva el OR del llamador con AND', () => {
      const where = { OR: [{ a: 1 }, { b: 2 }] };
      expect(withStoreVisibility(where, 'accounting_entries', ORG)).toEqual({
        AND: [where, { store_id: 70 }],
      });
    });
  });

  it('isOrganizationOwnedForStore solo marca store_id null en petición de tienda', () => {
    expect(isOrganizationOwnedForStore({ store_id: null }, ORG)).toBe(true);
    expect(isOrganizationOwnedForStore({ store_id: 70 }, ORG)).toBe(false);
    expect(isOrganizationOwnedForStore({ store_id: null }, ORG_REQUEST)).toBe(
      false,
    );
  });
});

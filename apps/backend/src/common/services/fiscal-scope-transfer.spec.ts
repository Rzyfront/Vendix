import { planFiscalScopeTransfer } from './fiscal-scope-transfer';

/**
 * QUI-1451 — antes de confirmar, la persona ve qué cambia, qué se conserva y qué
 * falta, y ninguna tienda que factura se queda sin facturar. NIT inventados.
 */
const NOW = new Date('2027-02-01T12:00:00Z');
const NIT = '900111222';
const OTHER_NIT = '800333444';
const days = (n: number) => new Date(NOW.getTime() + n * 86_400_000);

const FISCAL_DATA = {
  legal_name: 'Empresa Inventada SAS',
  municipality_code: '11001',
  department: 'Bogotá',
};

function store(id: number, name: string, nit: string | null, extra: object = {}) {
  return {
    id,
    name,
    is_active: true,
    tax_id: nit,
    legal_name: null,
    ciiu_code: null,
    store_settings: { settings: { fiscal_data: { ...FISCAL_DATA, nit } } },
    addresses: [],
    ...extra,
  };
}
const config = (id: number, store_id: number | null, nit: string, extra: object = {}) => ({
  id,
  store_id,
  nit,
  configuration_type: 'invoicing',
  enablement_status: 'enabled',
  environment: 'production',
  certificate_expiry: days(200),
  ...extra,
});
const resolution = (id: number, store_id: number, prefix: string, extra: object = {}) => ({
  id,
  accounting_entity_id: store_id * 10,
  store_id,
  document_type: 'sales_invoice',
  prefix,
  range_from: 1,
  range_to: 1000,
  current_number: 50,
  valid_to: days(300),
  is_active: true,
  is_test_numbering: false,
  archived_at: null,
  ...extra,
});

function plan(
  input: {
    organization_nit?: string;
    platform_nit?: string;
    /** Entidades que ya tienen plan de cuentas. */
    charts?: number[];
    stores: any[];
    /** La organización ya existe como entidad (999): estuvo antes en este modo. */
    organization_entity?: boolean;
    configs?: any[];
    resolutions?: any[];
    /** Facturas sin aceptar, por entidad. */
    unsent?: Record<number, number>;
    banks?: string[];
    /** Recibe facturas de proveedores por correo. */
    inbox?: boolean;
    /** Ya activó los eventos de compra ante la DIAN. */
    buyer_events?: boolean;
    /** Las tiendas ya tienen contabilidad registrada. */
    books?: boolean;
    /** Anticipos a proveedores: lo pagado y lo que ya se cruzó. */
    advances?: { paid: number; crossed: number };
  },
  options = {},
) {
  const organization = {
    id: 1,
    name: 'Grupo',
    organization_settings: {
      settings: { fiscal_data: input.organization_nit ? { nit: input.organization_nit } : {} },
    },
    addresses: [],
  };
  const configs = input.configs ?? [];
  const client: any = {
    organizations: {
      findUnique: jest.fn(async ({ where }: any) =>
        where.id === 99
          ? {
              tax_id: null,
              organization_settings: { settings: { fiscal_data: { nit: input.platform_nit } } },
            }
          : organization,
      ),
      findFirst: jest.fn(async () => (input.platform_nit ? { id: 99 } : null)),
    },
    stores: { findMany: jest.fn(async () => input.stores) },
    accounting_entities: {
      findMany: jest.fn(async () => [
        ...input.stores.map((s) => ({
          id: s.id * 10,
          store_id: s.id,
          scope: 'STORE',
          fiscal_scope: 'STORE',
        })),
        ...(input.organization_entity
          ? [{ id: 999, store_id: null, scope: 'ORGANIZATION', fiscal_scope: 'ORGANIZATION' }]
          : []),
      ]),
    },
    dian_configurations: {
      findMany: jest.fn(async ({ where }: any) => (where.organization_id === 99 ? [] : configs)),
    },
    invoice_resolutions: { findMany: jest.fn(async () => input.resolutions ?? []) },
    invoices: {
      groupBy: jest.fn(async () =>
        Object.entries(input.unsent ?? {}).map(([id, count]) => ({
          accounting_entity_id: Number(id),
          _count: { _all: count },
        })),
      ),
    },
    bank_accounts: {
      findMany: jest.fn(async () => (input.banks ?? []).map((name) => ({ name }))),
    },
    accounting_entries: {
      findFirst: jest.fn(async () => (input.books ? { id: 1 } : null)),
      aggregate: jest.fn(async ({ where }: any) => ({
        _sum: {
          total_debit:
            input.advances?.[
              where.source_type === 'purchase_order.advance_payment' ? 'paid' : 'crossed'
            ] ?? null,
        },
      })),
    },
    document_reception_email_inboxes: {
      findFirst: jest.fn(async () => (input.inbox ? { id: 1 } : null)),
    },
    document_reception_connections: { findFirst: jest.fn(async () => null) },
    received_buyer_event_enablements: {
      findFirst: jest.fn(async () => (input.buyer_events ? { id: 1 } : null)),
    },
    chart_of_accounts: {
      findFirst: jest.fn(async ({ where }: any) => {
        const charts = input.charts ?? [];
        if (where.OR) return null;
        const found = where.accounting_entity_id
          ? charts.includes(where.accounting_entity_id)
          : charts.length > 0;
        return found ? { id: 1 } : null;
      }),
    },
  };
  return planFiscalScopeTransfer(client, 1, options, NOW);
}
const codes = (p: { blockers: Array<{ code: string }> }) => p.blockers.map((b) => b.code);

describe('planFiscalScopeTransfer (QUI-1451)', () => {
  it('una tienda habilitada y la organización sin NIT: conserva todo y no pregunta nada', async () => {
    const result = await plan({
      stores: [store(1, 'Norte', NIT)],
      configs: [config(5, 1, NIT)],
      resolutions: [resolution(7, 1, 'NOR')],
    });
    expect(result.blockers).toEqual([]);
    expect(result.nit).toBe(NIT);
    expect(result.configs_to_copy.map((c) => c.id)).toEqual([5]);
    expect(result.resolutions_to_move).toEqual([
      { row: expect.objectContaining({ id: 7, current_number: 50 }), store_id: 1 },
    ]);
    expect(result.fiscal_data).toMatchObject({ nit: NIT, legal_name: 'Empresa Inventada SAS' });
    expect(result.summary.numberings).toEqual([
      expect.objectContaining({ store_name: 'Norte', prefix: 'NOR', last_number: 50 }),
    ]);
    expect(result.summary.missing).toEqual([]);
  });

  it('varias tiendas habilitadas: pide elegir la principal y conserva todas las numeraciones', async () => {
    const input = {
      stores: [store(1, 'Norte', NIT), store(2, 'Sur', NIT)],
      configs: [config(5, 1, NIT), config(6, 2, NIT)],
      resolutions: [resolution(7, 1, 'NOR'), resolution(8, 2, 'SUR')],
    };
    expect(codes(await plan(input))).toEqual(['FISCAL_SCOPE_PRINCIPAL_STORE_REQUIRED']);

    const chosen = await plan(input, { principal_store_id: 2 });
    expect(chosen.blockers).toEqual([]);
    expect(chosen.configs_to_copy.map((c) => c.id)).toEqual([6]);
    expect(chosen.resolutions_to_move.map((m) => m.row.id).sort()).toEqual([7, 8]);
  });

  it('completa con otra tienda del mismo NIT la habilitación que la principal no tiene', async () => {
    const result = await plan(
      {
        stores: [store(1, 'Norte', NIT), store(2, 'Sur', NIT)],
        configs: [
          config(5, 1, NIT),
          config(6, 2, NIT),
          config(9, 2, NIT, { configuration_type: 'support_document' }),
        ],
      },
      { principal_store_id: 1 },
    );
    expect(result.configs_to_copy.map((c) => c.id)).toEqual([5, 9]);
  });

  it('una tienda con otro NIT que factura bloquea el cambio y se nombra', async () => {
    const result = await plan({
      organization_nit: NIT,
      stores: [store(1, 'Norte', NIT), store(2, 'Otra', OTHER_NIT)],
      configs: [config(5, 1, NIT), config(6, 2, OTHER_NIT)],
      resolutions: [resolution(7, 1, 'NOR'), resolution(8, 2, 'OTR')],
    });
    expect(codes(result)).toEqual(['FISCAL_SCOPE_DIFFERENT_NIT_STORES']);
    expect(result.blockers[0].message).toContain('«Otra»');
    expect(result.resolutions_to_move.map((m) => m.row.id)).toEqual([7]);
  });

  it('una tienda con otro NIT que no factura solo avisa', async () => {
    const result = await plan({
      stores: [store(1, 'Norte', NIT), store(2, 'Otra', OTHER_NIT)],
      configs: [config(5, 1, NIT)],
    });
    expect(result.blockers).toEqual([]);
    expect(result.warnings.join(' ')).toContain('«Otra» tiene otro NIT');
  });

  it('NIT de la organización distinto al de la tienda: pide confirmar y respeta la elección', async () => {
    const input = {
      organization_nit: OTHER_NIT,
      stores: [store(1, 'Norte', NIT)],
      configs: [config(5, 1, NIT)],
    };
    const asked = await plan(input);
    expect(codes(asked)).toEqual(['FISCAL_SCOPE_NIT_CONFIRMATION_REQUIRED']);
    expect(asked.summary.nit_options.map((o) => o.nit)).toEqual([OTHER_NIT, NIT]);

    const store_nit = await plan(input, { nit: NIT });
    expect(store_nit.blockers).toEqual([]);
    expect(store_nit.fiscal_data).toMatchObject({ nit: NIT, tax_id: NIT });

    // Con el de la organización, la tienda que factura se quedaría sin facturar.
    expect(codes(await plan(input, { nit: OTHER_NIT }))).toEqual([
      'FISCAL_SCOPE_DIFFERENT_NIT_STORES',
    ]);
  });

  it('sin plan de cuentas en la organización, copia el de la principal o el de otra del mismo NIT', async () => {
    const input = {
      stores: [store(1, 'Norte', NIT), store(2, 'Sur', NIT), store(3, 'Otra', OTHER_NIT)],
      configs: [config(5, 1, NIT)],
    };
    const own = await plan({ ...input, charts: [10, 20] });
    expect(own.chart_source).toEqual({ entity_id: 10, store_id: 1 });
    expect(own.summary.conserved.join(' ')).toContain('El plan de cuentas de «Norte»');
    expect((await plan({ ...input, charts: [20] })).chart_source).toEqual({
      entity_id: 20,
      store_id: 2,
    });

    // El de una tienda con otro NIT no se copia: se dice que falta.
    const foreign = await plan({ ...input, charts: [30] });
    expect(foreign.chart_source).toBeNull();
    expect(foreign.summary.missing.map((m) => m.message).join(' ')).toContain('plan de cuentas');
  });

  it('con las pruebas aprobadas sin activar, lo dice y no promete que ya factura', async () => {
    const result = await plan({
      stores: [store(1, 'Norte', NIT)],
      configs: [config(5, 1, NIT, { enablement_status: 'test_set_passed', environment: 'test' })],
    });
    expect(result.summary.conserved.join(' ')).toContain('Falta activarla');
    expect(result.summary.conserved.join(' ')).not.toContain('La habilitación ante la DIAN');
    expect(result.summary.missing.map((m) => m.message).join(' ')).toContain('Activar facturación');
  });

  it('antes de confirmar avisa que volver a un NIT por tienda no es inmediato', async () => {
    const result = await plan({
      stores: [store(1, 'Norte', NIT)],
      configs: [config(5, 1, NIT)],
      resolutions: [resolution(7, 1, 'NOR')],
    });
    expect(result.warnings.join(' ')).toContain('Volver después');
  });

  it.each([
    [{ paid: 500, crossed: 200 }, true],
    [{ paid: 500, crossed: 500 }, false],
  ])('anticipos a proveedores %j: avisa solo si falta cruzar alguno', async (advances, warns) => {
    const result = await plan({
      stores: [store(1, 'Norte', NIT)],
      configs: [config(5, 1, NIT)],
      resolutions: [resolution(7, 1, 'NOR')],
      advances,
    });
    expect(result.summary.missing).toEqual(
      warns
        ? [{ message: expect.stringContaining('anticipos a proveedores'), link: '/admin/purchase-orders' }]
        : [],
    );
  });

  it('una tienda de demostración con el NIT de Vendix no se mezcla', async () => {
    const result = await plan({
      platform_nit: OTHER_NIT,
      stores: [store(1, 'Norte', NIT), store(2, 'Demo', OTHER_NIT)],
      configs: [config(5, 1, NIT), config(6, 2, OTHER_NIT)],
    });
    expect(result.nit).toBe(NIT);
    expect(codes(result)).toEqual(['FISCAL_SCOPE_DIFFERENT_NIT_STORES']);
    expect(result.blockers[0].message).toContain('tienda de demostración');
    expect(result.configs_to_copy.map((c) => c.id)).toEqual([5]);
  });

  it.each([
    [-3, 'está vencido'],
    [10, 'vence en 10 días'],
  ])('certificado a %s días: se avisa antes de confirmar', async (offset, text) => {
    const result = await plan({
      stores: [store(1, 'Norte', NIT)],
      configs: [config(5, 1, NIT, { certificate_expiry: days(offset) })],
    });
    expect(result.warnings.join(' ')).toContain(text);
    expect(result.summary.missing.map((m) => m.message).join(' ')).toContain(text);
  });

  it('mismo prefijo: bloquea si las dos numeraciones están en uso; una archivada queda como historial', async () => {
    const input = (extra: object) => ({
      stores: [store(1, 'Norte', NIT), store(2, 'Sur', NIT)],
      configs: [config(5, 1, NIT)],
      resolutions: [resolution(7, 1, 'FE', extra), resolution(8, 2, 'FE')],
    });
    expect(codes(await plan(input({})))).toEqual(['FISCAL_SCOPE_NUMBERING_COLLISION']);

    const archived = await plan(input({ archived_at: days(-1), is_active: false }));
    expect(archived.blockers).toEqual([]);
    expect(archived.resolutions_to_move.map((m) => m.row.id)).toEqual([8]);
  });

  it('un prefijo que la organización ya usó no se repite: pide otro, no «archiva la anterior»', async () => {
    const result = await plan({
      stores: [store(1, 'Norte', NIT)],
      organization_entity: true,
      configs: [config(5, 1, NIT)],
      resolutions: [
        resolution(6, 1, 'NOR', { accounting_entity_id: 999, archived_at: days(-10) }),
        resolution(7, 1, 'NOR'),
      ],
    });
    expect(codes(result)).toEqual(['FISCAL_SCOPE_NUMBERING_COLLISION']);
    expect(result.blockers[0].message).toContain('aunque esté archivada');
    expect(result.blockers[0].message).toContain('otro prefijo para «Norte»');
  });

  it('nombra lo que hay que resolver: facturas sin aceptar, bancos y otro software ante la DIAN', async () => {
    const result = await plan(
      {
        stores: [store(1, 'Norte', NIT), store(2, 'Sur', NIT)],
        configs: [
          config(5, 1, NIT, { software_id: 'a' }),
          config(6, 2, NIT, { software_id: 'b' }),
        ],
        resolutions: [resolution(7, 1, 'NOR'), resolution(8, 2, 'SUR')],
        unsent: { 20: 2 },
        banks: ['Ahorros'],
      },
      { principal_store_id: 1 },
    );
    expect(result.blockers).toEqual([]);
    expect(result.summary.missing).toEqual([
      {
        message: expect.stringContaining('Hay 2 facturas o notas de «Sur» sin aceptar'),
        link: '/admin/invoicing/invoices',
      },
      { message: expect.stringContaining('la cuenta bancaria «Ahorros»'), link: null },
    ]);
    expect(result.warnings).toContainEqual(expect.stringContaining('«Sur» factura hoy con otro software'));
    // La promesa de antes no era cierta con el mes cerrado.
    expect(result.summary.conserved.join(' ')).toContain('primero hay que reabrir ese mes');
  });

  it('facturas de proveedores: el correo se conserva y los eventos de compra hay que activarlos de nuevo', async () => {
    const result = await plan({
      stores: [store(1, 'Norte', NIT)],
      configs: [config(5, 1, NIT)],
      resolutions: [resolution(7, 1, 'NOR')],
      inbox: true,
      buyer_events: true,
    });
    expect(result.blockers).toEqual([]);
    expect(result.summary.conserved).toContainEqual(
      expect.stringContaining('La recepción de facturas de proveedores'),
    );
    expect(result.summary.missing).toEqual([
      { message: expect.stringContaining('eventos de compra ante la DIAN'), link: null },
    ]);
  });

  it('si las tiendas ya llevan contabilidad, avisa de los saldos iniciales y de la renta del año', async () => {
    const result = await plan({
      stores: [store(1, 'Norte', NIT)],
      configs: [config(5, 1, NIT)],
      resolutions: [resolution(7, 1, 'NOR')],
      books: true,
    });
    expect(result.blockers).toEqual([]);
    expect(result.summary.missing).toEqual([
      { message: expect.stringContaining('saldos iniciales de inventario'), link: null },
      { message: expect.stringContaining('Para la renta del año del cambio'), link: null },
    ]);
  });

  it('dos series de notas con el mismo prefijo no bloquean: la segunda tienda abre una propia', async () => {
    const note = { document_type: 'credit_note' };
    const result = await plan({
      stores: [store(1, 'Norte', NIT), store(2, 'Sur', NIT)],
      configs: [config(5, 1, NIT)],
      resolutions: [resolution(7, 1, 'NCVS', note), resolution(8, 2, 'NCVS', note)],
    });
    expect(result.blockers).toEqual([]);
    expect(result.resolutions_to_move.map((m) => m.row.id)).toEqual([7]);
    expect(result.warnings.join(' ')).toContain('«Sur»');
  });

  it('organización con un NIT por tienda: el cambio no la afecta, cada una conserva lo suyo', async () => {
    const result = await plan({
      stores: [store(1, 'Norte', NIT), store(2, 'Sur', OTHER_NIT)],
      configs: [config(5, 1, NIT), config(6, 2, OTHER_NIT)],
    });
    expect(codes(result)).toEqual(['FISCAL_SCOPE_NIT_CONFIRMATION_REQUIRED']);
    expect(result.configs_to_copy).toEqual([]);
    expect(result.resolutions_to_move).toEqual([]);
  });
});

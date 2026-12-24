import {
  assertNoSameIssuerRangeOverlap,
  lockSameIssuerNumberingPrefixes,
  sameIssuerEntityIds,
} from './same-issuer-numbering.util';
import { FakeDb } from './numbering-fake-db.testing';

/**
 * Regla de Rafael (11-dic-2026): «No importa que diferentes tiendas tengan el
 * mismo prefijo siempre que la numeración sea independiente.» Solo se rechaza
 * el cruce de rangos bajo el MISMO NIT.
 */
const ORG = 94;

const createClient = (
  rows: any[],
  tax: Record<number, string | null>,
  dianNits: Record<number, Array<{ nit: string | null }>> = {},
) => ({
  $executeRaw: jest.fn(async () => 0),
  accounting_entities: {
    findFirst: jest.fn(async ({ where }: any) =>
      where.id in tax
        ? {
            organization_id: ORG,
            tax_id: tax[where.id],
            dian_configurations: dianNits[where.id] ?? [],
          }
        : null,
    ),
    findMany: jest.fn(async ({ where }: any) =>
      where.organization_id === ORG
        ? Object.entries(tax).map(([id, tax_id]) => ({
            id: Number(id),
            tax_id,
            dian_configurations: dianNits[Number(id)] ?? [],
          }))
        : [],
    ),
  },
  invoice_resolutions: {
    findMany: jest.fn(async ({ where }: any) =>
      rows.filter(
        (r) =>
          where.accounting_entity_id.in.includes(r.accounting_entity_id) &&
          String(r.prefix).toLowerCase() ===
            String(where.prefix.equals).toLowerCase() &&
          r.document_type === where.document_type &&
          r.range_from <= where.range_from.lte &&
          r.range_to >= where.range_to.gte &&
          (where.id?.not === undefined || r.id !== where.id.not),
      ),
    ),
  },
});

/** Serie interna NCVS de Licores K&K (tienda 138), vigente. */
const ncvsDeKK = (over: any = {}) => ({
  id: 500,
  accounting_entity_id: 138,
  store_id: 138,
  document_type: 'credit_note',
  prefix: 'NCVS',
  range_from: 1,
  range_to: 10000000,
  current_number: 12,
  is_active: true,
  archived_at: null,
  valid_to: new Date('2126-01-01'),
  store: { id: 138, name: 'Licores K&K' },
  establishments: [],
  ...over,
});

const input = (over: any = {}) => ({
  organization_id: ORG,
  accounting_entity_id: 122,
  prefix: 'NCVS',
  document_type: 'credit_note',
  range_from: 1,
  range_to: 10000000,
  ...over,
});

describe('same-issuer-numbering.util', () => {
  it('NIT distinto: Kava 11 abre su NCVS aunque Licores K&K ya lo tenga (no bloquea por prefijo)', async () => {
    const client = createClient([ncvsDeKK()], {
      122: '901111111-1',
      138: '902222222-2',
    });
    await expect(
      assertNoSameIssuerRangeOverlap(client, input()),
    ).resolves.toBeUndefined();
  });

  it('mismo NIT: la serie interna NCVS que se cruza se rechaza con 018', async () => {
    const client = createClient([ncvsDeKK()], {
      122: '901.111.111-1',
      138: '901111111',
    });
    await expect(
      assertNoSameIssuerRangeOverlap(client, input()),
    ).rejects.toMatchObject({
      errorCode: 'INVOICING_RESOLUTION_018',
      message:
        'El rango 1–10000000 del prefijo NCVS se cruza con el de la tienda Licores K&K, que factura con el mismo NIT; ajusta el rango o el prefijo.',
    });
  });

  it('mismo NIT con rangos disjuntos: permitido', async () => {
    const client = createClient(
      [ncvsDeKK({ document_type: 'sales_invoice', prefix: 'LKVS', range_from: 1, range_to: 1000 })],
      { 122: '901111111', 138: '901111111' },
    );
    await expect(
      assertNoSameIssuerRangeOverlap(
        client,
        input({ document_type: 'sales_invoice', prefix: 'lkvs', range_from: 1001, range_to: 2000 }),
      ),
    ).resolves.toBeUndefined();
  });

  it('SETP sigue exento aunque el mismo NIT tenga el rango de pruebas', async () => {
    const client = createClient(
      [ncvsDeKK({ document_type: 'sales_invoice', prefix: 'SETP', range_from: 990000000, range_to: 995000000 })],
      { 122: '901111111', 138: '901111111' },
    );
    await expect(
      assertNoSameIssuerRangeOverlap(
        client,
        input({ document_type: 'sales_invoice', prefix: 'setp', range_from: 990000000, range_to: 995000000 }),
      ),
    ).resolves.toBeUndefined();
    expect(client.invoice_resolutions.findMany).not.toHaveBeenCalled();
  });

  it('mismo NIT solo en la config DIAN (sin tax_id): el cruce se detecta igual que en la 017', async () => {
    const client = createClient(
      [ncvsDeKK()],
      { 122: null, 138: '901111111-1' },
      { 122: [{ nit: '901.111.111-1' }] },
    );
    await expect(
      sameIssuerEntityIds(client, { organization_id: ORG, accounting_entity_id: 122 }),
    ).resolves.toEqual([122, 138]);
    await expect(
      assertNoSameIssuerRangeOverlap(client, input()),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_RESOLUTION_018' });
  });

  it('tax_id heredado igual pero NIT DIAN distinto: NO son mismo emisor, el cruce pasa', async () => {
    const client = createClient(
      [ncvsDeKK()],
      { 122: '900999999-1', 138: '900999999-1' },
      { 122: [{ nit: '901111111-1' }], 138: [{ nit: '902.222.222' }] },
    );
    await expect(
      sameIssuerEntityIds(client, { organization_id: ORG, accounting_entity_id: 122 }),
    ).resolves.toEqual([122]);
    await expect(
      sameIssuerEntityIds(client, { organization_id: ORG, accounting_entity_id: 138 }),
    ).resolves.toEqual([138]);
    await expect(
      assertNoSameIssuerRangeOverlap(client, input({ lock_in_transaction: true })),
    ).resolves.toBeUndefined();
    const keys = (client.$executeRaw as jest.Mock).mock.calls.map((c) => c[1]);
    expect(keys).toEqual(['numbering:901111111:ncvs:credit_note']);
  });

  it('NIT DIAN igual con tax_id distinto: mismo emisor, el cruce se rechaza con 018', async () => {
    const client = createClient(
      [ncvsDeKK()],
      { 122: '900999999', 138: '800555444-2' },
      { 122: [{ nit: '901.111.111-1' }], 138: [{ nit: '901111111' }] },
    );
    await expect(
      assertNoSameIssuerRangeOverlap(client, input()),
    ).rejects.toMatchObject({ errorCode: 'INVOICING_RESOLUTION_018' });
  });

  it.each([
    ['tax_id propio', '900123456-8'],
    ['tax_id heredado de la organización', '900999999-1'],
  ])(
    'mismo NIT DIAN con el DV pegado en una tienda (%s): sigue siendo el mismo emisor',
    async (_caso, tax_id) => {
      const client = createClient(
        [ncvsDeKK()],
        { 122: tax_id, 138: tax_id },
        { 122: [{ nit: '9001234568' }], 138: [{ nit: '900123456' }] },
      );
      await expect(
        assertNoSameIssuerRangeOverlap(client, input({ lock_in_transaction: true })),
      ).rejects.toMatchObject({ errorCode: 'INVOICING_RESOLUTION_018' });
      const keys = (client.$executeRaw as jest.Mock).mock.calls.map((c) => c[1]);
      expect(keys).toEqual(['numbering:900123456:ncvs:credit_note']);
    },
  );

  it('dentro de una transacción toma el candado (NIT, prefijo, tipo) de la 017 antes de leer', async () => {
    const client = createClient([], { 122: '901111111-1', 138: '902222222' });
    await assertNoSameIssuerRangeOverlap(
      client,
      input({ lock_in_transaction: true, prefix: ' Ncvs ' }),
    );
    expect(client.$executeRaw).toHaveBeenCalledTimes(1);
    const call = (client.$executeRaw as jest.Mock).mock.calls[0] as any[];
    expect(call.slice(1)).toEqual(['numbering:901111111:ncvs:credit_note']);
    expect(
      (client.$executeRaw as jest.Mock).mock.invocationCallOrder[0],
    ).toBeLessThan(
      (client.invoice_resolutions.findMany as jest.Mock).mock.invocationCallOrder[0],
    );
  });

  it('sin NIT legible el candado es por la propia entidad, nunca más amplio', async () => {
    const client = createClient([], { 122: null });
    await assertNoSameIssuerRangeOverlap(client, input({ lock_in_transaction: true }));
    const call = (client.$executeRaw as jest.Mock).mock.calls[0] as any[];
    expect(call.slice(1)).toEqual(['numbering:entity-122:ncvs:credit_note']);
  });

  it('sin tax_id solo cuenta la propia entidad', async () => {
    const client = createClient([ncvsDeKK()], { 122: null, 138: null });
    await expect(sameIssuerEntityIds(client, { organization_id: ORG, accounting_entity_id: 122 }))
      .resolves.toEqual([122]);
    await expect(
      assertNoSameIssuerRangeOverlap(client, input()),
    ).resolves.toBeUndefined();
  });

  describe('lockSameIssuerNumberingPrefixes', () => {
    it('toma cada llave (NIT, prefijo, tipo) una vez, en orden total NIT → prefijo, y devuelve los prefijos bajo candado', async () => {
      const db = new FakeDb({
        accounting_entities: [
          // Dos configs DIAN que discrepan: una llave por NIT; el tax_id no aporta.
          { id: 5, organization_id: 1, tax_id: '900999999', dian_configurations: [{ nit: '902.222.222-2' }, { nit: '901111111' }] },
        ],
      });
      const held = await lockSameIssuerNumberingPrefixes(db.tx(), {
        accounting_entity_id: 5,
        prefixes: ['NCVS', ' nc05 ', 'ncvs'],
        document_type: 'credit_note',
      });
      expect([...held].sort()).toEqual(['NC05', 'NCVS']);
      expect(db.issuerLocks.map((v) => v[0])).toEqual([
        'numbering:901111111:nc05:credit_note',
        'numbering:901111111:ncvs:credit_note',
        'numbering:902222222:nc05:credit_note',
        'numbering:902222222:ncvs:credit_note',
      ]);
    });

    it('sin NIT legible: llave por la propia entidad, nunca más amplia', async () => {
      const db = new FakeDb({ accounting_entities: [{ id: 9, organization_id: 1, tax_id: null }] });
      await lockSameIssuerNumberingPrefixes(db.tx(), {
        accounting_entity_id: 9,
        prefixes: ['NCVS'],
        document_type: 'credit_note',
      });
      expect(db.issuerLocks.map((v) => v[0])).toEqual(['numbering:entity-9:ncvs:credit_note']);
    });
  });
});

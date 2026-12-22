import { readFileSync } from 'fs';
import { join } from 'path';
import { Prisma } from '@prisma/client';
import {
  ENTRY_TYPE_LABELS,
  SOURCE_DOCUMENT_TYPES,
  SOURCE_TYPE_CATALOG,
  sourceTypesForDocument,
} from './source-document-registry';
import {
  RawQueryClient,
  SourceDocumentResolverService,
  parseSearchDate,
} from './source-document-resolver.service';

/**
 * FT1 · RT1.1: todo `source_type` que el código escribe en
 * `accounting_entries` tiene entrada en el catálogo.
 */
const WRITERS = [
  '../auto-entries/auto-entry.service.ts',
  '../auto-entries/accounting-events.listener.ts',
  '../journal-entries/journal-entry-flow.service.ts',
];

function emittedSourceTypes(): Set<string> {
  const found = new Set<string>();
  for (const file of WRITERS) {
    const src = readFileSync(join(__dirname, file), 'utf8');
    for (const m of src.matchAll(/source_type:\s*'([^']+)'/g)) found.add(m[1]);
    // `source_type: cond ? 'a' : 'b'`
    for (const m of src.matchAll(/source_type:\s*[\w.]+\s*\?\s*'([^']+)'\s*:\s*'([^']+)'/g)) {
      found.add(m[1]);
      found.add(m[2]);
    }
    // Constantes con nombre: `const directSource = '…'`, `RETURN_ORDER_REFUND_SOURCE = '…'`
    for (const m of src.matchAll(/(?:[sS]ource|SOURCE)\w*\s*=\s*'([a-z_]+\.[a-z_]+)'/g)) found.add(m[1]);
    // `const reversal_source = from_return_order ? 'a' : 'b'`
    for (const m of src.matchAll(/_source\s*=\s*[\w.]+\s*\?\s*'([^']+)'\s*:\s*'([^']+)'/g)) {
      found.add(m[1]);
      found.add(m[2]);
    }
    const map = src.match(/const entry_type_map[^{]*\{([\s\S]*?)\n {4}\};/);
    if (map) {
      for (const m of map[1].matchAll(/^\s+'?([a-z_.]+)'?:/gm)) found.add(m[1]);
    }
  }
  found.delete('reversal'); // reversión genérica: documento del asiento original
  return found;
}

describe('SourceDocumentRegistry · FT1 RT1.1', () => {
  it('cubre cada source_type emitido (un tipo nuevo sin entrada hace fallar esta prueba)', () => {
    const emitted = emittedSourceTypes();
    expect(emitted.size).toBeGreaterThan(60);
    const missing = [...emitted].filter((t) => !(t in SOURCE_TYPE_CATALOG));
    expect(missing).toEqual([]);
  });

  it('cada entrada tiene etiqueta legible en español y un tipo de documento válido', () => {
    for (const [type, entry] of Object.entries(SOURCE_TYPE_CATALOG)) {
      expect(entry.label.trim().length).toBeGreaterThan(0);
      expect(entry.label).not.toContain(type);
      if (entry.document_type) expect(SOURCE_DOCUMENT_TYPES[entry.document_type]).toBeDefined();
    }
  });

  it('los tipos de documento pedidos tienen etiqueta y ruta (sin ids en el texto)', () => {
    const labels = Object.values(SOURCE_DOCUMENT_TYPES).map((d) => d.label);
    for (const label of ['Factura', 'Orden', 'Pago', 'Gasto', 'Compra', 'Nómina', 'Liquidación', 'Devolución', 'Ajuste de inventario']) {
      expect(labels).toContain(label);
    }
    expect(SOURCE_DOCUMENT_TYPES.invoice.route(7)).toEqual({
      path: '/admin/invoicing/invoices',
      query_params: { invoiceId: '7' },
    });
    expect(SOURCE_DOCUMENT_TYPES.order.route(3)).toEqual({ path: '/admin/orders/3' });
  });

  it('gasto, liquidación, activo fijo y ajuste llevan al documento, no a la lista (FT1 fix P2-3)', () => {
    expect(SOURCE_DOCUMENT_TYPES.expense.route(11)).toEqual({ path: '/admin/expenses', query_params: { expenseId: '11' } });
    expect(SOURCE_DOCUMENT_TYPES.payroll_settlement.route(12)).toEqual({ path: '/admin/payroll/settlements', query_params: { settlementId: '12' } });
    expect(SOURCE_DOCUMENT_TYPES.fixed_asset.route(13)).toEqual({ path: '/admin/accounting/fixed-assets', query_params: { assetId: '13' } });
    expect(SOURCE_DOCUMENT_TYPES.inventory_adjustment.route(14)).toEqual({ path: '/admin/inventory/adjustments', query_params: { adjustmentId: '14' } });
    for (const def of Object.values(SOURCE_DOCUMENT_TYPES)) {
      const route = def.route(99)!;
      expect(`${route.path}?${new URLSearchParams(route.query_params ?? {}).toString()}`).toContain('99');
    }
  });

  it('cada valor del enum de tipo de asiento tiene etiqueta en español', () => {
    for (const value of ['manual', 'auto_invoice', 'auto_payment', 'auto_expense', 'auto_payroll', 'auto_inventory', 'auto_purchase', 'auto_return', 'adjustment', 'auto_installment_payment', 'auto_depreciation']) {
      expect(ENTRY_TYPE_LABELS[value]).toBeDefined();
      expect(ENTRY_TYPE_LABELS[value]).not.toContain('_');
    }
  });

  it('agrupa los source_type de un documento, con los indirectos aparte', () => {
    const po = sourceTypesForDocument('purchase_order');
    expect(po.via.purchase_order_reception).toEqual(
      expect.arrayContaining(['purchase_order.received', 'purchase_order.advance_reclass']),
    );
    expect(po.direct).toEqual(expect.arrayContaining(['purchase_order.payment']));
    expect(sourceTypesForDocument('invoice').direct).toEqual(
      expect.arrayContaining(['invoice.validated', 'credit_note.accepted', 'withholding.applied']),
    );
  });
});

/** Base falsa: responde por tabla y cuenta las consultas. */
function fakeDb(tables: Record<string, any[]>) {
  const calls: string[] = [];
  const db: RawQueryClient & { calls: string[] } = {
    calls,
    async $queryRaw<T>(query: Prisma.Sql): Promise<T> {
      const text = query.sql;
      const ids = (query.values.find((v) => Array.isArray(v)) as number[] | undefined) ?? [];
      // Como Postgres: si la consulta filtra por organización, solo esa organización.
      const org = text.includes('organization_id =')
        ? (query.values.filter((v) => typeof v === 'number').pop() as number | undefined)
        : undefined;
      const inOrg = (r: any) => org === undefined || r.organization_id === undefined || r.organization_id === org;
      const pick = (table: string) => (tables[table] ?? []).filter((r) => ids.includes(r.id) && inOrg(r));
      let rows: any[] = [];
      if (text.includes('FROM accounting_entries')) rows = pick('accounting_entries');
      else if (text.includes('FROM purchase_order_payments')) {
        rows = (tables.purchase_order_payments ?? []).filter((r) => ids.includes(r.source_id) && inOrg(r));
      }
      else if (text.includes('FROM invoices i')) rows = pick('invoices');
      else if (text.includes('FROM orders o') && !text.includes('FROM payments')) rows = pick('orders');
      else if (text.includes('FROM payments p')) rows = pick('payments');
      else if (text.includes('FROM purchase_order_receptions')) {
        rows = (tables.purchase_order_receptions ?? []).filter((r) => ids.includes(r.source_id) && inOrg(r));
      } else if (text.includes('FROM order_events oe')) {
        rows = (tables.order_events ?? []).filter((r) => ids.includes(r.source_id));
      } else if (text.includes('FROM purchase_orders po')) rows = pick('purchase_orders');
      else if (text.includes('FROM stores')) rows = pick('stores');
      calls.push(text.replace(/\s+/g, ' ').slice(0, 60));
      return rows as T;
    },
  };
  return db;
}

const invoiceRow = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  reference: 'FE-1045',
  variant: 'sales_invoice',
  third_party_name: 'ACME S.A.S.',
  third_party_tax_id: '900123456',
  document_date: new Date('2026-03-01'),
  organization_id: 1,
  store_id: 5,
  link_id: id,
  ...extra,
});

describe('SourceDocumentResolverService · FT1 RT1.2/RT1.4', () => {
  const service = new SourceDocumentResolverService();

  it('resuelve en lote: una consulta por tipo de documento, sin N+1', async () => {
    const db = fakeDb({
      invoices: [invoiceRow(10), invoiceRow(11, { reference: 'FE-1046' })],
      orders: [{ id: 20, reference: 'ORD-0001', variant: null, third_party_name: null, third_party_tax_id: null, document_date: null, organization_id: 1, store_id: 5, link_id: 20 }],
    });
    const result = await service.describeEntries(db, 1, [
      { id: 1, entry_type: 'auto_invoice', source_type: 'invoice.validated', source_id: 10 },
      { id: 2, entry_type: 'auto_invoice', source_type: 'invoice.validated', source_id: 11 },
      { id: 3, entry_type: 'auto_inventory', source_type: 'order.completed', source_id: 20 },
    ]);
    expect(db.calls).toHaveLength(2);
    expect(result.get(1)!.display).toBe('Factura FE-1045');
    expect(result.get(2)!.display).toBe('Factura FE-1046');
    expect(result.get(3)).toEqual(expect.objectContaining({ status: 'linked', display: 'Orden ORD-0001', operation: 'Costo de venta' }));
    expect(result.get(1)!.third_party).toEqual({ name: 'ACME S.A.S.', tax_id: '900123456' });
    expect(result.get(1)!.route).toEqual({ path: '/admin/invoicing/invoices', query_params: { invoiceId: '10' } });
  });

  it('marca «Manual», «Sin documento origen» y «Documento no disponible»', async () => {
    const db = fakeDb({ invoices: [] });
    const result = await service.describeEntries(db, 1, [
      { id: 1, entry_type: 'manual', source_type: null, source_id: null },
      { id: 2, entry_type: 'auto_invoice', source_type: null, source_id: null },
      { id: 3, entry_type: 'adjustment', source_type: 'algo_viejo', source_id: 4 },
      { id: 4, entry_type: 'auto_invoice', source_type: 'invoice.validated', source_id: 99 },
      { id: 5, entry_type: 'adjustment', source_type: 'cash_register_closed', source_id: 8 },
    ]);
    expect(result.get(1)).toEqual(expect.objectContaining({ status: 'manual', display: 'Manual' }));
    expect(result.get(2)).toEqual(expect.objectContaining({ status: 'without_source', display: 'Sin documento origen' }));
    expect(result.get(3)).toEqual(expect.objectContaining({ status: 'without_source', display: 'Sin documento origen' }));
    expect(result.get(4)).toEqual(expect.objectContaining({ status: 'unavailable', display: 'Documento no disponible', route: null }));
    expect(result.get(5)).toEqual(expect.objectContaining({ status: 'typed', display: 'Cierre de caja' }));
    for (const source of result.values()) expect(source.display).not.toMatch(/\d/);
  });

  it('usa las columnas M4 de los asientos nuevos y el documento del original en las reversiones', async () => {
    const db = fakeDb({
      invoices: [invoiceRow(10)],
      accounting_entries: [{ id: 7, entry_number: 'AE-2026-000007', entry_type: 'auto_invoice', source_type: 'invoice.validated', source_id: 10 }],
    });
    const result = await service.describeEntries(db, 1, [
      { id: 1, entry_type: 'manual', source_type: null, source_id: null, source_document_type: 'invoice', source_document_id: 10 },
      { id: 8, entry_type: 'auto_invoice', source_type: 'reversal', source_id: 7 },
    ]);
    expect(result.get(1)!.display).toBe('Factura FE-1045');
    expect(result.get(8)).toEqual(expect.objectContaining({ display: 'Factura FE-1045', reversal_of_entry_number: 'AE-2026-000007' }));
  });

  it('QUI-1311: el costo de una orden reabierta lleva a la orden, no al evento', async () => {
    const db = fakeDb({
      order_events: [{ source_id: 9000, document_id: 20 }],
      orders: [{ id: 20, reference: 'ORD-0001', variant: null, third_party_name: null, third_party_tax_id: null, document_date: null, organization_id: 1, store_id: 5, link_id: 20 }],
    });
    const result = await service.describeEntries(db, 1, [
      { id: 1, entry_type: 'auto_inventory', source_type: 'order.reopened_sale', source_id: 9000 },
    ]);
    expect(result.get(1)).toEqual(expect.objectContaining({ display: 'Orden ORD-0001', operation: 'Costo de venta', document_id: 20 }));
  });

  it('llega a la orden de compra desde la recepción (vía)', async () => {
    const db = fakeDb({
      purchase_order_receptions: [{ source_id: 30, document_id: 40 }],
      purchase_orders: [{ id: 40, reference: 'OC-0040', variant: null, third_party_name: 'Proveedor SA', third_party_tax_id: '800', document_date: null, organization_id: 1, store_id: null, link_id: 40 }],
    });
    const result = await service.describeEntries(db, 1, [
      { id: 1, entry_type: 'auto_purchase', source_type: 'purchase_order.received', source_id: 30 },
    ]);
    expect(result.get(1)).toEqual(expect.objectContaining({ display: 'Compra OC-0040', document_type: 'purchase_order', document_id: 40 }));
  });

  it('findDocument respeta organización y tienda', async () => {
    const db = fakeDb({ invoices: [invoiceRow(10)] });
    const ref = { type: 'invoice' as const, id: 10 };
    expect(await service.findDocument(db, ref, { organization_id: 1, store_id: 5 })).not.toBeNull();
    expect(await service.findDocument(db, ref, { organization_id: 1, store_id: null })).not.toBeNull();
    expect(await service.findDocument(db, ref, { organization_id: 2, store_id: null })).toBeNull();
    expect(await service.findDocument(db, ref, { organization_id: 1, store_id: 6 })).toBeNull();
  });

  it('describeForWrite guarda tipo, id y número; nunca lanza', async () => {
    const db = fakeDb({ invoices: [invoiceRow(10)] });
    await expect(service.describeForWrite(db, 1, 'invoice.validated', 10)).resolves.toEqual({
      source_document_type: 'invoice',
      source_document_id: 10,
      source_reference: 'FE-1045',
    });
    const broken = { $queryRaw: () => Promise.reject(new Error('boom')) } as RawQueryClient;
    await expect(service.describeForWrite(broken, 1, 'invoice.validated', 10)).resolves.toEqual({
      source_document_type: null,
      source_document_id: null,
      source_reference: null,
    });
    await expect(service.describeForWrite(db, 1, 'cash_register_closed', 3)).resolves.toEqual(
      expect.objectContaining({ source_document_type: null }),
    );
  });

  describe('aislamiento entre organizaciones (FT1 fix P1-1)', () => {
    // Organizaciones A (1) y B (2) con pagos y órdenes de compra con el mismo número (id 57).
    const po = (id: number, organization_id: number, reference: string, supplier: string, nit: string) => ({
      id, reference, variant: null, third_party_name: supplier, third_party_tax_id: nit,
      document_date: null, organization_id, store_id: null, link_id: id,
    });
    const tables = () => ({
      purchase_order_payments: [
        { source_id: 57, document_id: 90, organization_id: 2 }, // pago 57 de B → OC 90 de B
        { source_id: 58, document_id: 57, organization_id: 1 }, // pago 58 de A → OC 57 de A
      ],
      purchase_orders: [
        po(57, 1, 'OC-A-0057', 'Proveedor A', '800111111'),
        po(90, 2, 'OC-B-0090', 'Proveedor B', '900222222'),
        po(91, 2, 'OC-B-0091', 'Proveedor B', '900222222'),
      ],
      invoices: [invoiceRow(70, { organization_id: 2, reference: 'FE-B-70' })],
    });

    it('A no ve la orden ni el NIT del proveedor de B aunque el pago de B tenga el mismo id', async () => {
      const db = fakeDb(tables());
      const result = await service.describeEntries(db, 1, [
        // Asiento viejo de A: source_id = id de su OC (57), y B tiene un pago con id 57.
        { id: 1, entry_type: 'auto_purchase', source_type: 'purchase_order.payment', source_id: 57 },
        // Asiento nuevo de A con columnas M4 que apuntan a una OC de B.
        { id: 2, entry_type: 'manual', source_type: null, source_id: null, source_document_type: 'purchase_order', source_document_id: 91 },
        // Asiento viejo de A cuyo source_id solo existe como factura de B.
        { id: 3, entry_type: 'auto_invoice', source_type: 'invoice.validated', source_id: 70 },
      ]);
      expect(result.get(1)).toEqual(expect.objectContaining({ status: 'linked', display: 'Compra OC-A-0057', document_id: 57 }));
      expect(result.get(1)!.third_party).toEqual({ name: 'Proveedor A', tax_id: '800111111' });
      expect(result.get(2)).toEqual(expect.objectContaining({ status: 'unavailable', third_party: null, route: null }));
      expect(result.get(3)).toEqual(expect.objectContaining({ status: 'unavailable', third_party: null, route: null }));
      const shown = JSON.stringify([...result.values()]);
      expect(shown).not.toMatch(/OC-B|Proveedor B|900222222|FE-B/);
    });

    it('B tampoco ve nada de A con los mismos números', async () => {
      const db = fakeDb(tables());
      const result = await service.describeEntries(db, 2, [
        { id: 9, entry_type: 'auto_purchase', source_type: 'purchase_order.payment', source_id: 58 },
      ]);
      // El pago 58 es de A: en B el número se lee como id de OC 58, que no existe en B.
      expect(result.get(9)!.status).toBe('unavailable');
      expect(JSON.stringify(result.get(9))).not.toMatch(/OC-A|Proveedor A|800111111/);
    });

    it('describeForWrite no enlaza un documento de otra organización', async () => {
      const db = fakeDb(tables());
      await expect(service.describeForWrite(db, 1, 'invoice.validated', 70)).resolves.toEqual({
        source_document_type: null, source_document_id: null, source_reference: null,
      });
      await expect(service.describeForWrite(db, 1, 'purchase_order.payment', 57)).resolves.toEqual({
        source_document_type: 'purchase_order', source_document_id: 57, source_reference: 'OC-A-0057',
      });
    });

    it('cada consulta de origen (pago, orden, documento) filtra por la organización', async () => {
      const db = fakeDb(tables());
      const sqls: Prisma.Sql[] = [];
      const spy: RawQueryClient = { $queryRaw: (q: Prisma.Sql) => { sqls.push(q); return db.$queryRaw(q); } } as RawQueryClient;
      await service.describeEntries(spy, 1, [
        { id: 1, entry_type: 'auto_purchase', source_type: 'purchase_order.payment', source_id: 57 },
        { id: 2, entry_type: 'auto_purchase', source_type: 'purchase_order.received', source_id: 3 },
        { id: 3, entry_type: 'auto_invoice', source_type: 'invoice.validated', source_id: 70 },
      ]);
      expect(sqls.length).toBeGreaterThan(0);
      for (const q of sqls) {
        expect(q.sql).toMatch(/organization_id = (\?|\$\d+)/);
        expect(q.values).toContain(1);
      }
    });
  });

  describe('panel de una orden de compra (FT1 fix P2-2)', () => {
    it('no trae el pago de otra orden cuyo id coincide con el de la orden', async () => {
      // OC 57 y OC 90 de la organización 1; el pago 57 es de la OC 90.
      const db = fakeDb({ purchase_order_payments: [{ source_id: 57, document_id: 90, organization_id: 1 }] });
      const where = (await service.entriesWhereForDocuments(db, 1, [{ type: 'purchase_order', id: 57 }])) as any;
      const fallback = where.OR.filter((c: any) => c.source_id === 57);
      expect(fallback.flatMap((c: any) => c.source_type.in)).not.toEqual(
        expect.arrayContaining(['purchase_order.payment']),
      );
    });

    it('sin choque, conserva el fallback de los asientos viejos que guardaron el id de la orden', async () => {
      const db = fakeDb({ purchase_order_payments: [] });
      const where = (await service.entriesWhereForDocuments(db, 1, [{ type: 'purchase_order', id: 57 }])) as any;
      const fallback = where.OR.find((c: any) => c.source_id === 57 && c.source_type);
      expect(fallback.source_type.in).toEqual(expect.arrayContaining(['purchase_order.payment', 'purchase_order.advance_payment']));
    });
  });

  it('muestra el tercero con NIT-DV y nunca su id', () => {
    expect(service.thirdPartyDisplay({ third_party_id: 77, third_party_name: 'ACME', third_party_tax_id: '900123456', third_party_dv: '7', third_party_document_type: 'NIT' }))
      .toBe('ACME · NIT 900123456-7');
    expect(service.thirdPartyDisplay({ third_party_name: 'Ana', third_party_tax_id: '1010', third_party_document_type: 'cc' }))
      .toBe('Ana · CC 1010');
    expect(service.thirdPartyDisplay({ third_party_id: 77 })).toBeNull();
  });

  it('«Sin documento origen» excluye manuales, reversiones y tipos del catálogo', () => {
    const where = service.withoutSourceWhere() as any;
    expect(where.entry_type).toEqual({ not: 'manual' });
    expect(where.source_document_type).toBeNull();
    const not_in = where.OR[0].OR[1].source_type.notIn as string[];
    expect(not_in).toEqual(expect.arrayContaining(['invoice.validated', 'reversal', 'cash_register_closed']));
  });

  it('el conteo «Sin documento origen» coincide con lo que se muestra (FT1 fix P3-1)', async () => {
    // Evalúa el where de Prisma en memoria (igualdad, not, in, notIn, OR, relación is).
    const matches = (row: any, where: any): boolean =>
      Object.entries(where).every(([key, cond]: [string, any]) => {
        if (key === 'OR') return (cond as any[]).some((w) => matches(row, w));
        if (key === 'AND') return (cond as any[]).every((w) => matches(row, w));
        const value = row[key] ?? null;
        if (cond === null) return value === null;
        if (typeof cond !== 'object') return value === cond;
        if ('is' in cond) return value !== null && matches(value, cond.is);
        if ('not' in cond) return value !== cond.not;
        if ('in' in cond) return cond.in.includes(value);
        if ('notIn' in cond) return value !== null && !cond.notIn.includes(value);
        throw new Error(`operador no soportado: ${key}`);
      });
    const original_sin_origen = { id: 50, entry_number: 'AE-50', entry_type: 'adjustment', source_type: null, source_id: null };
    const original_factura = { id: 51, entry_number: 'AE-51', entry_type: 'auto_invoice', source_type: 'invoice.validated', source_id: 10 };
    const entries: any[] = [
      { id: 1, entry_type: 'auto_invoice', source_type: null, source_id: null },
      { id: 2, entry_type: 'auto_invoice', source_type: 'invoice.validated', source_id: null },
      { id: 3, entry_type: 'adjustment', source_type: 'algo_viejo', source_id: 4 },
      { id: 4, entry_type: 'auto_invoice', source_type: 'invoice.validated', source_id: 10 },
      { id: 5, entry_type: 'adjustment', source_type: 'cash_register_closed', source_id: 8 },
      { id: 6, entry_type: 'manual', source_type: null, source_id: null },
      { id: 7, entry_type: 'adjustment', source_type: null, source_id: null, reversal_of_entry_id: 50, reversal_of_entry: original_sin_origen },
      { id: 8, entry_type: 'adjustment', source_type: null, source_id: null, reversal_of_entry_id: 51, reversal_of_entry: original_factura },
      { id: 9, entry_type: 'manual', source_type: 'invoice.validated', source_id: null },
    ];
    const db = fakeDb({ invoices: [invoiceRow(10)], accounting_entries: [original_sin_origen, original_factura] });
    const described = await service.describeEntries(db, 1, entries);
    const shown_without = entries.filter((e) => described.get(e.id)!.status === 'without_source').map((e) => e.id);
    const counted_without = entries.filter((e) => matches(e, service.withoutSourceWhere())).map((e) => e.id);
    expect(counted_without).toEqual(shown_without);
    expect(shown_without).toEqual([1, 2, 3, 7]);
    const shown_manual = entries.filter((e) => described.get(e.id)!.status === 'manual').map((e) => e.id);
    const counted_manual = entries.filter((e) => matches(e, service.manualWhere())).map((e) => e.id);
    expect(counted_manual).toEqual(shown_manual);
  });
  it('el buscador del origen encuentra por fecha escrita (2026-03-10 o 10/03/2026)', async () => {
    const queries: Prisma.Sql[] = [];
    const db = {
      $queryRaw: (q: Prisma.Sql) => {
        queries.push(q);
        return Promise.resolve([]);
      },
    } as unknown as RawQueryClient;
    const scope = { organization_id: 1, store_id: 2 };
    await service.searchDocuments(db, 'invoice', scope, { search: '10/03/2026' });
    await service.searchDocuments(db, 'invoice', scope, { search: 'FE-1045' });
    expect(queries[0].sql).toContain('d.document_date >=');
    expect(queries[0].values).toEqual(
      expect.arrayContaining([new Date(Date.UTC(2026, 2, 10)), new Date(Date.UTC(2026, 2, 11))]),
    );
    expect(queries[1].sql).not.toContain('d.document_date >=');
    expect(parseSearchDate('2026-03-10')).toEqual(new Date(Date.UTC(2026, 2, 10)));
    expect(parseSearchDate('31/02/2026')).toBeNull();
    expect(parseSearchDate('FE-2026')).toBeNull();
  });
});

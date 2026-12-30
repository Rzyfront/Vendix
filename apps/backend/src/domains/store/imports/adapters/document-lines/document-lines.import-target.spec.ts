import { RequestContextService } from '@common/context/request-context.service';
import {
  closeTwoStoreHarness,
  describeTwoStores,
  withTwoStores,
  type HarnessStore,
  type TwoStoreHarness,
} from '../../../../../../test/imports/two-store.harness';
import { BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import { PurchaseOrdersService } from '../../../orders/purchase-orders/purchase-orders.service';
import { ImportCascadeService } from '../../classify/cascade/import-cascade.service';
import { ruleLevel } from '../../classify/cascade/rule-level';
import { RegistryCascadeTargetCatalog } from '../../classify/cascade/target-catalog';
import {
  IMPORT_DEFERRED_KINDS,
  IMPORT_TARGET_PERMISSIONS,
  importHandlerPermissionProblems,
  type ImportFormatClass,
  type ImportStagingRow,
  type ImportTargetKey,
} from '../../contracts/imports-contract';
import type { ApplyCtx } from '../../contracts/import-target-handler.types';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ExpensesImportTarget } from '../expenses/expenses.import-target';
import { InventoryAdjustmentsImportTarget } from '../inventory-adjustments.import-target';
import { MenuItemsImportTarget, ServicesImportTarget } from '../bulk-import-target.handler';
import { MenuItemsImportTargetAdapter } from '../menu-items-import-target.adapter';
import { PriceTierOverridesImportTarget } from '../price-tier-overrides.import-target';
import { ProductsImportTargetAdapter } from '../products-import-target.adapter';
import { ServicesImportTargetAdapter } from '../services-import-target.adapter';
import {
  DOCUMENT_LINES_ASSISTANT_ROUTES,
  canTakeDocumentLines,
  documentLinesAssistant,
  documentLinesDeliveryView,
  documentLinesHandoffUrl,
} from './document-lines-delivery';
import {
  DOCUMENT_LINE_ISSUES,
  DOCUMENT_LINES_IMPORT_FIELDS,
  DocumentLinesImportTarget,
  matchDocumentLines,
  readDocumentLine,
} from './document-lines.import-target';

const PO = 'store:orders:purchase_orders:create';
const DISPATCH = 'store:dispatch_notes:create';

const staging = (id: number, data: Record<string, unknown>, extra: Partial<ImportStagingRow> = {}): ImportStagingRow => ({
  id,
  table_id: 't1',
  row_ref: `s1:t1:${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  issues: [],
  ...extra,
});

/** Any access fails: proves a path never touches it (no AI, no writes). */
const forbidden = (name: string): never =>
  new Proxy(
    {},
    {
      get: (_t, prop) => {
        if (prop === 'then') return undefined;
        throw new Error(`${name}.${String(prop)} must not be used`);
      },
    },
  ) as never;

type Product = { id: number; name: string; sku: string | null; barcode: string | null };
type Variant = { id: number; product_id: number; sku: string; barcode: string | null; name: string | null; products: { name: string } };

/** In-memory catalog answering the two queries of check-lines (SKU/barcode `in`). */
function catalogDb(products: Product[], variants: Variant[] = []) {
  const codesOf = (args: unknown): string[] => {
    const or = (args as { where: { OR: { sku?: { in: string[] }; barcode?: { in: string[] } }[] } }).where.OR;
    return or.flatMap((c) => c.sku?.in ?? c.barcode?.in ?? []);
  };
  const hit = (codes: string[], r: { sku: string | null; barcode: string | null }) =>
    (r.sku !== null && codes.includes(r.sku)) || (r.barcode !== null && codes.includes(r.barcode));
  return {
    products: { findMany: jest.fn(async (args: unknown) => products.filter((p) => hit(codesOf(args), p))) },
    product_variants: { findMany: jest.fn(async (args: unknown) => variants.filter((v) => hit(codesOf(args), v))) },
  };
}

const withStore = <T>(storeId: number, fn: () => Promise<T>) =>
  RequestContextService.runIsolated({ store_id: storeId, organization_id: 1, user_id: 1 } as never, fn);

/** 28 products of the store: SKU-001 … SKU-028. */
const PRODUCTS: Product[] = Array.from({ length: 28 }, (_, i) => ({
  id: 100 + i,
  name: `Producto ${i + 1}`,
  sku: `SKU-${String(i + 1).padStart(3, '0')}`,
  barcode: null,
}));

/** An order of 30 lines: 28 with a product of the store, 2 without (an unknown SKU, a name only). */
const ORDER_ROWS: string[][] = [
  ['Pedido', 'SKU', 'Producto', 'Cantidad', 'Costo unitario'],
  ...PRODUCTS.map((p, i) => ['OC-77', p.sku as string, p.name, String(i + 1), String(1000 * (i + 1))]),
  ['OC-77', 'SKU-NUEVO', 'Tornillo nuevo', '5', '300'],
  ['OC-77', '', 'Arandela sin código', '2', ''],
];

const orderStaging = (): ImportStagingRow[] =>
  ORDER_ROWS.slice(1).map((r, i) =>
    staging(i + 1, { order_ref: r[0], sku: r[1], name: r[2], quantity: r[3], unit_cost: r[4] }),
  );

// ─── Contract ────────────────────────────────────────────────────────────────

describe('DocumentLinesImportTarget · contract (§5.5, §5.3)', () => {
  const target = new DocumentLinesImportTarget({} as never);

  it('registers with the §5.5 permissions (POP or Remisiones) and no undo; writes nothing', () => {
    expect(importHandlerPermissionProblems(target)).toEqual([]);
    expect(target.requiredPermission).toEqual({ document_lines: [PO] });
    expect(IMPORT_TARGET_PERMISSIONS.document_lines.load_any_of).toEqual([[PO], [DISPATCH]]);
    expect(target.revertPermission).toBeNull();
    expect(target.movements).toEqual(['document_lines']);
    expect(target.impact()).toBe('low');
    const registry = new ImportTargetRegistry();
    registry.register(target);
    expect(registry.get('document_lines')).toBe(target);
  });

  it('the only required field is the quantity; SKU or name identify the product', () => {
    expect(DOCUMENT_LINES_IMPORT_FIELDS.filter((f) => f.required).map((f) => f.key)).toEqual(['quantity']);
    expect(DOCUMENT_LINES_IMPORT_FIELDS.map((f) => f.key)).toEqual(['order_ref', 'sku', 'barcode', 'name', 'quantity', 'unit_cost']);
  });
});

// ─── Row rules ───────────────────────────────────────────────────────────────

describe('DocumentLinesImportTarget · rules of a line («Producto vinculado; cantidad > 0; costo ≥ 0»)', () => {
  it('reads SKU, name, quantity and optional cost with the pipeline number reader', () => {
    expect(readDocumentLine({ sku: ' A-1 ', name: 'Tuerca', quantity: '1.234,5', unit_cost: '$ 2.500' })).toEqual({
      sku: 'A-1',
      barcode: null,
      name: 'Tuerca',
      quantity: 1234.5,
      unit_cost: 2500,
      issues: [],
    });
    expect(readDocumentLine({ name: 'Tuerca', quantity: 3 })).toMatchObject({ unit_cost: null, issues: [] });
  });

  it('without SKU, barcode or name; without quantity; quantity ≤ 0 or text; negative cost → error with its reason', () => {
    const codes = (data: Record<string, unknown>) => readDocumentLine(data).issues.map((i) => i.code);
    expect(codes({ quantity: 2 })).toEqual([DOCUMENT_LINE_ISSUES.productMissing]);
    expect(codes({ sku: 'A' })).toEqual([DOCUMENT_LINE_ISSUES.quantityRequired]);
    expect(codes({ sku: 'A', quantity: 0 })).toEqual([DOCUMENT_LINE_ISSUES.quantityInvalid]);
    expect(codes({ sku: 'A', quantity: -3 })).toEqual([DOCUMENT_LINE_ISSUES.quantityInvalid]);
    expect(codes({ sku: 'A', quantity: 'muchos' })).toEqual([DOCUMENT_LINE_ISSUES.quantityInvalid]);
    expect(codes({ sku: 'A', quantity: 1, unit_cost: -1 })).toEqual([DOCUMENT_LINE_ISSUES.costInvalid]);
    expect(codes({ sku: 'X'.repeat(101), quantity: 1 })).toEqual([DOCUMENT_LINE_ISSUES.codeTooLong]);
    expect(readDocumentLine({ sku: 'A', quantity: 1, unit_cost: -1 }).issues[0]).toMatchObject({
      field: 'unit_cost',
      severity: 'error',
      message: 'El costo debe ser un número mayor o igual a 0',
    });
  });
});

// ─── check-lines as the matcher ──────────────────────────────────────────────

describe('DocumentLinesImportTarget · validation with the logic of check-lines', () => {
  it('gives the same product as PurchaseOrdersService.checkBulkLines for SKU, barcode and variant; unknown or name only → no product', async () => {
    const db = catalogDb(
      [{ id: 1, name: 'Tuerca', sku: 'T-1', barcode: '7701' }],
      [{ id: 9, product_id: 2, sku: 'CAM-M', barcode: null, name: 'M', products: { name: 'Camisa' } }],
    );
    const inputs = [
      readDocumentLine({ sku: 'T-1', quantity: 1 }),
      readDocumentLine({ barcode: '7701', quantity: 1 }),
      readDocumentLine({ sku: 'CAM-M', quantity: 1 }),
      readDocumentLine({ sku: 'NO-EXISTE', quantity: 1 }),
      readDocumentLine({ name: 'Solo nombre', quantity: 1 }),
    ];
    const ours = await matchDocumentLines(db, 11, inputs);
    // The unchanged service method over the same client and store.
    const service = Object.create(PurchaseOrdersService.prototype) as PurchaseOrdersService;
    (service as unknown as { prisma: unknown }).prisma = db;
    const theirs = await withStore(11, () =>
      service.checkBulkLines({ items: [{ sku: 'T-1' }, { barcode: '7701' }, { sku: 'CAM-M' }, { sku: 'NO-EXISTE' }] }),
    );
    expect(ours.slice(0, 3)).toEqual(theirs.items.slice(0, 3));
    expect(theirs.items[3]).toMatchObject({ will_create: true, product_id: null });
    expect(ours[3]).toBeNull();
    expect(ours[4]).toBeNull();
    expect(ours[2]).toMatchObject({ product_id: 2, product_variant_id: 9, product_name: 'Camisa - M' });
  });

  it('asks check-lines in batches of its own cap (100 codes) and never for rows in error', async () => {
    const db = catalogDb([]);
    const inputs = [
      ...Array.from({ length: 250 }, (_, i) => readDocumentLine({ sku: `S${i}`, quantity: 1 })),
      readDocumentLine({ sku: 'BAD', quantity: 0 }),
    ];
    await matchDocumentLines(db, 11, inputs);
    expect(db.products.findMany).toHaveBeenCalledTimes(3);
    const asked = db.products.findMany.mock.calls.flatMap((c) => (c[0] as { where: { OR: { sku?: { in: string[] } }[] } }).where.OR[0].sku!.in);
    expect(asked).not.toContain('BAD');
    expect((db.products.findMany.mock.calls[0][0] as { where: { store_id: number } }).where.store_id).toBe(11);
  });

  it('30 lines → 28 valid, 2 warnings (no product) and none is «create»: the table adds nothing to «Cargar»', async () => {
    const db = catalogDb(PRODUCTS);
    const target = new DocumentLinesImportTarget({ withoutScope: () => db } as never);
    const rows = [...orderStaging(), staging(31, { sku: 'SKU-001', quantity: '0' }), staging(32, { sku: 'SKU-002', quantity: 1 }, { status: 'excluded' })];
    const v = await withStore(11, () => target.validateRows(rows, { table_id: 't1', movement: 'document_lines' }));
    expect(v).toHaveLength(31);
    expect(v.filter((x) => x.status === 'valid')).toHaveLength(28);
    const warnings = v.filter((x) => x.status === 'warning');
    expect(warnings.map((x) => x.row_id)).toEqual([29, 30]);
    expect(warnings[0].issues[0]).toMatchObject({ code: DOCUMENT_LINE_ISSUES.unmatched, severity: 'warning' });
    expect(v.find((x) => x.row_id === 31)).toMatchObject({ status: 'error', action: 'error' });
    expect(v.some((x) => x.action === 'create' || x.action === 'update')).toBe(false);
    expect(v.every((x) => x.existing_id === null)).toBe(true);
  });

  it('fails closed without a store in the request context', async () => {
    const target = new DocumentLinesImportTarget({ withoutScope: () => catalogDb([]) } as never);
    await expect(
      RequestContextService.runIsolated({} as never, () => target.validateRows([staging(1, { sku: 'A', quantity: 1 })], { table_id: 't1' })),
    ).rejects.toThrow('store in the request context');
  });
});

// ─── 0 writes ────────────────────────────────────────────────────────────────

describe('DocumentLinesImportTarget · writes nothing (0 business rows, 0 items, 0 effects, no undo)', () => {
  const target = new DocumentLinesImportTarget(forbidden('prisma'));
  const ctx: ApplyCtx = { tx: forbidden('ctx.tx'), run_public_id: 'r', snapshot: forbidden('snapshot') };

  it('a loaded page skips every row without touching the transaction', async () => {
    await expect(target.applyPage(orderStaging(), ctx)).resolves.toEqual(
      orderStaging().map((r) => ({ row_id: BigInt(r.id), status: 'skipped' })),
    );
    await expect(target.snapshotBefore()).resolves.toEqual({});
    await expect(target.captureAfter()).resolves.toEqual({});
  });

  it('undo has nothing to do', async () => {
    const revertCtx = { tx: forbidden('tx'), revert_public_id: 'x', now: new Date() };
    await expect(target.laterActivity([], revertCtx)).resolves.toEqual([]);
    await expect(target.revert([{ id: 5 } as never], [], revertCtx)).resolves.toEqual([{ item_id: 5, status: 'not_applicable' }]);
  });
});

// ─── Classification (D10, D11, D20: without AI, with competing targets) ───────

describe('DocumentLinesImportTarget · classification without AI (competing targets)', () => {
  /** Deferred list as the parent leaves it when it integrates u3-16. */
  const integrated = Object.fromEntries(
    Object.entries(IMPORT_DEFERRED_KINDS).filter(([key]) => key !== 'document_lines'),
  );
  /** Full competing registry (products, inventory, expenses, prices, menu, services + legacy bulk profiles). */
  const catalog = (withDocumentLines = true) => {
    const mapper = new BulkColumnMapperService();
    const registry = new ImportTargetRegistry();
    registry.register(new ProductsImportTargetAdapter({ entity: 'products' } as never, {} as never, {} as never, mapper));
    registry.register(new InventoryAdjustmentsImportTarget({} as never, {} as never));
    registry.register(new ExpensesImportTarget({} as never, {} as never, {} as never, {} as never));
    registry.register(new PriceTierOverridesImportTarget({} as never, {} as never));
    registry.register(
      new MenuItemsImportTarget(new MenuItemsImportTargetAdapter({ entity: 'menu_items' } as never, {} as never)),
    );
    registry.register(
      new ServicesImportTarget(new ServicesImportTargetAdapter({ entity: 'services' } as never, {} as never, mapper)),
    );
    if (withDocumentLines) registry.register(new DocumentLinesImportTarget({} as never));
    return new RegistryCascadeTargetCatalog(registry);
  };
  const cascade = (deferred: object, withDocumentLines = true) =>
    new ImportCascadeService(
      catalog(withDocumentLines),
      forbidden('classifier (AI)'),
      forbidden('AI quota'),
      undefined,
      undefined,
      deferred as never,
    );
  const normalize = (rows: string[][]) =>
    new TableNormalizer({ today: '2026-12-14' }).normalize({ table_key: 's1', locator: 's1', rows })[0];
  const classify = async (
    rows: string[][],
    options: { format?: ImportFormatClass; deferred?: object; context_hint?: ImportTargetKey; withDocumentLines?: boolean } = {},
  ) => {
    const table = normalize(rows);
    const result = await cascade(options.deferred ?? integrated, options.withDocumentLines ?? true).classify({
      run_id: 7,
      run_public_id: 'run7',
      revision: 1,
      attempt: 1,
      store_id: 11,
      organization_id: 5,
      user_id: 2,
      ...(options.context_hint ? { context_hint: options.context_hint } : {}),
      tables: [{ table_id: 's1', source_id: 1, table_key: 's1', locator: 's1', format: options.format ?? 'sheet', table }],
    });
    return result.tables.find((t) => t.table_id === 's1')!;
  };
  const runRule = (
    rows: string[][],
    options: { format?: ImportFormatClass; deferred?: object; context_hint?: ImportTargetKey; withDocumentLines?: boolean } = {},
  ) =>
    ruleLevel(
      { table_id: 's1', source_id: 1, table_key: 's1', locator: 's1', format: options.format ?? 'sheet', table: normalize(rows) },
      {
        catalog: catalog(options.withDocumentLines ?? true).list(),
        deferredKinds: (options.deferred ?? integrated) as never,
        contextHint: options.context_hint ?? null,
      },
    );

  it('an Excel of 30 order lines wins «Líneas de documento» by R over products and inventory, every column mapped', async () => {
    const t = await classify(ORDER_ROWS);
    expect(t.target).toMatchObject({ key: 'document_lines', decided_by: 'rule' });
    expect(t.movement).toMatchObject({ kind: 'document_lines', decided_by: 'rule' });
    expect(t.column_map.map((c) => c.field)).toEqual(['order_ref', 'sku', 'name', 'quantity', 'unit_cost']);
  });

  it('order lines with non-template synonym headers also win by R against all competing targets', async () => {
    const rows = [
      ['Orden de compra', 'Código', 'Descripción', 'Cant.', 'Precio compra'],
      ['OC-77', 'SKU-001', 'Producto 1', '3', '1000'],
      ['OC-77', 'SKU-002', 'Producto 2', '5', '2000'],
    ];
    const t = await classify(rows);
    expect(t.target).toMatchObject({ key: 'document_lines', decided_by: 'rule' });
    expect(t.column_map.map((c) => c.field)).toEqual(['order_ref', 'sku', 'name', 'quantity', 'unit_cost']);
  });

  it('while the key is still in IMPORT_DEFERRED_KINDS, R excludes document_lines and a pure order stays deferred', async () => {
    const outcome = runRule(ORDER_ROWS, { deferred: IMPORT_DEFERRED_KINDS });
    expect(outcome.kind === 'target' ? outcome.candidates.some((c) => c.key === 'document_lines') : false).toBe(false);
    const pureOrder = await classify(
      [
        ['Pedido', 'Producto', 'Cantidad'],
        ['OC-77', 'Tuerca', '3'],
      ],
      { deferred: IMPORT_DEFERRED_KINDS },
    );
    expect(pureOrder.deferred_kind).toBe('document_lines');
  });

  it('the table of a PDF with text (u4-01) is classified the same way against competing targets, without AI', async () => {
    const t = await classify(ORDER_ROWS.slice(0, 6), { format: 'pdf' });
    expect(t.target).toMatchObject({ key: 'document_lines', decided_by: 'rule' });
  });

  it('a photo read after «Leer con IA» (u4-02) without an order column: the POP/Remisiones context breaks the tie', async () => {
    const rows = [
      ['Código', 'Descripción', 'Cantidad', 'Costo'],
      ['SKU-001', 'Producto 1', '4', '1000'],
      ['SKU-002', 'Producto 2', '6', '2000'],
    ];
    const t = await classify(rows, { format: 'image', context_hint: 'document_lines' });
    expect(t.target).toMatchObject({ key: 'document_lines', decided_by: 'context' });
    expect(t.column_map.map((c) => c.field)).toEqual(['sku', 'name', 'quantity', 'unit_cost']);

    const minimal = await classify(
      [
        ['SKU', 'Cantidad'],
        ['SKU-001', '4'],
      ],
      { format: 'image', context_hint: 'document_lines' },
    );
    expect(minimal.target).toMatchObject({ key: 'document_lines', decided_by: 'context' });
  });

  it('zero regression: inventory and products files without an order column keep their exact R classification', async () => {
    const cases: { name: string; rows: string[][]; expected: ImportTargetKey }[] = [
      {
        name: 'stock minimal (SKU, Cantidad)',
        rows: [['SKU', 'Cantidad'], ['A1', '3'], ['A2', '4']],
        expected: 'inventory_adjustments',
      },
      {
        name: 'stock by warehouse (SKU, Bodega, Cantidad, Costo unitario)',
        rows: [['SKU', 'Bodega', 'Cantidad', 'Costo unitario'], ['A1', 'Principal', '3', '100'], ['A2', 'Principal', '4', '200']],
        expected: 'inventory_adjustments',
      },
      {
        name: 'stock synonyms (Código, Descripción, Cantidad, Costo)',
        rows: [['Código', 'Descripción', 'Cantidad', 'Costo'], ['A1', 'Tuerca', '3', '100'], ['A2', 'Perno', '4', '200']],
        expected: 'inventory_adjustments',
      },
      {
        name: 'products catalog (Nombre, SKU, Precio, Costo, Cantidad)',
        rows: [['Nombre', 'SKU', 'Precio', 'Costo', 'Cantidad'], ['Tuerca', 'A1', '500', '100', '3'], ['Perno', 'A2', '600', '200', '4']],
        expected: 'products',
      },
    ];
    for (const c of cases) {
      const before = await classify(c.rows, { deferred: IMPORT_DEFERRED_KINDS, withDocumentLines: false });
      const after = await classify(c.rows);
      expect(before.target).toMatchObject({ key: c.expected, decided_by: 'rule' });
      expect(after.target).toMatchObject({ key: c.expected, decided_by: 'rule' });
    }
    // Ambiguous 4-column stock/product table without order column: document_lines
    // is demoted (missing_signal) so R keeps the exact same outcome as before.
    const stock4 = [
      ['SKU', 'Producto', 'Cantidad', 'Costo'],
      ['A1', 'Tuerca', '3', '100'],
      ['A2', 'Perno', '4', '200'],
    ];
    const before4 = runRule(stock4, { deferred: IMPORT_DEFERRED_KINDS, withDocumentLines: false });
    const after4 = runRule(stock4);
    expect(after4.kind).toBe(before4.kind);
    if (before4.kind === 'target' && after4.kind === 'target') {
      expect(after4.target).toBe(before4.target);
      expect(after4.decided_by).toBe(before4.decided_by);
      expect(after4.candidates.find((c) => c.key === 'document_lines')).toMatchObject({ missing_signal: true });
    }
    // D11: even with context_hint = document_lines, an unmistakable products or
    // warehouse-stock file still classifies by its content.
    const productsFromPop = await classify(cases[3].rows, { context_hint: 'document_lines' });
    expect(productsFromPop.target).toMatchObject({ key: 'products', decided_by: 'rule' });
    const warehouseStockFromPop = await classify(cases[1].rows, { context_hint: 'document_lines' });
    expect(warehouseStockFromPop.target).toMatchObject({ key: 'inventory_adjustments', decided_by: 'rule' });
  });
});

// ─── «Llevar al asistente» link (server-built) ───────────────────────────────

describe('document lines · delivery and handoff_url (§14.4)', () => {
  const run = { public_id: '0f6c8a52-6a5e-4f4f-9a43-3f1b8b7a2c11', context: null };

  it('POP by default; Remisiones when the person came from its list or may only create dispatch notes', () => {
    expect(documentLinesAssistant(null, [PO, DISPATCH])).toBe('purchase_orders');
    expect(documentLinesAssistant({ return: '/admin/orders/dispatch-notes?status=draft' }, [PO, DISPATCH])).toBe('dispatch_notes');
    expect(documentLinesAssistant({ return: '/admin/orders/dispatch-notes' }, [PO])).toBe('purchase_orders');
    expect(documentLinesAssistant(null, [DISPATCH])).toBe('dispatch_notes');
    expect(documentLinesAssistant(null, ['store:imports:use'])).toBeNull();
    expect(canTakeDocumentLines([DISPATCH])).toBe(true);
    expect(canTakeDocumentLines(['store:imports:use'])).toBe(false);
  });

  it('the URL carries import_run and table on the real routes', () => {
    expect(documentLinesHandoffUrl('purchase_orders', run.public_id, '42')).toBe(
      `${DOCUMENT_LINES_ASSISTANT_ROUTES.purchase_orders}?import_run=${run.public_id}&table=42`,
    );
    expect(DOCUMENT_LINES_ASSISTANT_ROUTES).toEqual({ purchase_orders: '/admin/inventory/pop', dispatch_notes: '/admin/orders/dispatch-notes' });
  });

  it('tables[].delivery = assistant for document lines only; the link only for the author who may create (including superadmin)', () => {
    const table = { table_id: '42', target: 'document_lines' };
    expect(documentLinesDeliveryView(table, run, { is_author: true, permissions: [PO] })).toEqual({
      delivery: 'assistant',
      handoff_url: `/admin/inventory/pop?import_run=${run.public_id}&table=42`,
    });
    expect(documentLinesDeliveryView(table, run, { is_author: true, permissions: [], is_super_admin: true })).toEqual({
      delivery: 'assistant',
      handoff_url: `/admin/inventory/pop?import_run=${run.public_id}&table=42`,
    });
    expect(
      documentLinesDeliveryView(
        table,
        { ...run, context: { return: '/admin/orders/dispatch-notes' } },
        { is_author: true, permissions: [], is_super_admin: true },
      ),
    ).toEqual({
      delivery: 'assistant',
      handoff_url: `/admin/orders/dispatch-notes?import_run=${run.public_id}&table=42`,
    });
    expect(documentLinesDeliveryView(table, run, { is_author: false, permissions: [], is_super_admin: true })).toEqual({
      delivery: 'assistant',
    });
    expect(documentLinesDeliveryView(table, run, { is_author: false, permissions: [PO] })).toEqual({ delivery: 'assistant' });
    expect(documentLinesDeliveryView(table, run, { is_author: true, permissions: [] })).toEqual({ delivery: 'assistant' });
    expect(documentLinesDeliveryView({ table_id: '1', target: 'products' }, run, { is_author: true, permissions: [PO] })).toEqual({});
  });
});

// ─── Postgres (two stores) ───────────────────────────────────────────────────

describeTwoStores('DocumentLinesImportTarget · Postgres (two stores)', () => {
  afterAll(() => closeTwoStoreHarness());

  const product = (h: TwoStoreHarness, store: HarnessStore, sku: string, name: string) =>
    h.insert('products', { store_id: store.store_id, name, sku, slug: `${sku}-${store.store_id}`.toLowerCase(), state: 'active' });

  it('matches only products of the run store: the same SKU in store B does not link a line of A', () =>
    withTwoStores(async (h) => {
      const mine = await product(h, h.a, 'U316-A', 'Tuerca A');
      await product(h, h.b, 'U316-B', 'Tuerca B');
      const target = new DocumentLinesImportTarget({ withoutScope: () => h.tx } as never);
      const rows = [staging(1, { sku: 'U316-A', quantity: 2 }), staging(2, { sku: 'U316-B', quantity: 2 })];
      const v = await RequestContextService.runIsolated(
        { store_id: h.a.store_id, organization_id: h.a.organization_id, user_id: h.a.user_id } as never,
        () => target.validateRows(rows, { table_id: 't1' }),
      );
      expect(v.map((x) => [x.row_id, x.status])).toEqual([
        [1, 'valid'],
        [2, 'warning'],
      ]);
      const [match] = await matchDocumentLines(h.tx as never, h.a.store_id, [readDocumentLine({ sku: 'U316-A', quantity: 1 })]);
      expect(match?.product_id).toBe(mine);
    }));
});

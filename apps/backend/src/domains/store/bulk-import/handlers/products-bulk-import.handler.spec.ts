import { ProductsBulkImportHandler } from './products-bulk-import.handler';
import { BulkColumnMapperService } from '../services/bulk-column-mapper.service';
import { ProductsExistingWriter } from '../../imports/adapters/products-existing.writer';
import {
  BulkImportApplyOptions,
  BulkImportDryRunContext,
  BulkImportMode,
  BulkPreparedRow,
  UniquenessRule,
} from '../bulk-import.types';

// u0-06 characterization (rule C2): pins the legacy behavior; do not edit from the unit that changes this writer.
describe('u0-06 characterization — ProductsBulkImportHandler (Vex / bulk-import path)', () => {
  let prisma: any;
  let productsBulk: { uploadProducts: jest.Mock };
  let handler: ProductsBulkImportHandler;

  beforeEach(() => {
    prisma = {
      products: { findMany: jest.fn().mockResolvedValue([]) },
      product_variants: { findMany: jest.fn().mockResolvedValue([]) },
      product_price_tier_assignments: { count: jest.fn().mockResolvedValue(0) },
    };
    productsBulk = { uploadProducts: jest.fn() };
    handler = new ProductsBulkImportHandler(
      prisma,
      productsBulk as any,
      new BulkColumnMapperService(),
    );
  });

  function dryCtx(
    mapped: Record<string, string>[],
    over: {
      mode?: BulkImportMode;
      uniqueness_rule?: UniquenessRule;
    } = {},
  ): BulkImportDryRunContext {
    return {
      store_id: 10,
      organization_id: 1,
      user_id: 42,
      permissions: ['store:products:create'],
      raw_rows: mapped.map((m, i) => ({
        row_number: i + 2,
        raw: m,
        mapped: m,
      })),
      headers: [],
      mapped_columns: [],
      unmapped_with_data: [],
      missing_required: [],
      untrusted_warnings: [],
      input: {
        entity: 'products',
        mode: over.mode ?? 'create',
        row_offset: 0,
        row_limit: 1000,
        uniqueness_rule: over.uniqueness_rule ?? 'reject',
        orphan_variant_policy: 'ask',
      },
    } as BulkImportDryRunContext;
  }

  describe('dryRun', () => {
    it('happy path: a new SKU becomes one "create" row with the mapped payload and no issues', async () => {
      const out = await handler.dryRun(
        dryCtx([{ name: 'Camisa', sku: 'CAM-1', base_price: '50000' }]),
      );

      expect(out.rows).toEqual([
        {
          row_number: 2,
          data: { name: 'Camisa', base_price: 50000, sku: 'CAM-1' },
          action: 'create',
          existing_id: undefined,
          issues: [],
        },
      ]);
      expect(out.issues).toEqual([]);
      expect(out.duplicates).toEqual([]);
      expect(out.pending_decisions).toEqual([]);
      expect(out.initial_load_requires_ack).toBe(false);
      expect(out.variants_summary).toBeUndefined();
    });

    it('happy path: stock quantity > 0 asks for the initial-load ack', async () => {
      const out = await handler.dryRun(
        dryCtx([
          { name: 'Camisa', sku: 'CAM-1', base_price: '50000', stock_quantity: '5' },
        ]),
      );

      expect(out.rows[0].action).toBe('create');
      expect(out.rows[0].data).toMatchObject({ stock_quantity: 5 });
      expect(out.initial_load_requires_ack).toBe(true);
    });

    it('recognizes Spanish Excel booleans VERDADERO / FALSO for is_on_sale and track_inventory (M8)', async () => {
      const out = await handler.dryRun(
        dryCtx([
          {
            name: 'Camisa Oferta',
            sku: 'CAM-OF',
            base_price: '50000',
            sale_price: '40000',
            is_on_sale: 'VERDADERO',
            track_inventory: 'FALSO',
          },
        ]),
      );

      expect(out.rows[0].action).toBe('create');
      expect(out.rows[0].data).toMatchObject({
        is_on_sale: true,
        sale_price: 40000,
        track_inventory: false,
      });
    });

    it('ProductsExistingWriter preserves VERDADERO/FALSO on existing products instead of turning off offers (M8)', async () => {
      const writer = new ProductsExistingWriter({
        parsers: new BulkColumnMapperService(),
        readProducts: jest.fn(),
        returnedUnits: jest.fn(),
        saveUnits: jest.fn(),
        readVariants: jest.fn(),
        undoArchived: jest.fn().mockResolvedValue({ categories: new Set(), brands: new Set() }),
        taxReader: jest.fn().mockResolvedValue(() => ({ tax: null })),
      });
      const record = {
        id: 77,
        name: 'Camisa',
        sku: 'CAM-1',
        slug: 'camisa',
        barcode: null,
        base_price: 50000,
        cost_price: 20000,
        sale_price: null,
        is_on_sale: false,
        description: null,
        weight: null,
        product_type: 'physical',
        track_inventory: true,
        state: 'active',
        usage_nature: null,
        is_ingredient: false,
        is_sellable: true,
        brand_id: null,
        iva_excluded: false,
        stock_uom_id: null,
        stock_uom: null,
        price_unit_quantity: null,
        pricing_type: 'unit',
        brands: null,
        product_categories: [],
        product_tax_assignments: [],
        product_variants: [],
      };
      const row = {
        id: 1,
        row_ref: '1:s1:2',
        row_number: 2,
        existing_id: 77,
        existing_choice: 'update',
        data: { sku: 'CAM-1', sale_price: '40000', is_on_sale: 'VERDADERO', track_inventory: 'FALSO' },
        raw: {},
      };
      const ctx = {
        tx: {
          products: { findMany: jest.fn().mockResolvedValue([record]) },
          brands: { findMany: jest.fn().mockResolvedValue([]) },
          categories: { findMany: jest.fn().mockResolvedValue([]) },
          stock_levels: {
            findMany: jest.fn().mockResolvedValue([]),
            aggregate: jest.fn().mockResolvedValue({ _sum: { quantity_on_hand: 0 } }),
          },
          stock_reservations: { count: jest.fn().mockResolvedValue(0) },
          product_variants: { findMany: jest.fn().mockResolvedValue([]) },
        },
        snapshot: { store_id: 10, organization_id: 1, permissions: ['store:products:update'] },
      };
      const plans = await writer.plan(
        [{ rows: [row as any], head: row as any, variants: [] }],
        { mapped: new Set(['sku', 'sale_price', 'is_on_sale', 'track_inventory']) } as any,
        ctx as any,
      );
      const changes = plans.get(1)?.changes ?? [];
      expect(changes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ field: 'is_on_sale', before: 'No', after: 'Sí' }),
          expect.objectContaining({ field: 'track_inventory', before: 'Sí', after: 'No' }),
        ]),
      );
    });

    it('invalid row: missing name and non-numeric price give exact issues with the row number and action "error"', async () => {
      const out = await handler.dryRun(
        dryCtx([{ name: '', sku: 'CAM-1', base_price: 'abc' }]),
      );

      expect(out.rows).toHaveLength(1);
      expect(out.rows[0].action).toBe('error');
      expect(out.rows[0].data).toEqual({ name: '', base_price: 0, sku: 'CAM-1' });
      expect(out.issues.map((i) => [i.row, i.code, i.severity, i.field])).toEqual([
        [2, 'INVALID_PRICE_FORMAT', 'error', 'base_price'],
        [2, 'NAME_REQUIRED', 'error', 'name'],
        [2, 'INVALID_PRICE', 'error', 'base_price'],
      ]);
      expect(out.issues.map((i) => i.message)).toEqual([
        'No se pudo interpretar el precio "abc".',
        'Falta el nombre del producto.',
        'El precio de venta es obligatorio y debe ser un número mayor o igual a 0.',
      ]);
    });

    it('invalid row: negative stock and non-integer stock are rejected per row', async () => {
      const out = await handler.dryRun(
        dryCtx([
          { name: 'A', sku: 'A-1', base_price: '10', stock_quantity: '-3' },
          { name: 'B', sku: 'B-1', base_price: '10', stock_quantity: 'x' },
        ]),
      );

      expect(out.rows.map((r) => [r.row_number, r.action])).toEqual([
        [2, 'error'],
        [3, 'error'],
      ]);
      expect(out.issues.map((i) => [i.row, i.code])).toEqual([
        [2, 'INVALID_STOCK'],
        [3, 'INVALID_STOCK_FORMAT'],
      ]);
      expect(out.issues[0].message).toBe(
        'La cantidad en inventario no puede ser negativa.',
      );
      expect(out.issues[1].message).toBe(
        'La cantidad "x" debe ser un número entero.',
      );
    });

    it('invalid row: missing columns reported at row 1 when raw rows exist', async () => {
      const ctx = dryCtx([{ name: 'A', sku: 'A-1', base_price: '10' }]);
      ctx.missing_required = [['name'], ['base_price', 'precio']];
      const out = await handler.dryRun(ctx);

      expect(out.issues[0]).toEqual({
        row: 1,
        code: 'MISSING_REQUIRED_COLUMNS',
        severity: 'error',
        message:
          'Faltan columnas obligatorias sin mapear: name, base_price o precio. No se inventan columnas faltantes.',
      });
    });

    it('duplicate in file, rule reject: every repeated row is an error and a pending decision is raised', async () => {
      const out = await handler.dryRun(
        dryCtx([
          { name: 'A', sku: 'DUP', base_price: '10' },
          { name: 'B', sku: 'DUP', base_price: '20' },
        ]),
      );

      expect(out.rows.map((r) => [r.row_number, r.action])).toEqual([
        [2, 'error'],
        [3, 'error'],
      ]);
      expect(out.issues.map((i) => [i.row, i.code, i.severity])).toEqual([
        [2, 'DUPLICATE_SKU', 'error'],
        [3, 'DUPLICATE_SKU', 'error'],
      ]);
      expect(out.issues[0].message).toBe(
        'SKU duplicado "DUP" dentro del archivo. Define uniqueness_rule="suffix" o "skip".',
      );
      expect(out.duplicates).toHaveLength(1);
      expect(out.duplicates[0]).toMatchObject({ value: 'DUP', rows: [2, 3] });
      expect(out.pending_decisions).toHaveLength(1);
      expect(out.pending_decisions[0]).toContain('"DUP" (2 filas)');
    });

    it('duplicate in file, rule suffix: rows are renamed DUP-1 / DUP-2 with SKU_SUFFIX_APPLIED warnings and still "create"', async () => {
      const out = await handler.dryRun(
        dryCtx(
          [
            { name: 'A', sku: 'DUP', base_price: '10' },
            { name: 'B', sku: 'DUP', base_price: '20' },
          ],
          { uniqueness_rule: 'suffix' },
        ),
      );

      expect(out.rows.map((r) => [r.row_number, r.action, r.data.sku])).toEqual([
        [2, 'create', 'DUP-1'],
        [3, 'create', 'DUP-2'],
      ]);
      expect(out.issues.map((i) => [i.row, i.code, i.severity])).toEqual([
        [2, 'SKU_SUFFIX_APPLIED', 'warning'],
        [3, 'SKU_SUFFIX_APPLIED', 'warning'],
      ]);
      expect(out.issues[0].message).toBe(
        'SKU repetido "DUP" renombrado a "DUP-1" según regla de sufijos.',
      );
      expect(out.pending_decisions).toEqual([]);
    });

    it('duplicate in file, rule skip: only the repeated rows other than the first are skipped (DUPLICATE_SKU_SKIPPED)', async () => {
      const out = await handler.dryRun(
        dryCtx(
          [
            { name: 'A', sku: 'DUP', base_price: '10' },
            { name: 'B', sku: 'DUP', base_price: '20' },
          ],
          { uniqueness_rule: 'skip' },
        ),
      );

      expect(out.rows.map((r) => [r.row_number, r.action])).toEqual([
        [2, 'create'],
        [3, 'skip'],
      ]);
      expect(out.issues).toHaveLength(1);
      expect(out.issues[0]).toMatchObject({
        row: 3,
        code: 'DUPLICATE_SKU_SKIPPED',
        severity: 'warning',
        message: 'SKU duplicado "DUP" omitido según política.',
      });
    });

    describe('SKU already in the store', () => {
      beforeEach(() => {
        prisma.products.findMany.mockResolvedValue([
          {
            id: 55,
            sku: 'CAM-1',
            name: 'Camisa vieja',
            base_price: 40000,
            has_multiple_price_tiers: false,
          },
        ]);
      });
      const row = { name: 'Camisa', sku: 'cam-1', base_price: '50000' };

      it('mode create + reject: SKU_ALREADY_EXISTS error and action "error"', async () => {
        const out = await handler.dryRun(dryCtx([row]));

        expect(out.rows[0].action).toBe('error');
        expect(out.rows[0].existing_id).toBeUndefined();
        expect(out.issues).toEqual([
          {
            row: 2,
            field: 'sku',
            code: 'SKU_ALREADY_EXISTS',
            severity: 'error',
            message:
              'Ya existe un producto con el SKU "cam-1" en la tienda ("Camisa vieja"). Usa mode="upsert" o uniqueness_rule="suffix"/"skip".',
          },
        ]);
      });

      it('mode create + skip: action "skip" with SKU_EXISTS_SKIPPED warning', async () => {
        const out = await handler.dryRun(
          dryCtx([row], { uniqueness_rule: 'skip' }),
        );

        expect(out.rows[0].action).toBe('skip');
        expect(out.issues).toEqual([
          {
            row: 2,
            field: 'sku',
            code: 'SKU_EXISTS_SKIPPED',
            severity: 'warning',
            message: 'SKU "cam-1" ya existe en la tienda; fila omitida.',
          },
        ]);
      });

      it('mode create + suffix: SKU is moved to the next free suffix (SKU_DB_SUFFIX_APPLIED) and stays "create"', async () => {
        const out = await handler.dryRun(
          dryCtx([row], { uniqueness_rule: 'suffix' }),
        );

        expect(out.rows[0].action).toBe('create');
        expect(out.rows[0].data.sku).toBe('cam-1-1');
        expect(out.issues).toHaveLength(1);
        expect(out.issues[0]).toMatchObject({
          code: 'SKU_DB_SUFFIX_APPLIED',
          severity: 'warning',
          message: 'SKU "cam-1" ya existía en la tienda; ajustado a "cam-1-1".',
        });
      });

      it('mode upsert: action "update" carrying the existing id, no issues', async () => {
        const out = await handler.dryRun(dryCtx([row], { mode: 'upsert' }));

        expect(out.rows[0]).toMatchObject({
          row_number: 2,
          action: 'update',
          existing_id: 55,
          issues: [],
        });
        expect(out.issues).toEqual([]);
      });

      it('mode update with an unknown SKU: SKU_NOT_FOUND_FOR_UPDATE error', async () => {
        const out = await handler.dryRun(
          dryCtx([{ name: 'X', sku: 'NOPE', base_price: '1' }], {
            mode: 'update',
          }),
        );

        expect(out.rows[0].action).toBe('error');
        expect(out.issues[0]).toMatchObject({
          row: 2,
          code: 'SKU_NOT_FOUND_FOR_UPDATE',
          message: 'No existe un producto con SKU "NOPE" para actualizar.',
        });
      });
    });
  });

  describe('applyPage', () => {
    const session = {
      session_id: 's1',
      user_id: 42,
      store_id: 10,
      organization_id: 1,
    } as any;
    const opts = (over: Partial<BulkImportApplyOptions> = {}): BulkImportApplyOptions => ({
      offset: 0,
      limit: 100,
      idempotency_key: 'k',
      skip_invalid: false,
      ...over,
    });
    const prepared = (n: number, name: string, action: BulkPreparedRow['action'] = 'create'): BulkPreparedRow => ({
      row_number: n,
      data: { name, sku: `S-${n}`, base_price: 10 },
      action,
      issues: [],
    });

    it('happy path: forwards payloads and options to uploadProducts and maps a created row', async () => {
      productsBulk.uploadProducts.mockResolvedValue({
        success: true,
        total_processed: 1,
        successful: 1,
        failed: 0,
        skipped: 0,
        results: [
          {
            product: { id: 9, name: 'Camisa' },
            status: 'success',
            action: 'create',
            message: 'Producto creado exitosamente',
          },
        ],
      });

      const out = await handler.applyPage(
        session,
        [prepared(2, 'Camisa')],
        opts({ offset: 0, initial_load_ack: true }),
      );

      expect(out).toEqual([
        {
          row: 2,
          status: 'created',
          id: 9,
          label: 'Camisa',
          message: 'Producto creado exitosamente',
        },
      ]);
      expect(productsBulk.uploadProducts).toHaveBeenCalledTimes(1);
      expect(productsBulk.uploadProducts).toHaveBeenCalledWith(
        { products: [{ name: 'Camisa', sku: 'S-2', base_price: 10 }] },
        { id: 42, store_id: 10, organization_id: 1 },
        { rowOffset: 0, initialLoad: true, allowVariantStock: true },
      );
    });

    it('options.user (the authenticated request user) is forwarded as is instead of the session fallback', async () => {
      productsBulk.uploadProducts.mockResolvedValue({
        success: true,
        total_processed: 1,
        successful: 1,
        failed: 0,
        skipped: 0,
        results: [
          { product: { id: 9, name: 'Camisa' }, status: 'success', action: 'create', message: 'ok' },
        ],
      });
      const requestUser = {
        id: 77,
        store_id: 10,
        organization_id: 1,
        roles: ['owner'],
        permissions: ['store:products:create'],
      };

      await handler.applyPage(session, [prepared(2, 'Camisa')], opts({ user: requestUser }));

      expect(productsBulk.uploadProducts).toHaveBeenCalledTimes(1);
      expect(productsBulk.uploadProducts.mock.calls[0][1]).toBe(requestUser);
      expect(productsBulk.uploadProducts).toHaveBeenCalledWith(
        { products: [{ name: 'Camisa', sku: 'S-2', base_price: 10 }] },
        requestUser,
        { rowOffset: 0, initialLoad: false, allowVariantStock: true },
      );
    });

    it('update: service "update" action or a prepared "update" row maps to status "updated"', async () => {
      productsBulk.uploadProducts.mockResolvedValue({
        results: [
          {
            product: { id: 5, name: 'N1' },
            status: 'success',
            action: 'update',
            message: 'm1',
          },
          {
            product: { id: 6, name: 'N2' },
            status: 'success',
            action: 'create',
            message: 'm2',
          },
        ],
      });

      const out = await handler.applyPage(
        session,
        [prepared(2, 'N1'), prepared(3, 'N2', 'update')],
        opts({ offset: 10 }),
      );

      expect(out.map((r) => [r.row, r.status])).toEqual([
        [2, 'updated'],
        [3, 'updated'],
      ]);
      expect(productsBulk.uploadProducts.mock.calls[0][2]).toEqual({
        rowOffset: 10,
        initialLoad: false,
        allowVariantStock: true,
      });
    });

    it('invalid row: a service error becomes a failed row with its message; skipped stays skipped', async () => {
      productsBulk.uploadProducts.mockResolvedValue({
        results: [
          { product: null, status: 'error', message: 'SKU es requerido' },
          {
            product: null,
            status: 'skipped',
            message: 'Fila omitida: su SKU Padre no corresponde a un producto del archivo.',
          },
          { product: null, status: 'error', message: '' },
        ],
      });

      const out = await handler.applyPage(
        session,
        [prepared(2, 'A'), prepared(3, 'B'), prepared(4, 'C')],
        opts(),
      );

      expect(out).toEqual([
        { row: 2, status: 'failed', label: 'A', message: 'SKU es requerido' },
        {
          row: 3,
          status: 'skipped',
          label: 'B',
          message: 'Fila omitida: su SKU Padre no corresponde a un producto del archivo.',
        },
        { row: 4, status: 'failed', label: 'C', message: 'Error al guardar el producto.' },
      ]);
    });

    it('duplicate: an existing-SKU row that the service reports as error (P2002 mapped) is failed, never retried', async () => {
      productsBulk.uploadProducts.mockResolvedValue({
        results: [
          {
            product: null,
            status: 'error',
            message: 'SKU "S-2" ya existe en la tienda.',
            error_code: 'BULK_PROD_VALIDATE_001',
          },
        ],
      });

      const out = await handler.applyPage(session, [prepared(2, 'A')], opts());

      expect(out).toEqual([
        {
          row: 2,
          status: 'failed',
          label: 'A',
          message: 'SKU "S-2" ya existe en la tienda.',
        },
      ]);
      expect(productsBulk.uploadProducts).toHaveBeenCalledTimes(1);
    });

    it('missing result for a row: failed NO_RESULT', async () => {
      productsBulk.uploadProducts.mockResolvedValue({ results: [] });

      const out = await handler.applyPage(session, [prepared(2, 'A')], opts());

      expect(out).toEqual([
        {
          row: 2,
          status: 'failed',
          code: 'NO_RESULT',
          message: 'Sin respuesta del servicio de productos para esta fila.',
        },
      ]);
    });

    it('batch rejection: every row of the chunk fails with APPLY_BATCH_FAILED and the exact message', async () => {
      productsBulk.uploadProducts.mockRejectedValue(new Error('boom'));

      const out = await handler.applyPage(
        session,
        [prepared(2, 'A'), prepared(3, 'B')],
        opts(),
      );

      const message =
        'No se confirmó esta fila porque el lote falló (boom). No quedó marcada como aplicada; puedes reintentar.';
      expect(out).toEqual([
        { row: 2, status: 'failed', code: 'APPLY_BATCH_FAILED', message },
        { row: 3, status: 'failed', code: 'APPLY_BATCH_FAILED', message },
      ]);
    });

    it('chunks of 100 rows: 101 rows call uploadProducts twice with rowOffset advancing by 100', async () => {
      productsBulk.uploadProducts.mockImplementation(async ({ products }: any) => ({
        results: products.map((p: any, i: number) => ({
          product: { id: i, name: p.name },
          status: 'success',
          action: 'create',
          message: 'ok',
        })),
      }));
      const rows = Array.from({ length: 101 }, (_, i) => prepared(i + 2, `P${i}`));

      const out = await handler.applyPage(session, rows, opts({ offset: 200 }));

      expect(out).toHaveLength(101);
      expect(productsBulk.uploadProducts).toHaveBeenCalledTimes(2);
      expect(productsBulk.uploadProducts.mock.calls[0][0].products).toHaveLength(100);
      expect(productsBulk.uploadProducts.mock.calls[0][2].rowOffset).toBe(200);
      expect(productsBulk.uploadProducts.mock.calls[1][0].products).toHaveLength(1);
      expect(productsBulk.uploadProducts.mock.calls[1][2].rowOffset).toBe(300);
    });
  });
});

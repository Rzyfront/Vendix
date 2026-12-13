import { ForbiddenException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import type {
  ImportStagingRow,
} from '../../contracts/imports-contract';
import type {
  ImportRunItemF0 as ImportRunItem,
} from '../../contracts/imports-f0-legacy.types';
import { computeImportAfterHash } from '../bulk-import-target.adapter';
import { SuppliersImportTargetAdapter } from './suppliers-import-target.adapter';

/**
 * T0.4 · f0-08 (odd/tasks/importador-universal.md, S4 · S7 · §4.2, §9.2).
 *
 * Como dueño de una tienda que carga o actualiza sus proveedores en el
 * Importador, quiero que la revisión muestre lo mismo que hará la carga: un
 * proveedor con el mismo código se actualiza, y si el NIT (con o sin puntos y
 * DV) ya es de otro proveedor se me avisa antes de crear un duplicado; y que al
 * deshacer la importación un proveedor creado solo se archive si no tiene
 * órdenes de compra ni otros documentos en la organización, para no perder
 * historia de compras.
 *
 * Pasos en pantalla: Importador → subir «proveedores.xlsx» con «PRV-01» →
 * Revisar: la fila aparece como «Actualizar»; una fila «PRV-02» con el NIT
 * «900123456-8» de «Acme» muestra «El documento «900123456» ya es del
 * proveedor «Acme»…». Historial → Deshacer: un proveedor con una OC en otra
 * sede queda «Ya se usó en órdenes de compra; no se archiva»; uno sin
 * documentos queda archivado.
 */

type Mock = jest.Mock;

function setup() {
  const inner = {
    entity: 'suppliers',
    defaultUploadType: 'suppliers',
    defaultApplyEndpoint: 'store/bulk-import/suppliers/apply',
    requiredPermission: 'store:inventory:suppliers:create',
    dryRun: jest.fn(),
    applyPage: jest.fn(),
  } as unknown as BulkImportEntityHandler;

  const suppliers = {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    count: jest.fn().mockResolvedValue(0),
  };
  const queryRaw: Mock = jest.fn().mockResolvedValue([{ found: false }]);
  const rawQuery: Mock = jest.fn().mockResolvedValue([]);
  // `$transaction` hands out the unscoped base client, not the scoped one.
  const txSuppliers = {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    count: jest.fn().mockResolvedValue(0),
  };
  const tx = { suppliers: txSuppliers, $queryRaw: queryRaw };
  const prisma: Record<string, unknown> = {
    suppliers,
    import_staging_rows: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    $queryRaw: queryRaw,
    withoutScope: () => ({ $queryRaw: rawQuery }),
    $transaction: jest.fn(),
  };
  (prisma.$transaction as Mock).mockImplementation(
    (fn: (client: unknown) => Promise<unknown>) => fn(tx),
  );
  const adapter = new SuppliersImportTargetAdapter(
    inner,
    prisma as unknown as StorePrismaService,
  );
  return { adapter, suppliers, txSuppliers, queryRaw, rawQuery };
}

const ctx = {
  user_id: 5,
  organization_id: 11,
  store_id: 22,
  is_super_admin: false,
  is_owner: true,
  permissions: ['store:imports:revert', 'store:inventory:suppliers:update'],
};
const inStore = <T>(fn: () => Promise<T>): Promise<T> =>
  RequestContextService.runIsolated(ctx, fn);

const row = (id: number, data: Record<string, unknown>): ImportStagingRow => ({
  id,
  table_id: '1',
  row_ref: `Hoja1!${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  existing_id: null,
  issues: [],
});

const item = (extra: Partial<ImportRunItem> = {}): ImportRunItem => ({
  run_id: 1,
  store_id: 22,
  entity: 'suppliers',
  entity_id: 40,
  action: 'created',
  before: null,
  after_hash: null,
  receipt: null,
  reverted_at: null,
  ...extra,
});

const TENANT = {
  organization_id: 11,
  OR: [{ store_id: null }, { store_id: 22 }],
};

const sqlText = (call: unknown[]): string =>
  (call[0] as { strings: string[] }).strings.join('?');

describe('SuppliersImportTargetAdapter — permissions (§5.5)', () => {
  it('undoes with store:inventory:suppliers:update; :create alone is denied', async () => {
    const { adapter } = setup();
    expect(adapter.revertPermission).toEqual(['store:inventory:suppliers:update']);
    expect(adapter.movementPermissions).toEqual({
      create: ['store:inventory:suppliers:create'],
      update: ['store:inventory:suppliers:create', 'store:inventory:suppliers:update'],
      upsert: ['store:inventory:suppliers:create', 'store:inventory:suppliers:update'],
    });
    await expect(
      RequestContextService.runIsolated(
        { ...ctx, permissions: ['store:imports:revert', 'store:inventory:suppliers:create'] },
        () => adapter.revert(item()),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('SuppliersImportTargetAdapter — contract', () => {
  it('exposes the suppliers target with create, update and upsert', () => {
    const { adapter } = setup();
    expect(adapter.key).toBe('suppliers');
    expect(adapter.requiredPermission).toBe('store:inventory:suppliers:create');
    expect(adapter.movements).toEqual(['create', 'update', 'upsert']);
    expect(adapter.matchKeys).toEqual([['code']]);
    expect(adapter.fields.filter((f) => f.required).map((f) => f.key)).toEqual([
      'name',
      'code',
    ]);
  });
});

describe('SuppliersImportTargetAdapter — validateRows', () => {
  it('matches by code like the writer, among the suppliers the store sees (archived too)', async () => {
    const { adapter, suppliers } = setup();
    suppliers.findMany.mockResolvedValue([{ id: 40, code: 'PRV-01' }]);

    const [v] = await inStore(() =>
      adapter.validateRows([row(1, { name: 'Acme', code: 'prv-01' })], {
        table_id: '1',
        movement: 'update',
      }),
    );

    expect(v).toMatchObject({ action: 'update', existing_id: 40, status: 'valid' });
    const where = suppliers.findMany.mock.calls[0][0].where;
    expect(where.AND[0]).toEqual({
      organization_id: 11,
      OR: [{ store_id: null }, { store_id: 22 }],
    });
    expect(JSON.stringify(where.AND[1])).toContain('"code":{"equals":"prv-01"');
    expect(JSON.stringify(where)).not.toContain('tax_id');
  });

  it('warns when the NIT, stored with dots and DV, belongs to another supplier', async () => {
    const { adapter, rawQuery } = setup();
    rawQuery.mockResolvedValue([
      { id: 41, code: 'ACME', name: 'Acme', tax_id: '900.123.456-8', document_type: null },
    ]);

    const [v] = await inStore(() =>
      adapter.validateRows(
        // No document type: the hyphen sets off the DV, so it is a NIT.
        [row(1, { name: 'Acme Dos', code: 'PRV-02', tax_id: '900123456-8' })],
        { table_id: '1', movement: 'upsert' },
      ),
    );

    expect(v).toMatchObject({ status: 'warning', action: 'create', existing_id: null });
    expect(v.issues).toContainEqual(
      expect.objectContaining({
        code: 'tax_id_other_supplier',
        severity: 'warning',
        message:
          'El documento «900123456» ya es del proveedor «Acme» (código «ACME»). Esta fila no lo actualiza: el proveedor se identifica por su código.',
      }),
    );
    const sql = rawQuery.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    expect(sql.strings.join('?')).toContain("regexp_replace(upper(coalesce(tax_id, ''))");
    expect(sql.values).toEqual([11, 22, ['900123456%']]);
  });

  it('treats a stored NIT with its DV glued as the same NIT, and ignores the supplier the row updates', async () => {
    const { adapter, suppliers, rawQuery } = setup();
    suppliers.findMany.mockResolvedValue([{ id: 40, code: 'PRV-01' }]);
    rawQuery.mockResolvedValue([
      { id: 40, code: 'PRV-01', name: 'Mismo', tax_id: '9001234568', document_type: 'NIT' },
      { id: 41, code: 'ACME', name: 'Acme', tax_id: '9001234568', document_type: null },
    ]);

    const [v] = await inStore(() =>
      adapter.validateRows(
        [row(1, { name: 'Acme', code: 'PRV-01', document_type: 'NIT', tax_id: '900.123.456' })],
        { table_id: '1', movement: 'upsert' },
      ),
    );

    expect(v.issues).toEqual([
      expect.objectContaining({ code: 'tax_id_other_supplier', message: expect.stringContaining('«Acme»') }),
    ]);
  });

  it('checks the DV of an untyped NIT instead of gluing it to the number', async () => {
    const { adapter } = setup();
    const [v] = await inStore(() =>
      adapter.validateRows(
        [row(1, { name: 'A', code: 'P1', tax_id: '900.123.456-1' })],
        { table_id: '1', movement: 'create' },
      ),
    );
    expect(v.issues).toContainEqual(
      expect.objectContaining({ code: 'nit_dv_mismatch', suggestion: '8' }),
    );
  });

  it('fails an update whose supplier does not exist', async () => {
    const { adapter } = setup();
    const [v] = await inStore(() =>
      adapter.validateRows([row(1, { name: 'Acme', code: 'PRV-09' })], {
        table_id: '1',
        movement: 'update',
      }),
    );
    expect(v.issues.map((i) => i.code)).toContain('not_found_for_update');
  });

  it('flags a wrong NIT DV, an incomplete address and a missing code', async () => {
    const { adapter } = setup();
    const out = await inStore(() =>
      adapter.validateRows(
        [
          row(1, { name: 'A', code: 'P1', document_type: 'NIT', tax_id: '900123456', verification_digit: '3' }),
          row(2, { name: 'B', code: 'P2', address_line1: 'Cra 1' }),
          row(3, { name: 'C' }),
          row(4, { name: 'D', code: 'P4', document_type: 'NIT', tax_id: '900123456', verification_digit: 'X' }),
        ],
        { table_id: '1', movement: 'create' },
      ),
    );
    const codes = (id: number) =>
      out.find((v) => v.row_id === id)?.issues.map((i) => i.code);
    expect(codes(1)).toContain('nit_dv_mismatch');
    expect(codes(2)).toContain('incomplete_address');
    expect(codes(4)).toContain('invalid_dv');
    expect(codes(3)).toContain('required');
  });

  it('marks a supplier code repeated in the file', async () => {
    const { adapter } = setup();
    const out = await inStore(() =>
      adapter.validateRows(
        [row(1, { name: 'A', code: 'p1' }), row(2, { name: 'B', code: 'P1 ' })],
        { table_id: '1', movement: 'create' },
      ),
    );
    expect(out.every((v) => v.issues.some((i) => i.code === 'duplicate_in_file'))).toBe(true);
  });
});

describe('SuppliersImportTargetAdapter — revert', () => {
  it('blocks archiving a created supplier with purchase orders in any store of the organization', async () => {
    const { adapter, suppliers: scoped, txSuppliers: suppliers, queryRaw } = setup();
    // Ownership first proven through the scoped client (base adapter, F0).
    scoped.findMany.mockResolvedValue([{ id: 40 }]);
    suppliers.findMany.mockResolvedValue([{ id: 40 }]);
    queryRaw.mockResolvedValueOnce([{ found: true }]);

    const outcome = await inStore(() => adapter.revert(item()));

    expect(outcome).toEqual({
      status: 'blocked',
      reason: 'used_downstream',
      message: 'Ya se usó en órdenes de compra; no se archiva.',
    });
    // Raw SQL by foreign key: not limited by the store scope of purchase_orders.
    expect(sqlText(queryRaw.mock.calls[0])).toContain(
      'FROM "purchase_orders" WHERE "supplier_id"',
    );
    expect(queryRaw.mock.calls[0][0].values).toEqual([40]);
    expect(suppliers.updateMany).not.toHaveBeenCalled();
  });

  it('archives a created supplier with no documents', async () => {
    const { adapter, suppliers: scoped, txSuppliers: suppliers, queryRaw } = setup();
    // Ownership first proven through the scoped client (base adapter, F0).
    scoped.findMany.mockResolvedValue([{ id: 40 }]);
    suppliers.findMany.mockResolvedValue([{ id: 40 }]);

    const outcome = await inStore(() => adapter.revert(item()));

    expect(outcome).toEqual({ status: 'reverted' });
    const checked = queryRaw.mock.calls.map((c) => sqlText(c));
    expect(checked.some((s) => s.includes('"accounts_payable"'))).toBe(true);
    expect(checked.some((s) => s.includes('"supplier_products"'))).toBe(false);
    expect(suppliers.updateMany).toHaveBeenCalledWith({
      where: { AND: [{ id: 40 }, TENANT] },
      data: { state: 'archived' },
    });
  });

  it('restores the previous values of an updated supplier while unchanged', async () => {
    const { adapter, suppliers: scoped, txSuppliers: suppliers } = setup();
    const after = { name: 'Acme Nuevo', payment_terms: '30 días' };
    scoped.findMany.mockResolvedValue([{ id: 40 }]);
    suppliers.findMany.mockResolvedValue([{ id: 40, ...after }]);
    const hash = computeImportAfterHash(after, ['name', 'payment_terms']);

    const outcome = await inStore(() =>
      adapter.revert(
        item({
          action: 'updated',
          before: { name: 'Acme', payment_terms: null },
          after_hash: hash,
        }),
      ),
    );

    expect(outcome).toEqual({
      status: 'reverted',
      message:
        'Se restauraron los datos anteriores del proveedor. Si la importación cambió su dirección, revísala: la dirección no se restaura.',
    });
    expect(suppliers.findMany.mock.calls[0][0].where).toEqual({
      AND: [{ id: { in: [40] } }, TENANT],
    });
    expect(suppliers.updateMany).toHaveBeenCalledWith({
      where: { AND: [{ id: 40 }, TENANT] },
      data: { name: 'Acme', payment_terms: null },
    });
  });

  it('does not touch a supplier of another organization or store', async () => {
    const { adapter, suppliers, txSuppliers, queryRaw } = setup();
    // The scoped read lets it through, so the tenant filter of the adapter
    // inside the transaction is what hides it.
    suppliers.findMany.mockResolvedValue([{ id: 40 }]);
    txSuppliers.findMany.mockImplementation(
      (args: { where: { AND?: unknown[] } }) =>
        Promise.resolve(
          JSON.stringify(args.where.AND?.[1]) === JSON.stringify(TENANT)
            ? []
            : [{ id: 40 }],
        ),
    );

    const outcome = await inStore(() => adapter.revert(item()));

    expect(outcome).toMatchObject({ status: 'skipped', reason: 'not_found' });
    expect(txSuppliers.findMany.mock.calls[0][0].where).toEqual({
      AND: [{ id: { in: [40] } }, TENANT],
    });
    expect(queryRaw).not.toHaveBeenCalled();
    expect(txSuppliers.updateMany).not.toHaveBeenCalled();
  });
});

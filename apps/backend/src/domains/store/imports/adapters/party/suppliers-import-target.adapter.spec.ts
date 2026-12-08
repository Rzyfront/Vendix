import { RequestContextService } from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import type {
  ImportRunItem,
  ImportStagingRow,
} from '../../contracts/imports-contract';
import { computeImportAfterHash } from '../bulk-import-target.adapter';
import { SuppliersImportTargetAdapter } from './suppliers-import-target.adapter';

/**
 * T0.4 · f0-08 (odd/tasks/importador-universal.md, S4 · S7 · §4.2, §9.2).
 *
 * Como dueño de una tienda que carga o actualiza sus proveedores en el
 * Importador, quiero que un proveedor que ya existe (por código o por NIT, con
 * o sin DV) se actualice en vez de duplicarse, y que al deshacer la importación
 * un proveedor creado solo se archive si no tiene órdenes de compra ni otros
 * documentos en ninguna tienda de la organización, para no perder historia de
 * compras.
 *
 * Pasos en pantalla: Importador → subir «proveedores.xlsx» con «PRV-01» y
 * «NIT 900.123.456-8» → Revisar: la fila aparece como «Actualizar». Historial
 * → Deshacer: un proveedor con una OC en otra sede queda «Ya se usó en órdenes
 * de compra; no se archiva»; uno sin documentos queda archivado.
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
  const prisma: Record<string, unknown> = {
    suppliers,
    import_staging_rows: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    $queryRaw: queryRaw,
    withoutScope: () => ({ $queryRaw: jest.fn().mockResolvedValue([]) }),
    $transaction: jest.fn(),
  };
  (prisma.$transaction as Mock).mockImplementation(
    (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  );
  const adapter = new SuppliersImportTargetAdapter(
    inner,
    prisma as unknown as StorePrismaService,
  );
  return { adapter, suppliers, queryRaw };
}

const ctx = {
  user_id: 5,
  organization_id: 11,
  store_id: 22,
  is_super_admin: false,
  is_owner: true,
};
const inStore = <T>(fn: () => Promise<T>): Promise<T> =>
  RequestContextService.runIsolated(ctx, fn);

const row = (id: number, data: Record<string, unknown>): ImportStagingRow => ({
  id,
  table_id: 't1',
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

const sqlText = (call: unknown[]): string =>
  (call[0] as { strings: string[] }).strings.join('?');

describe('SuppliersImportTargetAdapter — contract', () => {
  it('exposes the suppliers target with create, update and upsert', () => {
    const { adapter } = setup();
    expect(adapter.key).toBe('suppliers');
    expect(adapter.requiredPermission).toBe('store:inventory:suppliers:create');
    expect(adapter.movements).toEqual(['create', 'update', 'upsert']);
    expect(adapter.matchKeys).toEqual([['code'], ['tax_id']]);
    expect(adapter.fields.filter((f) => f.required).map((f) => f.key)).toEqual([
      'name',
      'code',
    ]);
  });
});

describe('SuppliersImportTargetAdapter — validateRows', () => {
  it('matches by NIT without DV among the suppliers the store sees', async () => {
    const { adapter, suppliers } = setup();
    suppliers.findMany.mockResolvedValue([
      { id: 40, code: 'OTRO', tax_id: '900123456' },
    ]);

    const [v] = await inStore(() =>
      adapter.validateRows(
        [
          row(1, {
            name: 'Acme',
            code: 'PRV-01',
            document_type: 'NIT',
            tax_id: '900.123.456-8',
          }),
        ],
        { table_id: 't1', movement: 'update' },
      ),
    );

    expect(v).toMatchObject({ action: 'update', existing_id: 40, status: 'valid' });
    const where = suppliers.findMany.mock.calls[0][0].where;
    expect(where.AND[0]).toEqual({
      state: { not: 'archived' },
      OR: [{ store_id: null }, { store_id: 22 }],
    });
    expect(JSON.stringify(where.AND[1])).toContain('"equals":"900123456"');
  });

  it('fails an update whose supplier does not exist', async () => {
    const { adapter } = setup();
    const [v] = await inStore(() =>
      adapter.validateRows([row(1, { name: 'Acme', code: 'PRV-09' })], {
        table_id: 't1',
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
        ],
        { table_id: 't1', movement: 'create' },
      ),
    );
    const codes = (id: number) =>
      out.find((v) => v.row_id === id)?.issues.map((i) => i.code);
    expect(codes(1)).toContain('nit_dv_mismatch');
    expect(codes(2)).toContain('incomplete_address');
    expect(codes(3)).toContain('required');
  });

  it('marks a supplier code repeated in the file', async () => {
    const { adapter } = setup();
    const out = await inStore(() =>
      adapter.validateRows(
        [row(1, { name: 'A', code: 'p1' }), row(2, { name: 'B', code: 'P1 ' })],
        { table_id: 't1', movement: 'create' },
      ),
    );
    expect(out.every((v) => v.issues.some((i) => i.code === 'duplicate_in_file'))).toBe(true);
  });
});

describe('SuppliersImportTargetAdapter — revert', () => {
  it('blocks archiving a created supplier with purchase orders in any store of the organization', async () => {
    const { adapter, suppliers, queryRaw } = setup();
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
    const { adapter, suppliers, queryRaw } = setup();
    suppliers.findMany.mockResolvedValue([{ id: 40 }]);

    const outcome = await inStore(() => adapter.revert(item()));

    expect(outcome).toEqual({ status: 'reverted' });
    const checked = queryRaw.mock.calls.map((c) => sqlText(c));
    expect(checked.some((s) => s.includes('"accounts_payable"'))).toBe(true);
    expect(checked.some((s) => s.includes('"supplier_products"'))).toBe(false);
    expect(suppliers.updateMany).toHaveBeenCalledWith({
      where: { id: 40 },
      data: { state: 'archived' },
    });
  });

  it('restores the previous values of an updated supplier while unchanged', async () => {
    const { adapter, suppliers } = setup();
    const after = { name: 'Acme Nuevo', payment_terms: '30 días' };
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

    expect(outcome).toEqual({ status: 'reverted' });
    expect(suppliers.updateMany).toHaveBeenCalledWith({
      where: { id: 40 },
      data: { name: 'Acme', payment_terms: null },
    });
  });
});

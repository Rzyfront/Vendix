import { ForbiddenException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../../bulk-import/bulk-import.types';
import type {
  ImportStagingRow,
} from '../../contracts/imports-contract';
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
 *
 * El deshacer se prueba con filas en `party-import-targets.postgres.spec.ts`.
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
  const rawQuery: Mock = jest.fn().mockResolvedValue([]);
  const prisma: Record<string, unknown> = {
    suppliers,
    import_staging_rows: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    withoutScope: () => ({ $queryRaw: rawQuery }),
  };
  const adapter = new SuppliersImportTargetAdapter(
    inner,
    prisma as unknown as StorePrismaService,
  );
  return { adapter, suppliers, rawQuery };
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
        () => adapter.revertItems([], [], { tx: {} as never, revert_public_id: 'r', now: new Date() }),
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
          row(5, { name: 'E', code: 'P5', city: 'Cali', state_province: 'Valle' }),
          row(6, { name: 'F', code: 'P6', address_line1: 'Cra 1', city: 'Cali' }),
        ],
        { table_id: '1', movement: 'create' },
      ),
    );
    const codes = (id: number) =>
      out.find((v) => v.row_id === id)?.issues.map((i) => i.code);
    expect(codes(1)).toContain('nit_dv_mismatch');
    // Half an address is a notice, not an error: the supplier goes in without it (u5-23).
    const notice = (id: number) => out.find((v) => v.row_id === id);
    expect(notice(2)).toMatchObject({
      action: 'create',
      status: 'warning',
      issues: [{ code: 'incomplete_address', field: 'city', severity: 'warning', message: 'La dirección no se guardó: falta la ciudad' }],
    });
    expect(notice(5)).toMatchObject({
      action: 'create',
      issues: [{ code: 'incomplete_address', field: 'address_line1', message: 'La ciudad y el departamento no se guardaron: falta la dirección' }],
    });
    expect(codes(6)).toEqual([]);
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

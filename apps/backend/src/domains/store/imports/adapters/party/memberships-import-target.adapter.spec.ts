// The real legacy writer is exercised below with its scanner as a double; its
// heavy import chain is replaced by an empty class (same as its own spec).
jest.mock('../../../memberships/member-bulk-scanner.service', () => ({
  MemberBulkScannerService: class MemberBulkScannerService {},
}));

import { ForbiddenException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import type {
  BulkImportApplyOptions,
  BulkImportEntityHandler,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../../bulk-import/bulk-import.types';
import type {
  ImportStagingRow,
} from '../../contracts/imports-contract';
import type {
  ImportRunItemF0 as ImportRunItem,
} from '../../contracts/imports-f0-legacy.types';
import { MembershipsBulkImportHandler } from '../../../bulk-import/handlers/memberships-bulk-import.handler';
import type { MemberBulkScannerService } from '../../../memberships/member-bulk-scanner.service';
import { BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import {
  MEMBER_NOTES_NOT_APPLIED_CODE,
  MEMBERSHIP_IMPORT_REVERT_REASON,
  MembershipsImportTargetAdapter,
  membershipCollateralItems,
  membershipPageCollateralItems,
} from './memberships-import-target.adapter';

/**
 * T0.4 · f0-08 (odd/tasks/importador-universal.md, S4 · S7 · §4.2, §9.2).
 *
 * Como administrador de un gimnasio que carga su nómina de socios en el
 * Importador, quiero que cada fila exija nombre y plan, que un socio repetido
 * en el archivo se marque, y que al deshacer la importación la membresía
 * creada se retire (cancelada y eliminada de forma suave) salvo que el socio
 * ya haya entrado con ella, para no perder registros de acceso.
 *
 * Pasos en pantalla: Importador → subir «socios.xlsx» → Revisar: una fila sin
 * plan muestra «El campo «Plan» es obligatorio». Historial → Deshacer: una
 * membresía con ingresos queda «Ya se usó en registros de acceso; no se
 * archiva»; las demás desaparecen del listado de membresías.
 */

type Mock = jest.Mock;

function setup() {
  const inner = {
    entity: 'memberships',
    defaultUploadType: 'memberships',
    defaultApplyEndpoint: 'store/bulk-import/memberships/apply',
    requiredPermission: 'store:memberships:bulk_import',
    dryRun: jest.fn(),
    applyPage: jest.fn(),
  } as unknown as BulkImportEntityHandler;

  const memberships = {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    count: jest.fn().mockResolvedValue(0),
  };
  const queryRaw: Mock = jest.fn().mockResolvedValue([{ found: false }]);
  // `$transaction` hands out the unscoped base client, not the scoped one.
  const txMemberships = {
    findMany: jest.fn().mockResolvedValue([]),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    count: jest.fn().mockResolvedValue(0),
  };
  const tx = { memberships: txMemberships, $queryRaw: queryRaw };
  const prisma: Record<string, unknown> = {
    memberships,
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
    (fn: (client: unknown) => Promise<unknown>) => fn(tx),
  );
  const adapter = new MembershipsImportTargetAdapter(
    inner,
    prisma as unknown as StorePrismaService,
  );
  return { adapter, inner, memberships, txMemberships, queryRaw };
}

const ctx = {
  user_id: 5,
  organization_id: 11,
  store_id: 22,
  is_super_admin: false,
  is_owner: true,
  permissions: ['store:imports:revert', 'store:memberships:update', 'store:customers:update'],
};
const inStore = <T>(fn: () => Promise<T>): Promise<T> =>
  RequestContextService.runIsolated(ctx, fn);

const row = (
  id: number,
  data: Record<string, unknown>,
  existing_id: number | null = null,
): ImportStagingRow => ({
  id,
  table_id: '1',
  row_ref: `Hoja1!${id}`,
  row_number: id,
  data,
  action: 'create',
  status: 'valid',
  existing_id,
  issues: [],
});

const item = (extra: Partial<ImportRunItem> = {}): ImportRunItem => ({
  run_id: 1,
  store_id: 22,
  entity: 'memberships',
  entity_id: 90,
  action: 'created',
  before: null,
  after_hash: null,
  receipt: null,
  reverted_at: null,
  ...extra,
});

describe('MembershipsImportTargetAdapter — contract', () => {
  it('exposes the members target, loaded after customers, with its plan relation', () => {
    const { adapter } = setup();
    expect(adapter.key).toBe('memberships');
    expect(adapter.requiredPermission).toBe('store:memberships:bulk_import');
    expect(adapter.movements).toEqual(['create']);
    expect(adapter.dependsOn).toEqual(['customers']);
    expect(adapter.matchKeys).toEqual([['document_number'], ['email']]);
    expect(adapter.relations).toEqual([
      expect.objectContaining({
        field: 'plan_name',
        target: 'membership_plans',
        on_missing: 'ask_create',
      }),
    ]);
  });
});

describe('MembershipsImportTargetAdapter — permissions (§5.5)', () => {
  it('loads with memberships:create + customers:create and undoes with memberships:update + customers:update', () => {
    const { adapter } = setup();
    expect(adapter.movementPermissions).toEqual({
      create: ['store:memberships:create', 'store:customers:create'],
    });
    expect(adapter.revertPermission).toEqual([
      'store:memberships:update',
      'store:customers:update',
    ]);
  });

  it('denies the undo to whoever lacks store:memberships:update, before touching anything', async () => {
    const { adapter } = setup();
    await expect(
      RequestContextService.runIsolated(
        {
          ...ctx,
          permissions: [
            'store:imports:revert',
            'store:customers:update',
            'store:memberships:create',
          ],
        },
        () => adapter.revert(item()),
      ),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('MembershipsImportTargetAdapter — validateRows', () => {
  it('requires the member name and the plan', async () => {
    const { adapter } = setup();
    const [v] = await inStore(() =>
      adapter.validateRows([row(1, { document_number: '1020' })], {
        table_id: '1',
        movement: 'create',
      }),
    );
    expect(v.issues.map((i) => i.code)).toEqual(
      expect.arrayContaining(['required', 'member_name_required']),
    );
  });

  it('keeps the existing member found by the roster analysis and marks repeated documents', async () => {
    const { adapter } = setup();
    const out = await inStore(() =>
      adapter.validateRows(
        [
          row(1, { full_name: 'Ana Pérez', plan_name: 'Mensual', document_number: '1.020' }, 300),
          row(2, { full_name: 'Ana P', plan_name: 'Mensual', document_number: '1020' }),
        ],
        { table_id: '1', movement: 'create' },
      ),
    );
    expect(out[0]).toMatchObject({ existing_id: 300 });
    expect(out.every((v) => v.issues.some((i) => i.code === 'duplicate_in_file'))).toBe(true);
  });

  it('does not warn that a reused member «already exists» on a create', async () => {
    const { adapter } = setup();
    const [v] = await inStore(() =>
      adapter.validateRows(
        [row(1, { full_name: 'Ana Pérez', plan_name: 'Mensual', document_number: '1020' }, 300)],
        { table_id: '1', movement: 'create' },
      ),
    );
    expect(v).toMatchObject({ status: 'valid', action: 'create', existing_id: 300, issues: [] });
  });

  it('warns that the medical notes of an existing member are not applied (the undo could not restore them)', async () => {
    const { adapter } = setup();
    const out = await inStore(() =>
      adapter.validateRows(
        [
          row(1, { full_name: 'Ana Pérez', plan_name: 'Mensual', document_number: '1020', notes: 'Asma' }, 300),
          row(2, { full_name: 'Luis Gómez', plan_name: 'Mensual', document_number: '1030', notes: 'Rodilla' }),
        ],
        { table_id: '1', movement: 'create' },
      ),
    );
    expect(out[0]).toMatchObject({
      status: 'warning',
      action: 'create',
      issues: [
        {
          field: 'notes',
          code: MEMBER_NOTES_NOT_APPLIED_CODE,
          message:
            'Las notas médicas no se aplican a un socio que ya existe: deshacer la importación no podría restaurar las anteriores. Edítalas desde su ficha.',
          severity: 'warning',
        },
      ],
    });
    expect(out[1]).toMatchObject({ status: 'valid', issues: [] });
  });
});

describe('MembershipsImportTargetAdapter — applyPage (D2: nothing the undo cannot restore)', () => {
  it('never hands the medical notes of an existing member to the writer; a new member keeps them', async () => {
    const { adapter, inner } = setup();
    (inner.applyPage as Mock).mockResolvedValue([]);
    const existing = {
      row_number: 1,
      action: 'update',
      existing_id: 300,
      issues: [],
      data: { existing_customer_id: 300, first_name: 'Ana', medical_notes: 'Asma' },
    };
    const fresh = {
      row_number: 2,
      action: 'create',
      issues: [],
      data: { first_name: 'Luis', medical_notes: 'Rodilla' },
    };
    const session = { id: 1 } as unknown as BulkImportSessionRecord;
    const options = {} as BulkImportApplyOptions;

    await adapter.applyPage(
      session,
      [existing, fresh] as unknown as BulkPreparedRow[],
      options,
    );

    const [, sent, sentOptions] = (inner.applyPage as Mock).mock.calls[0];
    expect(sent).toEqual([
      { ...existing, data: { existing_customer_id: 300, first_name: 'Ana' } },
      fresh,
    ]);
    expect(sentOptions).toBe(options);
    // The caller's rows are not mutated.
    expect(existing.data.medical_notes).toBe('Asma');
  });
});

describe('MembershipsImportTargetAdapter — revert', () => {
  it('withdraws a created membership with the soft delete', async () => {
    const { adapter, memberships: scoped, txMemberships: memberships, queryRaw } = setup();
    // Ownership first proven through the scoped client (base adapter, F0).
    scoped.findMany.mockResolvedValue([{ id: 90 }]);
    memberships.findMany.mockResolvedValue([{ id: 90 }]);

    const outcome = await inStore(() => adapter.revert(item()));

    expect(outcome).toEqual({ status: 'reverted' });
    expect((queryRaw.mock.calls[0][0] as { strings: string[] }).strings.join('?')).toContain(
      'FROM "membership_access_logs" WHERE "membership_id"',
    );
    expect(memberships.findMany.mock.calls[0][0].where).toEqual({
      AND: [{ id: { in: [90] } }, { store_id: 22 }],
    });
    expect(memberships.updateMany).toHaveBeenCalledWith({
      where: { AND: [{ id: 90 }, { store_id: 22 }] },
      data: {
        status: 'cancelled',
        deleted_at: expect.any(Date),
        deleted_by_user_id: 5,
        deletion_reason: MEMBERSHIP_IMPORT_REVERT_REASON,
      },
    });
  });

  it('blocks a membership the member already used to enter', async () => {
    const { adapter, memberships: scoped, txMemberships: memberships, queryRaw } = setup();
    // Ownership first proven through the scoped client (base adapter, F0).
    scoped.findMany.mockResolvedValue([{ id: 90 }]);
    memberships.findMany.mockResolvedValue([{ id: 90 }]);
    queryRaw.mockResolvedValueOnce([{ found: true }]);

    const outcome = await inStore(() => adapter.revert(item()));

    expect(outcome).toMatchObject({
      status: 'blocked',
      reason: 'used_downstream',
      message: 'Ya se usó en registros de acceso; no se archiva.',
    });
    expect(memberships.updateMany).not.toHaveBeenCalled();
  });

  it('undoes an "updated" item (new membership of an existing member) as a creation', async () => {
    const { adapter, memberships: scoped, txMemberships: memberships } = setup();
    scoped.findMany.mockResolvedValue([{ id: 90 }]);
    memberships.findMany.mockResolvedValue([{ id: 90 }]);

    const outcome = await inStore(() =>
      adapter.revert(item({ action: 'updated', before: null })),
    );

    expect(outcome).toEqual({ status: 'reverted' });
    expect(memberships.updateMany).toHaveBeenCalledTimes(1);
  });

  it('does not touch a membership of another store', async () => {
    const { adapter, memberships, txMemberships, queryRaw } = setup();
    // The scoped read lets it through, so the store filter of the adapter
    // inside the transaction is what hides it.
    memberships.findMany.mockResolvedValue([{ id: 90 }]);
    txMemberships.findMany.mockImplementation(
      (args: { where: { AND?: unknown[] } }) =>
        Promise.resolve(
          JSON.stringify(args.where.AND?.[1]) === '{"store_id":22}'
            ? []
            : [{ id: 90 }],
        ),
    );

    const outcome = await inStore(() => adapter.revert(item()));

    expect(outcome).toMatchObject({ status: 'skipped', reason: 'not_found' });
    expect(txMemberships.findMany.mock.calls[0][0].where).toEqual({
      AND: [{ id: { in: [90] } }, { store_id: 22 }],
    });
    expect(queryRaw).not.toHaveBeenCalled();
    expect(txMemberships.updateMany).not.toHaveBeenCalled();
  });

  it('reads nothing before the load: the writer never edits existing records', async () => {
    const { adapter, memberships } = setup();
    await expect(adapter.snapshotBefore([300], ['status'])).resolves.toEqual({});
    expect(memberships.findMany).not.toHaveBeenCalled();
  });
});

describe('MembershipsBulkImportHandler — customer the import created (u3-04, additive)', () => {
  it('returns the member customer and whether the row created it; the adapter turns a created one into its own item', async () => {
    const scanner = {
      commitRoster: jest.fn().mockResolvedValue({
        results: [
          { row_number: 1, status: 'success', membership_id: 910, customer_id: 303 },
          { row_number: 2, status: 'success', membership_id: 911, customer_id: 77 },
        ],
        plan_errors: [],
      }),
    };
    const handler = new MembershipsBulkImportHandler(
      scanner as unknown as MemberBulkScannerService,
      new BulkColumnMapperService(),
    );
    const out = await handler.applyPage(
      {
        session_id: 's-1',
        file_name: 'socios.xlsx',
        file_hash: 'h',
        handler_meta: { commit_plans: [] },
      } as never,
      [
        { row_number: 1, data: { row_number: 1, first_name: 'Nuevo' }, action: 'create', issues: [] },
        {
          row_number: 2,
          data: { row_number: 2, first_name: 'Viejo', existing_customer_id: 77 },
          action: 'update',
          issues: [],
        },
      ] as never,
      {} as never,
    );

    expect(out[0]).toMatchObject({ status: 'created', id: 910, customer_id: 303, customer_created: true });
    expect(out[1]).toMatchObject({ status: 'updated', id: 911, customer_id: 77, customer_created: false });
    expect(out.flatMap(membershipCollateralItems)).toEqual([
      { entity: 'customers', entity_id: 303, action: 'created' },
    ]);
  });
});

describe('MembershipsBulkImportHandler — plan the import created (u3-04, additive)', () => {
  it('returns the plan of each row and whether the page created it; the page gives one plan item', async () => {
    const scanner = {
      commitRoster: jest.fn().mockResolvedValue({
        results: [
          { row_number: 1, status: 'success', membership_id: 910, customer_id: 303 },
          { row_number: 2, status: 'success', membership_id: 911, customer_id: 304 },
          { row_number: 3, status: 'success', membership_id: 912, customer_id: 77 },
        ],
        plan_errors: [],
        plans_resolved: [
          { ref_index: 0, plan_id: 40 },
          { ref_index: 1, plan_id: 41 },
        ],
      }),
    };
    const handler = new MembershipsBulkImportHandler(
      scanner as unknown as MemberBulkScannerService,
      new BulkColumnMapperService(),
    );
    const out = await handler.applyPage(
      {
        session_id: 's-1',
        file_name: 'socios.xlsx',
        file_hash: 'h',
        handler_meta: {
          commit_plans: [
            { ref_index: 0, status: 'new', code: 'PREMIUM', name: 'Mensual Premium' },
            { ref_index: 1, status: 'existing', plan_id: 41 },
          ],
        },
      } as never,
      [
        { row_number: 1, data: { row_number: 1, first_name: 'A', plan_ref_index: 0 }, action: 'create', issues: [] },
        { row_number: 2, data: { row_number: 2, first_name: 'B', plan_ref_index: 0 }, action: 'create', issues: [] },
        {
          row_number: 3,
          data: { row_number: 3, first_name: 'C', plan_ref_index: 1, existing_customer_id: 77 },
          action: 'update',
          issues: [],
        },
      ] as never,
      {} as never,
    );

    expect(out[0]).toMatchObject({ plan_id: 40, plan_created: true });
    expect(out[1]).toMatchObject({ plan_id: 40, plan_created: true });
    expect(out[2]).toMatchObject({ plan_id: 41, plan_created: false });
    expect(membershipPageCollateralItems(out)).toEqual([
      { entity: 'membership_plans', entity_id: 40, action: 'created' },
      { entity: 'customers', entity_id: 303, action: 'created' },
      { entity: 'customers', entity_id: 304, action: 'created' },
    ]);
  });
});

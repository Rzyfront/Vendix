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
import { MembershipsBulkImportHandler } from '../../../bulk-import/handlers/memberships-bulk-import.handler';
import type { MemberBulkScannerService } from '../../../memberships/member-bulk-scanner.service';
import { BulkColumnMapperService } from '../../../bulk-import/services/bulk-column-mapper.service';
import {
  MEMBER_NOTES_NOT_APPLIED_CODE,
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
 *
 * El deshacer se prueba con filas en `party-import-targets.postgres.spec.ts`.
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
  // Customer 300 already has a profile in store 22; nobody else does.
  const profiles = {
    findMany: jest.fn(
      (args: { where: { store_id: number; customer_id: { in: number[] } } }) =>
        Promise.resolve(
          args.where.store_id === 22 && args.where.customer_id.in.includes(300)
            ? [{ customer_id: 300 }]
            : [],
        ),
    ),
  };
  const prisma: Record<string, unknown> = {
    memberships,
    import_staging_rows: {
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn(),
      count: jest.fn(),
    },
    withoutScope: () => ({
      $queryRaw: jest.fn().mockResolvedValue([]),
      membership_profiles: profiles,
    }),
  };
  const adapter = new MembershipsImportTargetAdapter(
    inner,
    prisma as unknown as StorePrismaService,
  );
  return { adapter, inner, memberships };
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
        () => adapter.revertItems([], [], { tx: {} as never, revert_public_id: 'r', now: new Date() }),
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

  it('warns that the medical notes of a member with a profile are not applied (the undo could not restore them)', async () => {
    const { adapter } = setup();
    const out = await inStore(() =>
      adapter.validateRows(
        [
          row(1, { full_name: 'Ana Pérez', plan_name: 'Mensual', document_number: '1020', notes: 'Asma' }, 300),
          row(2, { full_name: 'Luis Gómez', plan_name: 'Mensual', document_number: '1030', notes: 'Rodilla' }),
          row(3, { full_name: 'Eva Ruiz', plan_name: 'Mensual', document_number: '1040', notes: 'Espalda' }, 301),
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
            'Las notas médicas no se aplican a un socio que ya tiene perfil: deshacer la importación no podría restaurar las anteriores. Edítalas desde su ficha.',
          severity: 'warning',
        },
      ],
    });
    expect(out[1]).toMatchObject({ status: 'valid', issues: [] });
    // Existing customer without a profile: the run creates it, its undo removes it.
    expect(out[2]).toMatchObject({ status: 'valid', existing_id: 301, issues: [] });
  });
});

describe('MembershipsImportTargetAdapter — applyPage (D2: nothing the undo cannot restore)', () => {
  it('never hands the medical notes of a member with a profile to the writer; the others keep them', async () => {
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
    const withoutProfile = {
      ...existing,
      row_number: 3,
      existing_id: 301,
      data: { existing_customer_id: 301, first_name: 'Eva', medical_notes: 'Espalda' },
    };
    const session = { id: 1 } as unknown as BulkImportSessionRecord;
    const options = {} as BulkImportApplyOptions;

    await inStore(() =>
      adapter.applyPage(
        session,
        [existing, fresh, withoutProfile] as unknown as BulkPreparedRow[],
        options,
      ),
    );

    const [, sent, sentOptions] = (inner.applyPage as Mock).mock.calls[0];
    expect(sent).toEqual([
      { ...existing, data: { existing_customer_id: 300, first_name: 'Ana' } },
      fresh,
      withoutProfile,
    ]);
    expect(sentOptions).toBe(options);
    // The caller's rows are not mutated.
    expect(existing.data.medical_notes).toBe('Asma');
  });
});

describe('MembershipsImportTargetAdapter — before the load', () => {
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

describe('MembershipsBulkImportHandler — link and plan of rows that fail (u3-04 M1, m1, additive)', () => {
  const session = {
    session_id: 's-1',
    file_name: 'socios.xlsx',
    file_hash: 'h',
    handler_meta: {
      commit_plans: [{ ref_index: 0, status: 'new', code: 'PREMIUM', name: 'Mensual Premium' }],
    },
  };
  const prepared = (row_number: number, existing_customer_id?: number) => ({
    row_number,
    data: { row_number, first_name: 'A', plan_ref_index: 0, existing_customer_id },
    action: existing_customer_id ? 'update' : 'create',
    issues: [],
  });
  const load = (
    results: Record<string, unknown>[],
    rows: ReturnType<typeof prepared>[],
    links: jest.Mock,
  ) =>
    inStore(() =>
      new MembershipsBulkImportHandler(
        {
          commitRoster: jest.fn().mockResolvedValue({
            results,
            plan_errors: [],
            plans_resolved: [{ ref_index: 0, plan_id: 40 }],
          }),
        } as unknown as MemberBulkScannerService,
        new BulkColumnMapperService(),
        {
          withoutScope: () => ({ store_users: { findMany: links } }),
        } as unknown as StorePrismaService,
      ).applyPage(session as never, rows as never, {} as never),
    );

  it('an existing customer the page linked to the store is customer_linked; one already of the store is not', async () => {
    const links = jest
      .fn()
      .mockResolvedValueOnce([{ user_id: 78 }])
      .mockResolvedValueOnce([{ user_id: 77 }, { user_id: 78 }]);
    const out = await load(
      [
        { row_number: 1, status: 'success', membership_id: 910, customer_id: 77 },
        { row_number: 2, status: 'success', membership_id: 911, customer_id: 78 },
      ],
      [prepared(1, 77), prepared(2, 78)],
      links,
    );
    expect(out[0]).toMatchObject({ customer_id: 77, customer_linked: true });
    expect(out[1]).not.toHaveProperty('customer_linked');
    // Only the links of the request's store are read.
    expect(links.mock.calls[0][0].where).toEqual({ store_id: 22, user_id: { in: [77, 78] } });
    expect(membershipPageCollateralItems(out)).toEqual([
      { entity: 'membership_plans', entity_id: 40, action: 'created' },
      { entity: 'customers', entity_id: 77, action: 'linked' },
    ]);
  });

  it('a page with no successful row still gives the plan and the link it left', async () => {
    const links = jest
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ user_id: 77 }]);
    const out = await load(
      [
        { row_number: 1, status: 'error', message: 'Fecha inválida' },
        { row_number: 2, status: 'error', message: 'Fecha inválida' },
      ],
      [prepared(1, 77), prepared(2)],
      links,
    );
    expect(out.map((r) => r.status)).toEqual(['failed', 'failed']);
    expect(membershipPageCollateralItems(out)).toEqual([
      { entity: 'membership_plans', entity_id: 40, action: 'created' },
      { entity: 'customers', entity_id: 77, action: 'linked' },
    ]);
  });

  it('links that cannot be read are never claimed, and the load goes on', async () => {
    const out = await load(
      [{ row_number: 1, status: 'success', membership_id: 910, customer_id: 77 }],
      [prepared(1, 77)],
      jest.fn().mockRejectedValue(new Error('timeout')),
    );
    expect(out[0]).toMatchObject({ status: 'updated', id: 910 });
    expect(out[0]).not.toHaveProperty('customer_linked');
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs';
import * as path from 'path';
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { CrmSegmentMembersService } from '../../../customers/crm/segments/crm-segment-members.service';
import { CrmSegmentQueryService } from '../../../customers/crm/segments/crm-segment-query.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import type { ImportApplyJobData } from '../../apply/import-apply.types';
import type { ImportTargetHandler } from '../../contracts/import-target-handler.types';
import type { ImportRunItem } from '../../contracts/imports-contract';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { CrmSegmentsImportTargetsRegistrar } from './crm-segments-import-targets.registrar';

/**
 * u3-20 · segmentos CRM por el runner real: el writer escribe en su propia
 * conexión, así que esto prueba lo que el harness (una sola transacción) no
 * ve. Mismo criterio que `crm-segment-members.import-target.spec.ts`:
 * 50 identificadores → 35 ítems y 5 errores; deshacer saca solo esos 35.
 *
 * Rows are committed, with unique tags, and stay in the disposable database:
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/crm-segments/crm-segment-members.runner.postgres.spec.ts
 */

const JOB = 'import-apply-u320-l1';
const TAG = `${process.pid}${Date.now().toString(36)}`;

/** Partial indexes (arbiters of the items merge) live only in the migration SQL. */
const PARTIAL_INDEXES: string[] =
  fs
    .readFileSync(path.resolve(__dirname, '../../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'), 'utf8')
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

describeDestructiveE2E('u3-20 · segment members through the real runner (Postgres)', () => {
  jest.setTimeout(60_000);

  const prisma = new StorePrismaService();
  const db = () => prisma.withoutScope();
  const registry = new ImportTargetRegistry();
  const members = new CrmSegmentMembersService(prisma, new CrmSegmentQueryService(prisma, {} as never));
  let store: { store_id: number; organization_id: number; user_id: number };
  let runner: ImportApplyRunner;
  let permissions: FixedPermissions;

  const inStore = <T>(fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated({ ...store, is_super_admin: false, is_owner: false, permissions: [] } as RequestContext, fn);

  const user = (name: string, organization_id: number) =>
    db().users.create({
      data: { organization_id, username: `${name}-${TAG}`, email: `${name}-${TAG}@harness.test`, first_name: name, last_name: 'U320', password: 'not-a-real-hash' },
    });

  async function createJob(rows: Record<string, unknown>[]): Promise<ImportApplyJobData> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const number = (await db().import_runs.count({ where: { store_id: store.store_id } })) + 1;
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number, status: 'queued', apply_job_id: JOB, confirmed_revision: 0 },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'segmento.csv', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const table = await db().import_tables.create({
      data: { ...tenant, run_id: run.id, source_id: source.id, table_key: 's1', target_key: 'crm_segment_members', movement: 'create', status: 'ready' },
    });
    await db().import_staging_rows.createMany({
      data: rows.map((data, i) => ({
        ...tenant,
        run_id: run.id,
        table_id: table.id,
        row_ref: `${source.id}:s1:${i + 1}`,
        row_number: i + 1,
        action: 'create',
        status: 'valid',
        data: data as object,
      })),
    });
    return {
      run_id: run.id,
      public_id: run.public_id,
      ...store,
      roles: [],
      permissions: [],
      request_id: `import-run-${run.public_id}`,
      kind: 'confirm',
      queued_attempts: 0,
      enqueued_at: new Date().toISOString(),
    } as ImportApplyJobData;
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    for (const sql of PARTIAL_INDEXES) await db().$executeRawUnsafe(sql);
    const org = await db().organizations.create({ data: { name: `Org ${TAG}`, slug: `org-${TAG}`, email: `org-${TAG}@harness.test` } });
    const created = await db().stores.create({ data: { organization_id: org.id, name: `Store ${TAG}`, slug: `store-${TAG}` } });
    store = { store_id: created.id, organization_id: org.id, user_id: (await user('owner', org.id)).id };
    new CrmSegmentsImportTargetsRegistrar(registry, prisma, members).onModuleInit();
    permissions = new FixedPermissions('all');
    runner = new ImportApplyRunner(
      new ImportApplyRepository(),
      new ImportApplyLockService(new FakeRedis() as any),
      registry,
      new PrismaImportApplyTransactions(prisma),
      permissions,
      new ManualSignals(),
      new SystemImportApplyClock(),
    );
  });

  beforeEach(() => {
    permissions.granted = 'all';
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('50 identifiers → 35 items, 5 errors, 10 left as they were; the undo removes only those 35; without the permission, nothing', async () => {
    const people: Awaited<ReturnType<typeof user>>[] = [];
    for (let i = 0; i < 45; i++) people.push(await user(`c${i}`, store.organization_id));
    await db().store_users.createMany({ data: people.map((p) => ({ store_id: store.store_id, user_id: p.id })) });
    // The count of a segment only sees people with the customer role.
    const role = await db().roles.create({ data: { name: 'customer', organization_id: store.organization_id } });
    await db().user_roles.createMany({ data: people.map((p) => ({ user_id: p.id, role_id: role.id })) });
    const vip = await db().crm_segments.create({
      data: { store_id: store.store_id, name: 'VIP', filter: { op: 'and', rules: [] }, is_dynamic: false },
    });
    const first = people.slice(0, 10).map((p) => p.id);
    await inStore(() => members.addMany(vip.id, first));
    const rows = [...people.map((p) => p.email as string), ...Array.from({ length: 5 }, (_, i) => `nadie${i}-${TAG}@harness.test`)].map(
      (email) => ({ email, segment: 'VIP' }),
    );
    const memberIds = async () =>
      (await db().crm_segment_members.findMany({ where: { segment_id: vip.id }, orderBy: { customer_id: 'asc' } })).map((m) => m.customer_id);

    permissions.granted = ['store:customers:create'];
    const denied = await createJob(rows);
    await inStore(() => runner.execute(denied, JOB));
    expect(await memberIds()).toEqual(first);

    permissions.granted = ['store:crm_segments:manage'];
    const job = await createJob(rows);
    await inStore(() => runner.execute(job, JOB));

    const run = await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } });
    expect(run.status).toBe('completed');
    const items = await db().import_run_items.findMany({ where: { run_id: job.run_id }, orderBy: { id: 'asc' } });
    expect(items).toHaveLength(35);
    expect(items.every((i) => i.entity === 'crm_segment_members' && i.action === 'created')).toBe(true);
    expect(await db().import_run_effects.count({ where: { run_id: job.run_id, ref_table: 'crm_segments', ref_id: vip.id } })).toBe(35);
    const errors = await db().import_staging_rows.findMany({ where: { run_id: job.run_id, status: 'error' } });
    expect(errors).toHaveLength(5);
    expect(JSON.stringify(errors[0].errors)).toContain('No es cliente de esta tienda');
    expect(await memberIds()).toHaveLength(45);
    // The count of the segment list is the real one (real rule evaluation).
    expect((await db().crm_segments.findUniqueOrThrow({ where: { id: vip.id } })).last_count).toBe(45);

    // One member leaves by hand before the undo; the undo is one Serializable transaction per item.
    const gone = items[0].entity_id as number;
    await inStore(() => members.removeMany(vip.id, [gone]));
    const reasons: (string | undefined)[] = [];
    for (const row of items) {
      const item = { ...row, id: Number(row.id), table_id: String(row.table_id), applied_at: row.applied_at.toISOString() } as unknown as ImportRunItem;
      const [outcome] = await inStore(() =>
        db().$transaction(
          (tx) => (registry.require('crm_segment_members') as ImportTargetHandler).revert([item], [], { tx, revert_public_id: job.public_id, now: new Date() } as never),
          { isolationLevel: 'Serializable' },
        ),
      );
      expect(outcome.status).toBe('reverted');
      reasons.push(outcome.reason);
    }
    expect(reasons.filter((r) => r === 'already_reverted')).toHaveLength(1);
    expect(await memberIds()).toEqual(first);
  });
});

/* eslint-disable @typescript-eslint/no-explicit-any */
jest.mock('bullmq', () => jest.requireActual('../../apply/import-apply.fakes-spec').bullmqDouble());

import * as fs from 'fs';
import * as path from 'path';
import type { TestingModule } from '@nestjs/testing';
import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { CrmSegmentMembersService } from '../../../customers/crm/segments/crm-segment-members.service';
import { CrmSegmentQueryService } from '../../../customers/crm/segments/crm-segment-query.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { bulkImportApp } from '../../apply/import-apply.module.fakes-spec';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import { ImportSourceArchiveService } from '../../archive/import-source-archive.service';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { ImportApplyLauncher } from '../../staging/import-apply-launcher';
import { ImportRunLifecycleService } from '../../staging/import-run-lifecycle.service';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportStagingValidationService } from '../../staging/import-staging-validation.service';
import { ImportStagingService } from '../../staging/import-staging.service';
import { CrmSegmentsImportTargetsRegistrar } from './crm-segments-import-targets.registrar';

/**
 * u3-20 · la tarjeta de segmento por el flujo real: Revisar la crea, la
 * persona responde, se revalida, se carga (odd/tasks/importador-universal.md
 * §2.3 M12; R7, D11).
 *
 * Como encargado de mercadeo de una tienda con varios segmentos, quiero subir
 * una lista que solo trae los correos (o la foto de una lista de documentos)
 * y elegir en Revisar a qué segmento entran, sin editar el archivo.
 *
 * The real staging, view, confirm, runner and writer over a disposable
 * Postgres. Doubles: Redis, queues, permissions of the job and the copy of
 * the original file. The rows are what a reader leaves (`raw.cells`).
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/crm-segments/crm-segment-members.review.postgres.spec.ts
 */

interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}

const JOB = 'import-apply-u320-review';
const PERMISSIONS = ['store:imports:use', 'store:crm_segments:manage'];
/** Partial indexes (arbiters of the items merge) live only in the migration SQL. */
const PARTIAL_INDEXES: string[] =
  fs
    .readFileSync(path.resolve(__dirname, '../../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'), 'utf8')
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

const TAG = `${process.pid}${Date.now().toString(36)}`;
let sequence = 0;
const uid = (): string => `${TAG}${++sequence}`;

describeDestructiveE2E('u3-20 · the segment card through the real review (Postgres)', () => {
  jest.setTimeout(120_000);
  // As the parent leaves it when the phase of the target opens; the rest, as today.
  useImportScope({}, ['crm_segment_members']);

  let app: TestingModule;
  let prisma: StorePrismaService;
  let validation: ImportStagingValidationService;
  let staging: ImportStagingService;
  let view: ImportRunViewService;
  let lifecycle: ImportRunLifecycleService;
  let runner: ImportApplyRunner;

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>): Promise<T> =>
    RequestContextService.runIsolated({ ...store, is_super_admin: false, is_owner: true, roles: ['owner'], permissions: PERMISSIONS } as any, fn);

  const user = (organization_id: number, data: Record<string, unknown> = {}) => {
    const tag = uid();
    return db().users.create({
      data: { organization_id, username: `u-${tag}`, email: `u-${tag}@harness.test`, first_name: 'Ana', last_name: 'U320', password: 'not-a-real-hash', ...data },
    });
  };
  async function createStore(): Promise<SpecStore> {
    const tag = uid().toLowerCase();
    const org = await db().organizations.create({ data: { name: `Org ${tag}`, slug: `org-${tag}`, email: `org-${tag}@harness.test` } });
    const store = await db().stores.create({ data: { organization_id: org.id, name: `Store ${tag}`, slug: `store-${tag}` } });
    const owner = await user(org.id);
    await db().store_users.create({ data: { store_id: store.id, user_id: owner.id } });
    return { organization_id: org.id, store_id: store.id, user_id: owner.id };
  }
  async function customers(store: SpecStore, count: number): Promise<{ id: number; email: string; document_number: string }[]> {
    const out: { id: number; email: string; document_number: string }[] = [];
    for (let i = 0; i < count; i++) {
      const person = await user(store.organization_id, { document_number: `7${Date.now() % 10_000_000}${++sequence}` });
      await db().store_users.create({ data: { store_id: store.store_id, user_id: person.id } });
      out.push(person);
    }
    return out;
  }
  const segment = (store: SpecStore, name: string) =>
    db().crm_segments.create({ data: { store_id: store.store_id, name, filter: { op: 'and', rules: [] }, is_dynamic: false } });

  /** The list read and validated, as «Revisar» shows it. */
  async function review(store: SpecStore, fields: string[], rows: string[][], format_class = 'sheet') {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({ data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'ready' } });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'lista', format_class, sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const table = await db().import_tables.create({
      data: {
        ...tenant,
        run_id: run.id,
        source_id: source.id,
        table_key: 's1',
        locator: 'Hoja 1',
        target_key: 'crm_segment_members',
        movement: 'create',
        status: 'ready',
        layout: 'grid',
        row_ledger: { first_row: 2, last_row: rows.length + 1, discarded: [] },
        column_map: fields.map((field, column_index) => ({ column_index, header: field, field })),
      },
    });
    await db().import_staging_rows.createMany({
      data: rows.map((cells, i) => ({
        ...tenant,
        run_id: run.id,
        table_id: table.id,
        row_ref: `${source.id}:s1:${i + 2}`,
        row_number: i + 2,
        group_key: `${source.id}:s1:${i + 2}`,
        action: 'create',
        status: 'valid',
        data: {},
        raw: { cells },
      })),
    });
    await inStore(store, () => validation.revalidateTable(run, table.id));
    return { id: run.id as number, public_id: run.public_id as string, table_id: table.id as bigint };
  }
  type Run = Awaited<ReturnType<typeof review>>;

  const current = (run: Run) => db().import_runs.findUniqueOrThrow({ where: { id: run.id } });
  const rowsOf = (run: Run): Promise<any[]> => db().import_staging_rows.findMany({ where: { run_id: run.id }, orderBy: { id: 'asc' } });
  const outcome = async (run: Run) => (await rowsOf(run)).map((r) => [r.action, ...(r.errors as any[]).map((e) => e.code)]);
  const card = async (store: SpecStore, run: Run) =>
    (await inStore(store, async () => view.decisionsOf(await current(run)))).decisions.find((d) => d.kind === 'segment');
  const choose = async (store: SpecStore, run: Run, value: string) => {
    const open = await card(store, run);
    const { revision } = await current(run);
    return inStore(store, () => staging.decide(run.public_id, BigInt(open!.id), { revision, value }));
  };
  const canConfirm = async (store: SpecStore, run: Run) => (await inStore(store, async () => view.view(await current(run)))).can_confirm;
  const membersOf = async (segment_id: number): Promise<number[]> =>
    (await db().crm_segment_members.findMany({ where: { segment_id }, orderBy: { customer_id: 'asc' } })).map((m: any) => m.customer_id);

  beforeAll(async () => {
    assertDisposableDatabase();
    ({ app } = await bulkImportApp());
    prisma = app.get(StorePrismaService, { strict: false });
    validation = app.get(ImportStagingValidationService, { strict: false });
    staging = app.get(ImportStagingService, { strict: false });
    view = app.get(ImportRunViewService, { strict: false });
    lifecycle = app.get(ImportRunLifecycleService, { strict: false });
    const registry = app.get(ImportTargetRegistry, { strict: false });
    // The module does not mount the target before its phase: here it is registered by hand.
    const members = new CrmSegmentMembersService(prisma, new CrmSegmentQueryService(prisma, {} as never));
    new CrmSegmentsImportTargetsRegistrar(registry, prisma, members).onModuleInit();
    for (const sql of PARTIAL_INDEXES) await db().$executeRawUnsafe(sql);
    jest.spyOn(app.get(ImportSourceArchiveService, { strict: false }), 'secure').mockResolvedValue([]);
    jest.spyOn(app.get(ImportApplyLauncher, { strict: false }), 'launch').mockResolvedValue(undefined as never);
    runner = new ImportApplyRunner(
      new ImportApplyRepository(),
      new ImportApplyLockService(new FakeRedis() as any),
      registry,
      new PrismaImportApplyTransactions(prisma),
      new FixedPermissions('all'),
      new ManualSignals(),
      new SystemImportApplyClock(),
    );
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await prisma?.$disconnect();
    await app?.close();
  });

  it.each(['sheet', 'image'])('a list (%s) without «Segmento» in a store with several: asks, revalidates with the answer and loads there', async (format) => {
    const [a, b] = [await createStore(), await createStore()];
    const [vip, may, foreign] = [await segment(a, 'VIP'), await segment(a, 'Mayoristas'), await segment(b, 'Solo B')];
    const people = await customers(a, 3);
    await db().crm_segment_members.create({ data: { store_id: a.store_id, segment_id: may.id, customer_id: people[0].id } });
    const rows = [...people.map((p) => [p.document_number]), ['999999999999']];
    const run = await review(a, ['document'], rows, format);

    expect(await card(a, run)).toMatchObject({
      table_id: String(run.table_id),
      status: 'open',
      impact: 'low',
      options: [{ value: String(vip.id), label: 'VIP' }, { value: String(may.id), label: 'Mayoristas' }],
    });
    expect((await outcome(run)).slice(0, 3)).toEqual(Array(3).fill(['error', 'decision_required']));
    expect(await canConfirm(a, run)).toBe(false);
    await expect(choose(a, run, String(foreign.id))).rejects.toThrow();

    await choose(a, run, String(may.id));
    expect(await card(a, run)).toMatchObject({ status: 'resolved', chosen: String(may.id) });
    expect(await outcome(run)).toEqual([['skip', 'already_member'], ['create'], ['create'], ['error', 'not_found']]);
    expect(await canConfirm(a, run)).toBe(true);

    const { revision } = await current(run);
    await inStore(a, () => lifecycle.confirm(run.public_id, { revision }));
    await db().import_runs.update({ where: { id: run.id }, data: { apply_job_id: JOB } });
    const job: any = {
      run_id: run.id,
      public_id: run.public_id,
      ...a,
      roles: ['owner'],
      permissions: PERMISSIONS,
      request_id: `import-run-${run.public_id}`,
      kind: 'confirm',
      queued_attempts: 0,
      enqueued_at: new Date().toISOString(),
    };
    expect(await inStore(a, () => runner.execute(job, JOB))).toBe('completed');
    expect(await membersOf(may.id)).toEqual(people.map((p) => p.id).sort((x, y) => x - y));
    expect(await membersOf(vip.id)).toEqual([]);
    expect(await db().import_run_items.count({ where: { run_id: run.id } })).toBe(2);
  });

  it('nothing to ask: every row says its segment, or the store has only one', async () => {
    const a = await createStore();
    await segment(a, 'VIP');
    const [ana, eva] = await customers(a, 2);
    const single = await review(a, ['email'], [[ana.email]]);
    expect(await outcome(single)).toEqual([['create', 'only_segment']]);
    expect(await card(a, single)).toBeUndefined();

    await segment(a, 'Mayoristas');
    const named = await review(a, ['email', 'segment'], [[ana.email, 'VIP'], [eva.email, 'mayoristas'], ['', '']]);
    expect(await card(a, named)).toBeUndefined();
    expect(await outcome(named)).toEqual([['create'], ['create'], ['error', 'required', 'decision_required']]);
  });

  it('writing the segment in the only row without it closes the card; a chosen segment that is deleted is asked again', async () => {
    const a = await createStore();
    const [vip, may] = [await segment(a, 'VIP'), await segment(a, 'Mayoristas'), await segment(a, 'Regulares')];
    const [ana, eva] = await customers(a, 2);
    const run = await review(a, ['email', 'segment'], [[ana.email, 'VIP'], [eva.email, '']]);
    expect(await card(a, run)).toMatchObject({ status: 'open' });
    await choose(a, run, String(may.id));
    expect(await outcome(run)).toEqual([['create'], ['create']]);

    await db().crm_segments.delete({ where: { id: may.id } });
    await inStore(a, async () => validation.revalidateTable(await current(run), run.table_id));
    expect(await card(a, run)).toMatchObject({ status: 'open', chosen: null });
    expect(await outcome(run)).toEqual([['create'], ['error', 'decision_required']]);

    const [, second] = await rowsOf(run);
    const { revision } = await current(run);
    await inStore(a, () =>
      staging.editRow(run.public_id, run.table_id, second.row_ref, { revision, row_version: second.row_version, cells: { '1': vip.name } } as never),
    );
    expect(await card(a, run)).toBeUndefined();
    expect(await outcome(run)).toEqual([['create'], ['create']]);
    expect(await canConfirm(a, run)).toBe(true);
  });

  it('two rows of one customer: excluding the first brings the second back instead of losing it', async () => {
    const a = await createStore();
    await segment(a, 'VIP');
    const [ana] = await customers(a, 1);
    const run = await review(a, ['identifier', 'segment'], [[ana.email, 'VIP'], [ana.document_number, 'VIP']]);
    expect(await outcome(run)).toEqual([['create'], ['skip', 'duplicate_in_file']]);
    const [first] = await rowsOf(run);
    const { revision } = await current(run);
    await inStore(a, () => staging.setRowExcluded(run.public_id, run.table_id, first.row_ref, revision, true));
    const [excluded, second] = await rowsOf(run);
    expect([excluded.status, second.action, second.status]).toEqual(['excluded', 'create', 'valid']);
  });
});

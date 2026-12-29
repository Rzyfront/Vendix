/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs';
import * as path from 'path';
import { BadRequestException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { RequestContextService, type RequestContext } from '@common/context/request-context.service';
import { addDaysToDateString } from '@common/utils/schedule-window.util';
import { localDateString } from '@common/utils/store-timezone.util';
import { BookingRemindersJob } from '../../../../../jobs/booking-reminders.job';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { AvailabilityService } from '../../../reservations/availability.service';
import { BusinessHoursService } from '../../../reservations/business-hours/business-hours.service';
import { ProvidersService } from '../../../reservations/providers/providers.service';
import { ReservationsService } from '../../../reservations/reservations.service';
import { FakeRedis, FixedPermissions, ManualSignals } from '../../apply/import-apply.fakes-spec';
import { ImportApplyLockService } from '../../apply/import-apply-lock.service';
import { PrismaImportApplyTransactions, SystemImportApplyClock } from '../../apply/import-apply.providers';
import { ImportApplyRepository, type ImportApplyDb } from '../../apply/import-apply.repository';
import { ImportApplyRunner } from '../../apply/import-apply.runner';
import type { ImportApplyJobData } from '../../apply/import-apply.types';
import type { ImportTransactionOptions } from '../../contracts/import-decisions';
import { useImportScope } from '../../contracts/testing/import-scope.testing';
import { ImportTargetRegistry } from '../../registry/import-target-registry';
import { PrismaImportRevertInterruptedPages } from '../../revert/import-revert-interrupted';
import { ImportRevertRunner } from '../../revert/import-revert.runner';
import {
  ImportRevertEngine,
  ImportRevertQueuePort,
  ImportRevertService,
  PrismaImportRevertStore,
  PrismaImportRevertTransactions,
  type ImportRevertJobData,
} from '../../revert/import-revert.service';
import { ImportRunTransitionHooks } from '../../runs/import-run-hooks';
import { importDecisionKey } from '../../staging/staging.types';
import { BookingsImportTargetsRegistrar } from './bookings-import-targets.registrar';
import { QUIET_LOAD_NOTICE } from './bookings-opening.import-target';

/**
 * u6-11 · reservas futuras por el runner real (odd/tasks/importador-universal.md
 * §18.3).
 *
 * Como dueño de un salón que llega a Vendix con la agenda llena, quiero cargar
 * mis citas futuras para atenderlas aquí, sin que a mis clientes les llegue un
 * mensaje ese día ni queden dos citas a la misma hora con la misma persona.
 *
 * Pasos en pantalla: Importador → subir el archivo de citas → responder qué
 * servicio es el que no coincide → «Cargar» → Reservas muestra las 40 citas.
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…/vendix_e2e \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath \
 *     src/domains/store/imports/adapters/bookings/bookings-opening.runner.postgres.spec.ts
 */

const JOB = 'import-apply-u611-l1';
const KEY = 'bookings_opening';
const BOGOTA = 'America/Bogota';
const PERMISSIONS = ['store:imports:revert', 'store:reservations:create', 'store:reservations:update', 'store:reservations:read'];
/** Partial indexes live only in the migrations (`db push` does not create them). */
const INDEXES: string[] =
  fs.readFileSync(path.resolve(__dirname, '../../../../../../prisma/migrations/20270315090000_import_gateway_tables_v2/migration.sql'), 'utf8')
    .match(/CREATE (?:UNIQUE )?INDEX IF NOT EXISTS "import_[^"]+"[^;]*WHERE[^;]*;/g) ?? [];

type Row = Record<string, unknown>;
interface SpecStore {
  organization_id: number;
  store_id: number;
  user_id: number;
}

class MemoryQueue extends ImportRevertQueuePort {
  readonly jobs: { data: ImportRevertJobData; id: string }[] = [];
  async enqueue(data: ImportRevertJobData, id: string): Promise<void> {
    this.jobs.push({ data, id });
  }
}

/** The worker dies with the page written and its transaction not committed. */
class DyingTransactions extends PrismaImportApplyTransactions {
  written = false;
  private dead = false;

  override base(): ImportApplyDb {
    if (this.dead) throw new Error('worker killed');
    return super.base();
  }

  override run<T>(fn: (tx: ImportApplyDb) => Promise<T>, options: ImportTransactionOptions): Promise<T> {
    if (this.dead) throw new Error('worker killed');
    return super.run(async (tx) => {
      const out = await fn(tx);
      if (this.written) {
        this.dead = true;
        throw new Error('worker killed');
      }
      return out;
    }, options);
  }
}

describeDestructiveE2E('u6-11 · reservas futuras por el runner real (Postgres)', () => {
  jest.setTimeout(180_000);
  useImportScope();

  const tag = `${process.pid}${Date.now().toString(36)}`;
  let sequence = 0;
  let module: TestingModule;
  let prisma: StorePrismaService;
  let registry: ImportTargetRegistry;
  let reservations: ReservationsService;
  let reverts: ImportRevertService;
  let revertRunner: ImportRevertRunner;
  const queue = new MemoryQueue();
  const events = { emit: jest.fn(() => true), emitAsync: jest.fn(async () => []) };

  const db = () => prisma.withoutScope() as any;
  const inStore = <T>(store: SpecStore, fn: () => Promise<T>, extra: Partial<RequestContext> = {}): Promise<T> =>
    RequestContextService.runIsolated(
      { ...store, app_type: 'STORE_ADMIN', is_super_admin: false, is_owner: false, roles: [], permissions: PERMISSIONS, ...extra } as unknown as RequestContext,
      fn,
    );
  /** The day `n` days after today, for the store. */
  const day = (n: number, timezone = BOGOTA) => addDaysToDateString(localDateString(new Date(), timezone), n);

  async function createStore(timezone = BOGOTA): Promise<SpecStore> {
    const slug = `u611-${tag}-${++sequence}`;
    const { id: organization_id } = await db().organizations.create({ data: { name: slug, slug, email: `${slug}@harness.test` } });
    const store = await db().stores.create({ data: { organization_id, name: slug, slug: `s-${slug}`, timezone } });
    const user = await db().users.create({
      data: { organization_id, username: slug, email: `u-${slug}@harness.test`, first_name: 'Dueña', last_name: 'A', password: 'not-a-real-hash' },
    });
    return { organization_id, store_id: store.id, user_id: user.id };
  }
  async function customerOf(store: SpecStore, first_name = 'Juan'): Promise<{ id: number; document_number: string }> {
    const n = ++sequence;
    const role = (await db().roles.findFirst({ where: { name: 'customer', organization_id: null } })) ?? (await db().roles.create({ data: { name: 'customer', is_system_role: true } }));
    const customer = await db().users.create({
      data: {
        organization_id: store.organization_id, username: `c-${tag}-${n}`, email: `c-${tag}-${n}@harness.test`, first_name, last_name: `Pérez ${n}`, password: 'not-a-real-hash',
        document_number: `52${String(n).padStart(6, '0')}`, user_roles: { create: { role_id: role.id } },
      },
    });
    await db().store_users.create({ data: { store_id: store.store_id, user_id: customer.id } });
    return customer;
  }
  const serviceOf = (store: SpecStore, name = 'Corte', extra: object = {}): Promise<{ id: number }> =>
    db().products.create({
      data: {
        store_id: store.store_id, name, slug: `${name.toLowerCase()}-${++sequence}`, base_price: 30_000, product_type: 'service', state: 'active',
        requires_booking: true, service_duration_minutes: 60, ...extra,
      },
    });
  const providerOf = (store: SpecStore, display_name: string, services: { id: number }[], extra: object = {}): Promise<{ id: number }> =>
    db().service_providers.create({
      data: { store_id: store.store_id, display_name, services: { create: services.map((s) => ({ product_id: s.id })) }, ...extra },
    });
  async function ready(timezone?: string) {
    const store = await createStore(timezone);
    const corte = await serviceOf(store);
    const ana = await providerOf(store, 'Ana Ruiz', [corte]);
    const juan = await customerOf(store);
    /** One booking of Juan with Ana. */
    const cita = (extra: Row = {}): Row => ({ date: day(5), time: '10:00', service: 'Corte', provider: 'Ana Ruiz', customer_document: juan.document_number, ...extra });
    return { store, corte, ana, juan, cita };
  }
  /** A published Flujo: every `booking.created` that reaches the outbox would start it. */
  async function publishFlow(store: SpecStore): Promise<void> {
    const definition = await db().workflow_definitions.create({
      data: { organization_id: store.organization_id, store_id: store.store_id, key: 'u611', name: 'Avisar', status: 'active', created_by_user_id: store.user_id },
    });
    const version = await db().workflow_versions.create({
      data: { store_id: store.store_id, definition_id: definition.id, version: 1, schema_version: '1', definition: {}, definition_hash: 'a'.repeat(64), published_by_user_id: store.user_id },
    });
    await db().workflow_definitions.update({ where: { id: definition.id }, data: { published_version_id: version.id } });
  }

  /** A confirmed run with its table, as «Cargar» leaves it. */
  async function createRun(store: SpecStore, rows: Row[]): Promise<ImportApplyJobData> {
    const tenant = { store_id: store.store_id, organization_id: store.organization_id };
    const run = await db().import_runs.create({
      data: { ...tenant, user_id: store.user_id, number: ++sequence, status: 'queued', apply_job_id: JOB, confirmed_revision: 0, confirmed_at: new Date() },
    });
    const source = await db().import_sources.create({
      data: { ...tenant, run_id: run.id, file_name: 'citas.xlsx', sha256: 'a'.repeat(64), size_bytes: 1, storage_status: 'stored' },
    });
    const table = await db().import_tables.create({
      data: { ...tenant, run_id: run.id, source_id: source.id, table_key: 's1', target_key: KEY, movement: 'create', status: 'ready', row_ledger: { first_row: 1, last_row: rows.length } },
    });
    await db().import_staging_rows.createMany({
      data: rows.map((data, i) => ({
        ...tenant, run_id: run.id, table_id: table.id, row_ref: `${source.id}:s1:${i + 1}`, row_number: i + 1, action: 'create', status: 'valid', data: data as Prisma.InputJsonValue,
      })),
    });
    return {
      run_id: run.id, public_id: run.public_id, ...tenant, user_id: store.user_id, roles: [], permissions: PERMISSIONS,
      request_id: `import-run-${run.public_id}`, kind: 'confirm', queued_attempts: 0, enqueued_at: new Date().toISOString(),
    } as ImportApplyJobData;
  }

  /** «Revisar»: cards, notices and the outcome of every row, written as the preview leaves them. */
  async function review(store: SpecStore, job: ImportApplyJobData, choose?: (card: any) => string) {
    const handler = registry.require(KEY) as any;
    const table = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
    const scopeNow = async () => ({
      table_id: String(table.id), pass: new Map(), decisions: await new ImportApplyRepository().tableDecisions(db(), store.store_id, job.run_id, table.id),
    });
    const cards: any[] = await inStore(store, async () => handler.decisionCards(await scopeNow()));
    for (const card of choose ? cards : []) {
      await db().import_decisions.create({
        data: {
          store_id: job.store_id, organization_id: job.organization_id, run_id: job.run_id, table_id: table.id, kind: card.kind, impact: card.impact,
          chosen: { value: choose!(card) }, chosen_by: 'user', status: 'resolved', suggested: { value: null, column: card.column, details: card.details, subject: null },
        },
      });
    }
    const scope = await scopeNow();
    const rows = (await db().import_staging_rows.findMany({ where: { table_id: table.id }, orderBy: { row_number: 'asc' } })).map((r: any) => ({ ...r, id: Number(r.id), table_id: String(r.table_id) }));
    const checked: any[] = await inStore(store, () => handler.validateRows(rows, scope));
    for (const { row_id, action, status, issues } of checked) await db().import_staging_rows.update({ where: { id: BigInt(row_id) }, data: { action, status, errors: issues } });
    const notices: any[] = await inStore(store, () => handler.tableNotices(scope));
    return { cards, notices: notices.map((n) => n.params.message as string), rows: checked.map((r) => [r.action, ...r.issues.map((i: any) => i.code)]) };
  }
  const execute = (store: SpecStore, job: ImportApplyJobData, tx = new PrismaImportApplyTransactions(prisma)) =>
    inStore(store, () =>
      new ImportApplyRunner(
        new ImportApplyRepository(), new ImportApplyLockService(new FakeRedis() as never), registry, tx, new FixedPermissions('all'), new ManualSignals(), new SystemImportApplyClock(),
      ).execute(job, JOB),
    );
  async function load(store: SpecStore, rows: Row[], choose?: (card: any) => string) {
    const job = await createRun(store, rows);
    const seen = await review(store, job, choose);
    await execute(store, job);
    return { job, seen };
  }
  const undo = async (store: SpecStore, job: ImportApplyJobData) => {
    await inStore(store, () => reverts.start(job.public_id, { scope: 'all' }), { is_super_admin: true });
    const { data, id } = queue.jobs[queue.jobs.length - 1];
    return inStore(store, () => revertRunner.execute(data, id), { is_super_admin: true });
  };

  const bookingsOf = (store: SpecStore, where: object = {}): Promise<any[]> => db().bookings.findMany({ where: { store_id: store.store_id, ...where }, orderBy: { id: 'asc' } });
  const messagesOf = async (job: { run_id: number }): Promise<string[][]> =>
    (await db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { row_number: 'asc' } })).map((r: any) => (r.errors ?? []).map((e: any) => e.message));
  const itemsOf = (job: { run_id: number }): Promise<any[]> =>
    db().import_run_items.findMany({ where: { run_id: job.run_id }, select: { entity: true, entity_id: true, action: true, revert_status: true, revert_reason: true }, orderBy: { id: 'asc' } });
  const statusOf = async (job: { run_id: number }) => (await db().import_runs.findUniqueOrThrow({ where: { id: job.run_id } })).status;
  const emitted = () => (events.emit.mock.calls as unknown as [string, any][]).map(([name]) => name);
  /** Everything that could reach a customer, or start a Flujo. */
  const heard = async (store: SpecStore) => ({
    events: emitted(),
    flows: await db().workflow_outbox.count({ where: { store_id: store.store_id } }),
    notifications: await db().notifications.count({ where: { store_id: store.store_id } }),
    orders: await db().orders.count({ where: { store_id: store.store_id } }),
  });
  const SILENCE = { events: [], flows: 0, notifications: 0, orders: 0 };

  /** Runs the reminders job every five minutes between two instants, as its cron does. */
  async function reminders(store: SpecStore, from: number, to: number): Promise<any[]> {
    events.emit.mockClear();
    const job = new BookingRemindersJob(module.get(GlobalPrismaService), events as never);
    try {
      for (let at = from; at < to; at += 5 * 60_000) {
        jest.useFakeTimers({ now: at, doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'hrtime', 'performance', 'queueMicrotask'] });
        await job.handleBookingReminders();
      }
    } finally {
      jest.useRealTimers();
    }
    return (events.emit.mock.calls as unknown as [string, any][]).filter(([name, payload]) => name === 'booking.reminder' && payload.store_id === store.store_id).map(([, payload]) => payload);
  }

  beforeAll(async () => {
    assertDisposableDatabase();
    const revertStore = new PrismaImportRevertStore();
    const clock = new SystemImportApplyClock();
    let engine!: ImportRevertEngine;
    let revertTx!: PrismaImportRevertTransactions;
    module = await Test.createTestingModule({
      providers: [
        StorePrismaService, GlobalPrismaService, BusinessHoursService, ProvidersService, AvailabilityService, ReservationsService,
        ImportTargetRegistry, BookingsImportTargetsRegistrar,
        { provide: EventEmitter2, useValue: events },
        { provide: ImportRunTransitionHooks, useValue: { afterMove: async () => undefined } },
        {
          provide: ImportRevertService,
          inject: [StorePrismaService, ImportTargetRegistry],
          useFactory: (db_: StorePrismaService, targets: ImportTargetRegistry) => {
            revertTx = new PrismaImportRevertTransactions(db_);
            engine = new ImportRevertEngine(targets, revertStore, revertTx, clock);
            return new ImportRevertService(
              engine, revertStore, revertTx, queue, clock, { notify: async () => [] } as any, new PrismaImportRevertInterruptedPages(new ImportApplyRepository(), targets),
            );
          },
        },
      ],
    })
      // No station here: the deposits only hear that there is none to announce.
      .useMocker((token) => (typeof token === 'function' && token.name === 'ReservationDepositsService' ? { announceDeposit: () => undefined } : {}))
      .compile();
    await module.init();
    prisma = module.get(StorePrismaService);
    registry = module.get(ImportTargetRegistry);
    reservations = module.get(ReservationsService);
    reverts = module.get(ImportRevertService);
    for (const sql of INDEXES) await db().$executeRawUnsafe(sql);
    revertRunner = new ImportRevertRunner(
      engine, revertStore, revertTx, new ImportApplyLockService(new FakeRedis() as never), new FixedPermissions('all'), new ManualSignals(), clock,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    events.emit.mockClear();
  });

  afterAll(async () => {
    await prisma?.$disconnect();
    await module?.close();
  });

  // ── Aceptación ───────────────────────────────────────────────────────────

  it('40 citas futuras quedan en la agenda y ningún cliente recibe mensajes el día de la carga; mañana sí salen los recordatorios', async () => {
    const { store, corte, ana } = await ready();
    await publishFlow(store);
    const customers: { id: number; document_number: string }[] = [];
    for (let i = 0; i < 40; i += 1) customers.push(await customerOf(store, `Cliente${i}`));
    // Eight a day, from tomorrow: the ones of tomorrow are the ones a reminder of today could reach.
    const rows = customers.map((c, i) => ({ date: day(1 + Math.floor(i / 8)), time: `${8 + (i % 8)}:00`, service: 'Corte', provider: 'Ana Ruiz', customer_document: c.document_number }));
    const { job, seen } = await load(store, rows);

    expect(seen.rows).toEqual(rows.map(() => ['create']));
    expect(seen.notices).toEqual([QUIET_LOAD_NOTICE]);
    expect(await statusOf(job)).toBe('completed');
    const agenda = await bookingsOf(store);
    expect(agenda.map((b) => [b.customer_id, b.product_id, b.provider_id, b.date.toISOString().slice(0, 10), b.start_time, b.end_time, b.status])).toEqual(
      rows.map((r, i) => [customers[i].id, corte.id, ana.id, r.date, `${String(8 + (i % 8)).padStart(2, '0')}:00`, `${String(9 + (i % 8)).padStart(2, '0')}:00`, 'confirmed']),
    );
    expect(await itemsOf(job)).toHaveLength(40);
    expect(await heard(store)).toEqual(SILENCE);

    // The job of the reminders, every five minutes until midnight in Bogotá: nothing.
    const midnight = new Date(`${day(1)}T05:00:00.000Z`).getTime();
    expect(await reminders(store, Date.now(), midnight)).toEqual([]);
    // From tomorrow, the usual ones.
    const later = await reminders(store, midnight, midnight + 24 * 3_600_000);
    expect(later.length).toBeGreaterThan(0);
    expect(later.every((r) => agenda.some((b) => b.id === r.booking_id))).toBe(true);
  });

  it('dos citas a la misma hora con la misma persona: entra una y la otra sale con su motivo', async () => {
    const { store, cita } = await ready();
    const marta = await customerOf(store, 'Marta');
    const { job, seen } = await load(store, [cita(), cita({ customer_document: marta.document_number, time: '10:30' })]);
    expect(seen.rows).toEqual([['create'], ['error', 'provider_busy']]);
    const [only, ...more] = await bookingsOf(store);
    expect(more).toEqual([]);
    expect((await itemsOf(job)).map((i) => i.entity_id)).toEqual([only.id]);
    const [entered, left] = await messagesOf(job);
    expect(entered).toEqual([]);
    expect(left).toEqual([expect.stringMatching(/^Ana Ruiz ya tiene una cita el .* de 10:00 a 11:00 \(la fila 1\)/)]);
  });

  // ── Avisos y Flujos ──────────────────────────────────────────────────────

  it('control: la misma cita creada en el panel sí avisa y sí dispara el Flujo', async () => {
    const { store, corte, ana, juan } = await ready();
    await publishFlow(store);
    await inStore(store, () => reservations.create({
      customer_id: juan.id, product_id: corte.id, provider_id: ana.id, date: day(5), start_time: '10:00', end_time: '11:00', skip_order_creation: true, skip_availability_check: true,
    }));
    expect(await heard(store)).toMatchObject({ events: ['booking.created'], flows: 1 });
    expect((await bookingsOf(store))[0].status).toBe('pending');
  });

  // ── Cruces ───────────────────────────────────────────────────────────────

  it('alguien tomó la hora después de revisar: la fila sale con su motivo y no hay doble reserva', async () => {
    const { store, corte, ana, cita } = await ready();
    const job = await createRun(store, [cita(), cita({ time: '15:00' })]);
    expect((await review(store, job)).rows).toEqual([['create'], ['create']]);
    const other = await customerOf(store, 'Otra');
    await inStore(store, () => reservations.create({ customer_id: other.id, product_id: corte.id, provider_id: ana.id, date: day(5), start_time: '10:30', end_time: '11:30', skip_order_creation: true, skip_availability_check: true }));
    await execute(store, job);
    expect((await bookingsOf(store)).map((b) => b.start_time)).toEqual(['10:30', '15:00']);
    expect((await messagesOf(job))[0]).toEqual([expect.stringMatching(/ya tiene una cita .* de 10:30 a 11:30 \(la reserva /)]);
  });

  it('el escritor es la última palabra: rechaza el cruce aunque la fila llegue como buena, también en un servicio sin profesional obligatorio', async () => {
    const { store, juan } = await ready();
    const libre = await serviceOf(store, 'Masaje', { booking_mode: 'free_booking' });
    const luis = await providerOf(store, 'Luis Mora', [libre]);
    const create = (start_time: string, end_time: string) => inStore(store, () => reservations.create(
      { customer_id: juan.id, product_id: libre.id, provider_id: luis.id, date: day(5), start_time, end_time, skip_order_creation: true, skip_availability_check: true },
      { source: 'import', notify: false, status: 'confirmed' },
    ));
    await create('10:00', '11:00');
    await expect(create('10:30', '11:30')).rejects.toMatchObject({ status: 409 });
    expect(await bookingsOf(store)).toHaveLength(1);
  });

  it('cargar otra vez el mismo archivo no repite ninguna cita', async () => {
    const { store, cita } = await ready();
    await load(store, [cita(), cita({ time: '12:00' })]);
    const { seen } = await load(store, [cita(), cita({ time: '12:00' })]);
    expect(seen.rows).toEqual([['skip', 'already_booked'], ['skip', 'already_booked']]);
    expect(await bookingsOf(store)).toHaveLength(2);
  });

  it('un rango en «Hora» deja la cita de 10:00 a 11:00, no a la hora en que termina', async () => {
    const { store, cita } = await ready();
    const { seen } = await load(store, [cita({ time: '10:00 a. m. - 11:00 a. m.' }), cita({ time: '2:00 - 3:00 pm' })]);
    expect(seen.rows).toEqual([['create'], ['error', 'invalid_time']]);
    expect((await bookingsOf(store)).map((b) => [b.start_time, b.end_time])).toEqual([['10:00', '11:00']]);
  });

  it('de 11:00 a «1:00» es error de su fila, y las otras citas de ese día sí entran', async () => {
    const { store, cita } = await ready();
    const { job, seen } = await load(store, [cita({ time: '11:00', end_time: '1:00' }), cita({ time: '14:00' }), cita({ time: '16:00' }), cita({ time: '23:30', end_time: '00:30' })]);
    expect(seen.rows).toEqual([['error', 'invalid_time'], ['create'], ['create'], ['create']]);
    expect((await bookingsOf(store)).map((b) => [b.start_time, b.end_time])).toEqual([['14:00', '15:00'], ['16:00', '17:00'], ['23:30', '00:30']]);
    expect((await messagesOf(job))[0][0]).toContain('la cita duraría 14 h');
  });

  // ── Responsable ──────────────────────────────────────────────────────────

  /** Open every day, and Ana and Luis work the hours of the store. */
  async function salon() {
    const at = await ready();
    const week = Object.fromEntries(['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map((d) => [d, { open: '08:00', close: '18:00' }]));
    await db().store_settings.create({ data: { store_id: at.store.store_id, settings: { pos: { business_hours: week } } } });
    await db().products.update({ where: { id: at.corte.id }, data: { booking_mode: 'provider_required' } });
    await db().service_providers.updateMany({ where: { store_id: at.store.store_id }, data: { uses_store_hours: true } });
    const luis = await providerOf(at.store, 'Luis Mora', [at.corte], { uses_store_hours: true });
    return { ...at, luis };
  }

  it('sin responsable se asigna uno libre, sin quitarle la hora a la fila que sí lo nombra', async () => {
    const { store, ana, luis, cita } = await salon();
    const rosa = await customerOf(store, 'Rosa');
    const { job } = await load(store, [cita({ provider: null }), cita({ customer_document: rosa.document_number })]);
    expect(await messagesOf(job)).toEqual([[], []]);
    expect((await bookingsOf(store)).map((b) => [b.customer_id, b.provider_id]).sort((x, y) => x[1] - y[1])).toEqual([[rosa.id, ana.id], [expect.any(Number), luis.id]]);
  });

  it('también cuando la fila que lo nombra está en otra página', async () => {
    const { store, ana, luis, cita } = await salon();
    const rosa = await customerOf(store, 'Rosa');
    // One page is 25 rows: the ones between are of other days.
    const between = Array.from({ length: 24 }, (_, i) => cita({ date: day(6 + Math.floor(i / 8)), time: `${9 + (i % 8)}:00` }));
    const { job } = await load(store, [cita({ provider: null }), ...between, cita({ customer_document: rosa.document_number })]);
    expect((await messagesOf(job)).flat()).toEqual([]);
    const same = await bookingsOf(store, { date: new Date(`${day(5)}T00:00:00.000Z`) });
    expect(same.map((b) => [b.provider_id, b.customer_id === rosa.id])).toEqual([[luis.id, false], [ana.id, true]]);
  });

  it('con todos ocupados la fila dice por qué, y no entra sin responsable', async () => {
    const { store, cita } = await salon();
    const others = [await customerOf(store, 'Rosa'), await customerOf(store, 'Marta')].map((c) => c.document_number);
    const { job } = await load(store, [cita({ provider: null, advance: 20_000 }), cita({ customer_document: others[0] }), cita({ customer_document: others[1], provider: 'Luis Mora' })]);
    expect(await bookingsOf(store)).toHaveLength(2);
    const [left] = await messagesOf(job);
    expect(left[left.length - 1]).toMatch(/^Ningún profesional de «Corte» está libre el .* de 10:00 a 11:00.* Traía un anticipo de \$20\.000: cárgalo como «Saldos a favor»\.$/);
  });

  it('dos filas sin responsable toman a los dos libres, y la tercera dice que no queda nadie', async () => {
    const { store, cita } = await salon();
    const others = [await customerOf(store, 'Rosa'), await customerOf(store, 'Marta')].map((c) => c.document_number);
    const { job } = await load(store, [cita({ provider: null }), ...others.map((customer_document) => cita({ provider: null, customer_document }))]);
    expect(await bookingsOf(store)).toHaveLength(2);
    expect((await messagesOf(job))[2][0]).toMatch(/^Ningún profesional de «Corte» está libre/);
  });

  it('si la hora está fuera del horario, no dice que los profesionales están ocupados', async () => {
    const { store, cita } = await salon();
    const { job } = await load(store, [cita({ provider: null, time: '20:00' })]);
    expect(await bookingsOf(store)).toHaveLength(0);
    const [left] = await messagesOf(job);
    expect(left[left.length - 1]).toBe('El horario solicitado no está disponible. Elige otra hora. Si ya la acordaste con el cliente, escribe quién la atiende.');
  });

  it('si el escritor la rechaza por otra causa, la fila dice esa causa y no prueba con los demás', async () => {
    const { store, luis, cita } = await salon();
    const rosa = await customerOf(store, 'Rosa');
    // The row that names Ana is on the next page, so Luis is offered by name.
    const between = Array.from({ length: 24 }, (_, i) => cita({ date: day(6 + Math.floor(i / 8)), time: `${9 + (i % 8)}:00` }));
    const real = reservations.create.bind(reservations);
    const create = jest.spyOn(reservations, 'create').mockImplementation(((dto: any, options: any) =>
      dto.provider_id === luis.id ? Promise.reject(new BadRequestException('Este servicio dura 2 horas.')) : real(dto, options)) as any);
    const { job } = await load(store, [cita({ provider: null }), ...between, cita({ customer_document: rosa.document_number })]);
    expect(create.mock.calls.filter(([dto]) => dto.provider_id === luis.id)).toHaveLength(1);
    expect((await messagesOf(job))[0]).toEqual(['Este servicio dura 2 horas.']);
  });

  it('avisa si el responsable tiene ese día libre, por excepción o por su semana', async () => {
    const { store, ana, luis, cita } = await salon();
    await db().provider_exceptions.create({ data: { provider_id: ana.id, date: new Date(day(5)), is_unavailable: true } });
    await db().service_providers.update({ where: { id: luis.id }, data: { uses_store_hours: false } });
    const weekday = (n: number) => new Date(`${day(n)}T00:00:00.000Z`).getUTCDay();
    await db().provider_schedules.create({ data: { provider_id: luis.id, day_of_week: weekday(5), start_time: '08:00', end_time: '18:00' } });
    const { seen } = await load(store, [cita(), cita({ date: day(6) }), cita({ provider: 'Luis Mora', time: '12:00' }), cita({ provider: 'Luis Mora', date: day(6), time: '12:00' })]);
    expect(seen.rows).toEqual([['create', 'provider_day_off'], ['create'], ['create'], ['create', 'provider_day_off']]);
    expect(await bookingsOf(store)).toHaveLength(4);
  });

  it('una hora fuera del horario de la tienda entra con su responsable y un aviso', async () => {
    const { store, cita } = await salon();
    const { seen } = await load(store, [cita({ time: '2:30' })]);
    expect(seen.rows).toEqual([['create', 'booking_out_of_hours']]);
    expect(await bookingsOf(store)).toHaveLength(1);
  });

  it('un servicio con cupos recibe los que caben y el que sobra dice por qué', async () => {
    const { store } = await salon();
    await serviceOf(store, 'Yoga', { booking_mode: 'free_booking', booking_slot_capacity: 2 });
    const people = [await customerOf(store, 'Uno'), await customerOf(store, 'Dos'), await customerOf(store, 'Tres')];
    const { job } = await load(store, people.map((c) => ({ date: day(5), time: '10:00', service: 'Yoga', customer_document: c.document_number })));
    expect(await bookingsOf(store)).toHaveLength(2);
    expect((await messagesOf(job)).map((m) => m.length)).toEqual([0, 0, 1]);
  });

  // ── Servicio ─────────────────────────────────────────────────────────────

  it('servicio inexistente: pregunta cuál es y carga con el que se eligió; sin respuesta no entra', async () => {
    const { store, corte, cita } = await ready();
    const rows = [cita({ service: 'Corte dama' }), cita({ service: 'corte  DAMA', time: '12:00' })];
    const { job, seen } = await load(store, rows, (card) => card.options[0].value);
    expect(seen.cards).toHaveLength(1);
    expect(seen.cards[0]).toMatchObject({ kind: 'relation', impact: 'low', message: 'El servicio «Corte dama» no está en Vendix (2 citas). ¿Cuál es?' });
    expect(importDecisionKey(seen.cards[0].kind, seen.cards[0].column)).toBe('relation:service:corte dama');
    expect(seen.rows).toEqual([['create'], ['create']]);
    expect((await bookingsOf(store)).map((b) => b.product_id)).toEqual([corte.id, corte.id]);
    expect(await statusOf(job)).toBe('completed');

    const again = await createRun(store, [cita({ service: 'Uñas', time: '16:00' })]);
    expect((await review(store, again)).rows).toEqual([['error', 'service_missing']]);
  });

  it('un servicio y un cliente de esta misma importación: la cita entra con ellos cuando ya se cargaron', async () => {
    const { store } = await ready();
    const job = await createRun(store, [{ date: day(5), time: '10:00', service: 'Masaje', customer_name: 'Nora Gil' }, { date: day(5), time: '12:00', service: 'Piedras', customer_name: 'Nora Gil' }]);
    const tenant = { store_id: store.store_id, organization_id: store.organization_id, run_id: job.run_id };
    const source = await db().import_sources.findFirstOrThrow({ where: { run_id: job.run_id } });
    const sheet = async (key: string, target_key: string, rows: Row[]) => {
      const table = await db().import_tables.create({
        data: { ...tenant, source_id: source.id, table_key: key, target_key, movement: 'create', status: 'applied', row_ledger: { first_row: 1, last_row: rows.length } },
      });
      await db().import_staging_rows.createMany({
        data: rows.map((data, i) => ({ ...tenant, table_id: table.id, row_ref: `${source.id}:${key}:${i + 1}`, row_number: i + 1, action: 'create', status: 'valid', data })),
      });
    };
    const mine = await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } });
    await sheet('s2', 'services', [{ name: 'Masaje' }, { name: 'Piedras' }]);
    await sheet('s3', 'customers', [{ first_name: 'Nora', last_name: 'Gil' }]);
    const rows = (await db().import_staging_rows.findMany({ where: { table_id: mine.id }, orderBy: { id: 'asc' } })).map((r: any) => ({ ...r, id: Number(r.id), table_id: String(r.table_id) }));
    const checked: any[] = await inStore(store, () => (registry.require(KEY) as any).validateRows(rows, { table_id: String(mine.id), decisions: {}, pass: new Map() }));
    expect(checked.map((r) => [r.action, r.issues])).toEqual([['create', []], ['create', []]]);

    // Their sheets go first; «Piedras» failed in its own.
    const masaje = await serviceOf(store, 'Masaje');
    const nora = await customerOf(store, 'Nora');
    await db().users.update({ where: { id: nora.id }, data: { last_name: 'Gil' } });
    await execute(store, job);
    expect((await bookingsOf(store)).map((b) => [b.product_id, b.customer_id])).toEqual([[masaje.id, nora.id]]);
  });

  // ── Zona horaria ─────────────────────────────────────────────────────────

  it('Bogotá: a las 8 de la noche la cita de esta noche es futura, aunque en UTC ya sea mañana', async () => {
    const { store, cita } = await ready();
    const today = day(0);
    // 20:00 in Bogotá = 01:00 of the next day in UTC.
    jest.useFakeTimers({ now: new Date(`${addDaysToDateString(today, 1)}T01:00:00.000Z`), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'hrtime', 'performance', 'queueMicrotask'] });
    let job!: ImportApplyJobData;
    try {
      job = await createRun(store, [cita({ date: today, time: '9:00 p. m.' }), cita({ date: today, time: '19:00' }), cita({ date: addDaysToDateString(today, -1) })]);
      expect((await review(store, job)).rows).toEqual([['create'], ['skip', 'booking_past'], ['skip', 'booking_past']]);
      await execute(store, job);
    } finally {
      jest.useRealTimers();
    }
    expect((await bookingsOf(store)).map((b) => [b.date.toISOString().slice(0, 10), b.start_time, b.end_time])).toEqual([[today, '21:00', '22:00']]);
    expect(await itemsOf(job)).toHaveLength(1);
    // The ones that passed stay in the history with their reason (D21).
    const rows = await db().import_staging_rows.findMany({ where: { run_id: job.run_id }, orderBy: { row_number: 'asc' } });
    expect(rows.slice(1).map((r: any) => r.action)).toEqual(['skip', 'skip']);
    expect(JSON.stringify(rows[2].errors)).toContain('ya pasó. Queda en tus datos anteriores.');
  });

  // ── Contacto y anticipo ──────────────────────────────────────────────────

  it('quien no es cliente queda como contacto, y el anticipo se avisa sin mover plata', async () => {
    const { store, cita } = await ready();
    const { job, seen } = await load(store, [cita({ customer_document: null, customer_name: 'Rosa Gil', customer_phone: '3001112233', advance: 50_000, status: 'Pendiente', notes: 'Primera vez' })]);
    expect(seen.rows).toEqual([['create', 'booking_contact', 'advance_apart']]);
    expect(seen.notices[1]).toContain('Una cita trae un anticipo por $50.000');
    expect(await bookingsOf(store)).toEqual([expect.objectContaining({ customer_id: null, contact_name: 'Rosa Gil', contact_phone: '3001112233', status: 'pending', notes: 'Primera vez', order_id: null })]);
    expect(await db().wallets.count({ where: { store_id: store.store_id } })).toBe(0);
    expect(await statusOf(job)).toBe('completed');
  });

  // ── Otra tienda ──────────────────────────────────────────────────────────

  it('no usa servicios, profesionales, clientes ni citas de otra tienda', async () => {
    const a = await ready();
    const b = await ready();
    await load(b.store, [b.cita()]);
    const masaje = await serviceOf(b.store, 'Masaje');
    await providerOf(b.store, 'Luis Mora', [masaje]);
    const { job, seen } = await load(a.store, [
      a.cita(), a.cita({ time: '12:00', service: 'Masaje' }), a.cita({ time: '13:00', provider: 'Luis Mora' }), a.cita({ time: '14:00', customer_document: b.juan.document_number }),
    ]);
    expect(seen.rows).toEqual([['create'], ['error', 'service_missing'], ['error', 'provider_missing'], ['error', 'customer_missing']]);
    expect(seen.cards[0].options.map((o: any) => o.label)).toEqual(['Corte', 'No cargar esa cita']);
    expect([(await bookingsOf(a.store)).length, (await bookingsOf(b.store)).length]).toEqual([1, 1]);
    expect(await itemsOf(job)).toHaveLength(1);
  });

  // ── Corte y deshacer ─────────────────────────────────────────────────────

  it('la carga se corta con las citas ya creadas: «Continuar» las reconoce y no las repite', async () => {
    const { store, cita } = await ready();
    const job = await createRun(store, [cita(), cita({ time: '12:00' })]);
    await review(store, job);
    const tx = new DyingTransactions(prisma);
    const handler = registry.require(KEY) as any;
    const write = handler.applyPage.bind(handler);
    const spy = jest.spyOn(handler, 'applyPage').mockImplementation(async (...args: unknown[]) => {
      const out = await write(...args);
      tx.written = true;
      return out;
    });
    await expect(execute(store, job, tx)).rejects.toThrow('worker killed');
    spy.mockRestore();
    expect(await bookingsOf(store)).toHaveLength(2);
    expect(await itemsOf(job)).toEqual([]);

    await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'queued', apply_job_id: JOB } });
    await execute(store, job);
    const agenda = await bookingsOf(store);
    expect(agenda).toHaveLength(2);
    expect((await itemsOf(job)).map((i) => [i.entity, i.entity_id, i.action])).toEqual(agenda.map((b) => [KEY, b.id, 'created']));
    expect(await statusOf(job)).toBe('completed');
  });

  it('la hora de la cita pasa antes de «Continuar»: la que ya se creó se reconoce y se puede deshacer', async () => {
    const { store, cita } = await ready();
    const today = day(0);
    const fake = (iso: string) => jest.useFakeTimers({ now: new Date(iso), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'hrtime', 'performance', 'queueMicrotask'] });
    let job!: ImportApplyJobData;
    try {
      // 08:00 in Bogotá; the booking is at 08:30.
      fake(`${today}T13:00:00.000Z`);
      job = await createRun(store, [cita({ date: today, time: '08:30' })]);
      await review(store, job);
      const tx = new DyingTransactions(prisma);
      const handler = registry.require(KEY) as any;
      const write = handler.applyPage.bind(handler);
      const spy = jest.spyOn(handler, 'applyPage').mockImplementation(async (...args: unknown[]) => {
        const out = await write(...args);
        tx.written = true;
        return out;
      });
      await expect(execute(store, job, tx)).rejects.toThrow('worker killed');
      spy.mockRestore();
      // 09:00.
      fake(`${today}T14:00:00.000Z`);
      await db().import_runs.update({ where: { id: job.run_id }, data: { status: 'queued', apply_job_id: JOB } });
      // The page left it at the time of the database, not of this clock.
      const [left] = await bookingsOf(store);
      const mark = (await db().import_tables.findFirstOrThrow({ where: { run_id: job.run_id } })).page_mark;
      await db().bookings.update({ where: { id: left.id }, data: { created_at: new Date(mark.at[0]) } });
      await execute(store, job);
      expect((await itemsOf(job)).map((i) => [i.entity_id, i.action])).toEqual([[left.id, 'created']]);
    } finally {
      jest.useRealTimers();
    }
    expect(await bookingsOf(store)).toHaveLength(1);
  });

  it('una cita importada que se mueve recupera sus recordatorios', async () => {
    const { store, cita } = await salon();
    const tomorrow = day(1);
    // 08:30 in Bogotá: the 24 h reminder of tomorrow at 10:00 is due today.
    jest.useFakeTimers({ now: new Date(`${day(0)}T13:30:00.000Z`), doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'hrtime', 'performance', 'queueMicrotask'] });
    try {
      await load(store, [cita({ date: tomorrow })]);
      const [booking] = await bookingsOf(store);
      const marks = () => db().booking_reminder_logs.findMany({ where: { booking_id: booking.id }, select: { reminder_key: true, channel: true } });
      expect(await marks()).toEqual([{ reminder_key: '24h', channel: 'import' }]);
      await inStore(store, () => reservations.reschedule(booking.id, { date: day(10), start_time: '10:00', end_time: '11:00' } as any));
      expect(await marks()).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
    const due = new Date(`${day(9)}T00:00:00.000Z`).getTime();
    expect((await reminders(store, due, due + 36 * 3_600_000)).map((r) => r.time_before)).toEqual(['24h']);
  });

  it('una cita de estación que queda pendiente lo dice en su fila', async () => {
    const { store, cita } = await ready();
    const create = reservations.create.bind(reservations);
    jest.spyOn(reservations, 'create').mockImplementation(async (...args) => {
      const booking = await create(...args);
      return { ...(await db().bookings.update({ where: { id: booking.id }, data: { status: 'pending' } })) } as any;
    });
    const { job } = await load(store, [cita(), cita({ time: '12:00', status: 'Pendiente' })]);
    expect(await statusOf(job)).toBe('completed');
    expect(await messagesOf(job)).toEqual([[expect.stringContaining('La cita quedó pendiente')], []]);
  });

  it('deshacer cancela las citas sin avisar a nadie, y conserva la que ya se movió o se vendió', async () => {
    const { store, juan, cita } = await ready();
    await publishFlow(store);
    const { job } = await load(store, [cita(), cita({ time: '12:00' }), cita({ time: '14:00' }), cita({ time: '16:00' })]);
    const [free, moved, sold, gone] = await bookingsOf(store);
    await db().bookings.update({ where: { id: moved.id }, data: { start_time: '12:30', end_time: '13:30' } });
    const order = await db().orders.create({ data: { store_id: store.store_id, customer_id: juan.id, order_number: `O-${tag}-${++sequence}`, subtotal_amount: 0, grand_total: 0 } });
    await db().bookings.update({ where: { id: sold.id }, data: { order_id: order.id } });
    await db().bookings.update({ where: { id: gone.id }, data: { status: 'cancelled' } });
    events.emit.mockClear();

    await undo(store, job);
    expect((await bookingsOf(store)).map((b) => b.status)).toEqual(['cancelled', 'confirmed', 'confirmed', 'cancelled']);
    expect((await itemsOf(job)).map((i) => [i.entity_id, i.revert_status, i.revert_reason])).toEqual([
      [free.id, 'reverted', null],
      [moved.id, 'blocked', 'changed_after_import'],
      [sold.id, 'blocked', 'used_downstream'],
      [gone.id, 'reverted', 'already_reverted'],
    ]);
    expect(emitted()).toEqual([]);
    expect(await db().workflow_outbox.count({ where: { store_id: store.store_id } })).toBe(0);
    // The hour is free again.
    const again = await load(store, [cita()]);
    expect(again.seen.rows).toEqual([['create']]);
  });
});

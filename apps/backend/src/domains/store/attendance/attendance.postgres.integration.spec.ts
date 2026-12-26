import { AuditService } from '@common/audit/audit.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { AttendanceRolloverJob } from '../../../jobs/attendance-rollover.job';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../testing/destructive-e2e.guard';
import { SubscriptionGateConfig } from '../subscriptions/config/subscription-gate.config';
import { ATTENDANCE_CONSENT } from './attendance.constants';
import { AttendanceMarksService } from './attendance-marks.service';
import {
  AttendanceReportService,
  AttendanceRow,
} from './attendance-report.service';
import { defaultSchedule } from './attendance-rules';
import { AttendanceSettingsService } from './attendance-settings.service';
import { AttendanceActor, AttendanceEngine } from './attendance.engine';
import { SaveAttendanceSettingsDto } from './dto';

/** Solo se congela la fecha: los temporizadores del driver siguen reales. */
const REAL_TIMERS = [
  'hrtime',
  'nextTick',
  'performance',
  'queueMicrotask',
  'setImmediate',
  'clearImmediate',
  'setInterval',
  'clearInterval',
  'setTimeout',
  'clearTimeout',
] as const;

const PLACE = { latitude: 4.65, longitude: -74.05 };
/** A unos 33 m del punto. */
const NEAR = { latitude: 4.6503, longitude: -74.05, accuracy_m: 20 };
/** A más de 1 km. */
const FAR = { latitude: 4.66, longitude: -74.05, accuracy_m: 20 };

/**
 * QUI-1375 — como dueño, quiero que mi personal marque desde el local y que lo
 * olvidado se cierre solo, sin marcas dobles ni ausencias injustas.
 *
 * Todas las horas son de Bogotá. El 3 de mayo de 2027 es lunes.
 */
describeDestructiveE2E('Asistencia contra Postgres real (QUI-1375)', () => {
  jest.setTimeout(60_000);
  const prisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const engine = new AttendanceEngine(prisma, {
    isEnforce: () => true,
  } as SubscriptionGateConfig);
  const marks = new AttendanceMarksService(prisma, engine);
  const settings = new AttendanceSettingsService(prisma, engine, {
    log: jest.fn(),
  } as unknown as AuditService);
  const report = new AttendanceReportService(prisma, engine);
  const job = new AttendanceRolloverJob(engine);
  const run = Date.now();
  let sequence = 0;

  const bogota = (local: string) => new Date(`${local}:00-05:00`);
  const clock = (local: string) => {
    jest.useFakeTimers({ now: bogota(local), doNotFake: [...REAL_TIMERS] });
  };

  async function newStore(organizationId?: number) {
    const tag = `asis-${run}-${++sequence}`;
    const organization_id =
      organizationId ??
      (
        await db.organizations.create({
          data: { name: tag, slug: tag, email: `${tag}@example.com` },
        })
      ).id;
    const store = await db.stores.create({
      data: {
        name: tag,
        slug: tag,
        organization_id,
        timezone: 'America/Bogota',
        store_settings: { create: { settings: {} } },
      },
    });
    await subscribe(store.id, 'active');
    const role = await db.roles.create({
      data: { name: `caja-${sequence}`, organization_id, store_id: store.id },
    });
    const owner = await hire(store, 'Dueña', await ownerRole(organization_id));
    const cashier = await hire(store, 'Ana', role.id);
    return { ...store, role, owner, cashier };
  }

  const subscribe = (store_id: number, state: 'active' | 'suspended') =>
    db.store_subscriptions.upsert({
      where: { store_id },
      create: {
        store_id,
        state,
        effective_price: 0,
        vendix_base_price: 0,
        resolved_features: {},
      },
      update: { state },
    });

  async function ownerRole(organization_id: number) {
    const found = await db.roles.findFirst({
      where: { name: 'owner', organization_id },
    });
    return (
      found ??
      (await db.roles.create({ data: { name: 'owner', organization_id } }))
    ).id;
  }

  async function hire(
    store: { id: number; organization_id: number },
    first_name: string,
    role_id: number,
  ): Promise<AttendanceActor> {
    const tag = `asis-${run}-p${++sequence}`;
    const user = await db.users.create({
      data: {
        organization_id: store.organization_id,
        email: `${tag}@example.com`,
        username: tag,
        password: 'x',
        first_name,
        last_name: `P${sequence}`,
        state: 'active',
        created_at: new Date('2027-01-01T00:00:00Z'),
        user_roles: { create: { role_id, store_id: store.id } },
      },
    });
    return { id: user.id, store_id: store.id };
  }

  type Shop = Awaited<ReturnType<typeof newStore>>;

  const form = (
    shop: Shop,
    changes: Partial<SaveAttendanceSettingsDto> = {},
  ): SaveAttendanceSettingsDto => ({
    enabled: true,
    ...PLACE,
    radius_m: 100,
    renewal_time: '04:00',
    auto_close_hours: 16,
    schedule: defaultSchedule(),
    role_ids: [shop.role.id],
    user_ids: [],
    ...changes,
  });

  /** Tienda encendida el domingo 2 por la noche. */
  async function openShop(changes: Partial<SaveAttendanceSettingsDto> = {}) {
    const shop = await newStore();
    clock('2027-05-02T20:00');
    await settings.save(shop.owner, form(shop, changes));
    await accept(shop.cashier);
    return shop;
  }

  const accept = (actor: AttendanceActor) =>
    marks.acceptConsent(actor, ATTENDANCE_CONSENT.version, {
      ip_address: '10.0.0.1',
    });

  const recordOf = (actor: AttendanceActor, work_date: string) =>
    db.attendance_records.findFirst({
      where: {
        user_id: actor.id,
        store_id: actor.store_id as number,
        work_date: new Date(`${work_date}T00:00:00Z`),
      },
      include: { attendance_marks: { orderBy: { id: 'asc' } } },
    });

  beforeAll(() => assertDisposableDatabase());
  afterEach(() => jest.useRealTimers());
  afterAll(() => prisma.$disconnect());

  it('apagada: no pide nada, no deja marcar y no escribe nada', async () => {
    const shop = await newStore();
    clock('2027-05-03T08:00');
    await expect(marks.status(shop.cashier)).resolves.toMatchObject({
      enabled: false,
      state: 'off',
      place: null,
    });
    await expect(marks.checkIn(shop.cashier, NEAR)).rejects.toMatchObject({
      errorCode: 'ATTENDANCE_DISABLED_001',
    });
    await job.run(new Date());
    expect(
      await db.attendance_workdays.count({ where: { store_id: shop.id } }),
    ).toBe(0);
  });

  it('un día normal: acepta, el servidor rechaza sin GPS o lejos, entra y sale', async () => {
    const shop = await newStore();
    clock('2027-05-02T20:00');
    await settings.save(shop.owner, form(shop));

    clock('2027-05-03T08:05');
    await expect(marks.status(shop.cashier)).resolves.toMatchObject({
      state: 'can_check_in',
      needs_consent: true,
      workday: { work_date: '2027-05-03' },
      place: { radius_m: 100, max_accuracy_m: 100 },
    });
    await expect(marks.status(shop.owner)).resolves.toMatchObject({
      state: 'not_required',
      needs_consent: false,
      place: null,
    });
    const code = (errorCode: string) => expect.objectContaining({ errorCode });
    await expect(marks.checkIn(shop.cashier, NEAR)).rejects.toEqual(
      code('ATTENDANCE_CONSENT_001'),
    );
    await accept(shop.cashier);
    await accept(shop.cashier);
    await expect(marks.checkIn(shop.cashier, {})).rejects.toEqual(
      code('ATTENDANCE_LOCATION_REQUIRED_001'),
    );
    await expect(marks.checkIn(shop.cashier, FAR)).rejects.toEqual(
      code('ATTENDANCE_OUT_OF_RANGE_001'),
    );
    await expect(
      marks.checkIn(shop.cashier, { ...NEAR, accuracy_m: 900 }),
    ).rejects.toEqual(code('ATTENDANCE_LOW_ACCURACY_001'));
    await expect(marks.checkOut(shop.cashier, NEAR)).rejects.toEqual(
      code('ATTENDANCE_NOT_OPEN_001'),
    );
    await expect(marks.checkIn(shop.owner, NEAR)).rejects.toEqual(
      code('ATTENDANCE_NOT_REQUIRED_001'),
    );
    expect(await recordOf(shop.cashier, '2027-05-03')).toBeNull();

    await expect(marks.checkIn(shop.cashier, NEAR)).resolves.toMatchObject({
      already_marked: false,
      status: { state: 'can_check_out' },
    });
    clock('2027-05-03T17:00');
    await expect(marks.checkOut(shop.cashier, FAR)).rejects.toEqual(
      code('ATTENDANCE_OUT_OF_RANGE_001'),
    );
    await expect(marks.checkOut(shop.cashier, NEAR)).resolves.toMatchObject({
      status: { state: 'done' },
    });

    const record = await recordOf(shop.cashier, '2027-05-03');
    expect(record).toMatchObject({
      check_in_at: bogota('2027-05-03T08:05'),
      check_out_at: bogota('2027-05-03T17:00'),
      check_out_source: 'person',
      late_minutes: 0,
      worked_minutes: 535,
    });
    expect(record?.attendance_marks).toEqual([
      expect.objectContaining({
        kind: 'check_in',
        distance_m: 33,
        accuracy_m: 20,
      }),
      expect.objectContaining({
        kind: 'check_out',
        distance_m: 33,
        accuracy_m: 20,
      }),
    ]);
  });

  it('doble toque y dos equipos: una sola entrada y una sola salida', async () => {
    const shop = await openShop();
    clock('2027-05-03T08:30');
    const entries = await Promise.all(
      Array.from({ length: 6 }, () => marks.checkIn(shop.cashier, NEAR)),
    );
    expect(entries.filter((entry) => !entry.already_marked)).toHaveLength(1);
    clock('2027-05-03T12:00');
    const exits = await Promise.all(
      Array.from({ length: 6 }, () => marks.checkOut(shop.cashier, NEAR)),
    );
    expect(exits.filter((exit) => !exit.already_marked)).toHaveLength(1);
    const record = await recordOf(shop.cashier, '2027-05-03');
    expect(record?.late_minutes).toBe(30);
    expect(record?.attendance_marks.map((mark) => mark.kind)).toEqual([
      'check_in',
      'check_out',
    ]);
  });

  it('30 personas marcan a la vez sin quedarse sin conexiones', async () => {
    const shop = await openShop();
    const team: AttendanceActor[] = [];
    for (let i = 0; i < 30; i++) {
      team.push(await hire(shop, `Turno ${i}`, shop.role.id));
    }
    await Promise.all(team.map(accept));
    clock('2027-05-03T08:00');
    const results = await Promise.all(
      team.map((person) => marks.checkIn(person, NEAR)),
    );
    expect(results.every((result) => !result.already_marked)).toBe(true);
  });

  it('salida olvidada: se cierra a su hora, señalada, aunque el proceso corra varias veces', async () => {
    const shop = await openShop();
    const late = await hire(shop, 'Tarde', shop.role.id);
    await accept(late);
    clock('2027-05-03T08:00');
    await marks.checkIn(shop.cashier, NEAR);
    clock('2027-05-03T14:00');
    await marks.checkIn(late, NEAR);

    clock('2027-05-04T00:20');
    await Promise.all([job.run(new Date()), job.run(new Date())]);
    await job.run(new Date());
    const byHours = await recordOf(shop.cashier, '2027-05-03');
    expect(byHours).toMatchObject({
      check_out_at: bogota('2027-05-04T00:00'),
      check_out_source: 'auto_hours',
      worked_minutes: 960,
    });
    expect(byHours?.attendance_marks).toHaveLength(2);
    expect((await recordOf(late, '2027-05-03'))?.check_out_at).toBeNull();

    // Sin proceso programado: consultar el estado aplica la misma regla.
    clock('2027-05-04T07:00');
    await expect(marks.status(late)).resolves.toMatchObject({
      state: 'can_check_in',
      workday: { work_date: '2027-05-04' },
      record: null,
    });
    expect(await recordOf(late, '2027-05-03')).toMatchObject({
      check_out_at: bogota('2027-05-04T04:00'),
      check_out_source: 'auto_renewal',
      worked_minutes: 840,
    });
  });

  it('proceso detenido varios días: rellena jornadas y ausencias, sin domingo', async () => {
    const shop = await openShop();
    clock('2027-05-03T08:00');
    await marks.checkIn(shop.cashier, NEAR);
    clock('2027-05-10T09:00');
    await job.run(new Date());
    const days = await db.attendance_records.findMany({
      where: { user_id: shop.cashier.id },
      orderBy: { work_date: 'asc' },
    });
    expect(
      days.map((day) => [
        day.work_date.toISOString().slice(0, 10),
        day.check_in_at ? 'vino' : 'ausente',
      ]),
    ).toEqual([
      ['2027-05-03', 'vino'],
      ['2027-05-04', 'ausente'],
      ['2027-05-05', 'ausente'],
      ['2027-05-06', 'ausente'],
      ['2027-05-07', 'ausente'],
      ['2027-05-08', 'ausente'],
    ]);
    // El dueño no está en la lista: nunca sale ausente.
    expect(
      await db.attendance_records.count({ where: { user_id: shop.owner.id } }),
    ).toBe(0);
  });

  it('turno de 6 p. m. a 3 a. m.: una sola asistencia, con la fecha en que empezó', async () => {
    const shop = await openShop({
      schedule: defaultSchedule().map((day) => ({
        ...day,
        start: '18:00',
        mark_from: '17:00',
        mark_until: '22:00',
      })),
    });
    clock('2027-05-03T18:00');
    await marks.checkIn(shop.cashier, NEAR);
    clock('2027-05-04T03:00');
    await job.run(new Date());
    await marks.checkOut(shop.cashier, NEAR);
    clock('2027-05-04T10:00');
    await job.run(new Date());
    const { data } = await report.records(shop.owner, {
      user_id: shop.cashier.id,
      date_to: '2027-05-03',
    });
    expect(data).toEqual([
      expect.objectContaining({
        work_date: '2027-05-03',
        status: 'on_time',
        worked_minutes: 540,
        automatic_check_out: false,
      }),
    ]);
  });

  it('excluida: ni ventana, ni GPS, ni ausencia; al quitarla se le vuelve a pedir', async () => {
    const shop = await openShop();
    await settings.exclude(shop.owner, {
      user_id: shop.cashier.id,
      reason: 'Vacaciones',
    });
    clock('2027-05-03T08:00');
    await expect(marks.status(shop.cashier)).resolves.toMatchObject({
      state: 'not_required',
      needs_consent: false,
      place: null,
    });
    clock('2027-05-04T10:00');
    await job.run(new Date());
    expect(await recordOf(shop.cashier, '2027-05-03')).toBeNull();

    const [exclusion] = await settings.exclusions(shop.owner);
    expect(exclusion).toMatchObject({ reason: 'Vacaciones', starts_on: null });
    await settings.removeExclusion(shop.owner, exclusion.id);
    await expect(marks.status(shop.cashier)).resolves.toMatchObject({
      state: 'can_check_in',
    });
    // Se quitó a las 10: ese día no se juzga; el siguiente sí.
    clock('2027-05-06T10:00');
    await job.run(new Date());
    expect(await recordOf(shop.cashier, '2027-05-04')).toBeNull();
    expect(await recordOf(shop.cashier, '2027-05-05')).toMatchObject({
      check_in_at: null,
    });
    expect(
      await db.attendance_exclusions.count({ where: { store_id: shop.id } }),
    ).toBe(1);
  });

  it('exclusión entre fechas puesta después: retira la ausencia del reporte y conserva lo marcado', async () => {
    const shop = await openShop();
    clock('2027-05-03T08:00');
    await marks.checkIn(shop.cashier, NEAR);
    clock('2027-05-06T09:00');
    const dates = async () =>
      (
        await report.records(shop.owner, {
          user_id: shop.cashier.id,
          date_to: '2027-05-05',
        })
      ).data.map((row) => `${row.work_date} ${row.status}`);
    expect(await dates()).toEqual([
      '2027-05-05 absent',
      '2027-05-04 absent',
      '2027-05-03 on_time',
    ]);
    const [exclusion] = await settings.exclude(shop.owner, {
      user_id: shop.cashier.id,
      starts_on: '2027-05-03',
      ends_on: '2027-05-04',
    });
    expect(await dates()).toEqual(['2027-05-05 absent', '2027-05-03 unscored']);
    await expect(
      settings.exclude(shop.owner, { user_id: shop.cashier.id }),
    ).rejects.toMatchObject({ errorCode: 'ATTENDANCE_SETTINGS_001' });
    await settings.removeExclusion(shop.owner, exclusion.id);
    expect(await dates()).toHaveLength(3);
  });

  it('corregir exige motivo, agrega al historial y conserva el valor original', async () => {
    const shop = await openShop();
    clock('2027-05-03T08:40');
    await marks.checkIn(shop.cashier, NEAR);
    clock('2027-05-04T09:00');
    await job.run(new Date());
    const base = { user_id: shop.cashier.id, work_date: '2027-05-03' };
    await expect(
      report.correct(shop.owner, {
        ...base,
        check_in: '2027-05-03T08:00',
        reason: '  ',
      }),
    ).rejects.toMatchObject({ errorCode: 'ATTENDANCE_CORRECTION_001' });

    await expect(
      report.correct(shop.owner, {
        ...base,
        check_in: '2027-05-03T08:00',
        reason: 'El equipo no prendía',
      }),
    ).resolves.toMatchObject({
      status: 'on_time',
      late_minutes: 0,
      corrected: true,
      check_out_at: bogota('2027-05-04T00:00'),
      automatic_check_out: true,
      worked_minutes: 960,
    });
    await report.correct(shop.owner, {
      ...base,
      check_out: '2027-05-03T17:00',
      reason: 'Salió a las 5',
    });

    const record = await recordOf(shop.cashier, '2027-05-03');
    const history = await report.marks(shop.owner, record?.id as number);
    expect(history.record).toMatchObject({ worked_minutes: 540 });
    expect(
      history.marks.map(({ kind, source, at, previous_at }) => ({
        kind,
        source,
        at,
        previous_at,
      })),
    ).toEqual([
      {
        kind: 'check_in',
        source: 'person',
        at: bogota('2027-05-03T08:40'),
        previous_at: null,
      },
      {
        kind: 'check_out',
        source: 'auto_hours',
        at: bogota('2027-05-04T00:40'),
        previous_at: null,
      },
      {
        kind: 'check_in',
        source: 'correction',
        at: bogota('2027-05-03T08:00'),
        previous_at: bogota('2027-05-03T08:40'),
      },
      {
        kind: 'check_out',
        source: 'auto_hours',
        at: bogota('2027-05-04T00:00'),
        previous_at: bogota('2027-05-04T00:40'),
      },
      {
        kind: 'check_out',
        source: 'correction',
        at: bogota('2027-05-03T17:00'),
        previous_at: bogota('2027-05-04T00:00'),
      },
    ]);
    expect(history.marks[2]).toMatchObject({
      reason: 'El equipo no prendía',
      actor_name: expect.stringContaining('Dueña'),
    });
  });

  it('dos tiendas: la misma persona lleva marcas separadas y nadie ve la otra', async () => {
    const north = await openShop();
    const south = await newStore(north.organization_id);
    clock('2027-05-02T20:00');
    await settings.save(south.owner, form(south));
    await db.user_roles.create({
      data: {
        user_id: north.cashier.id,
        role_id: south.role.id,
        store_id: south.id,
      },
    });
    const inSouth = { id: north.cashier.id, store_id: south.id };
    await accept(inSouth);

    clock('2027-05-03T08:00');
    await marks.checkIn(north.cashier, NEAR);
    await expect(marks.status(inSouth)).resolves.toMatchObject({
      state: 'can_check_in',
      record: null,
    });
    clock('2027-05-03T09:00');
    await marks.checkIn(inSouth, NEAR);

    const mine = await report.mine(north.cashier, {});
    expect(mine.data).toHaveLength(1);
    expect(mine.data[0].check_in_at).toEqual(bogota('2027-05-03T08:00'));
    const other = await recordOf(inSouth, '2027-05-03');
    await expect(
      report.marks(north.owner, other?.id as number),
    ).rejects.toMatchObject({ errorCode: 'ATTENDANCE_NOT_FOUND_001' });
    await expect(
      report.correct(north.owner, {
        user_id: south.cashier.id,
        work_date: '2027-05-03',
        check_in: '2027-05-03T08:00',
        reason: 'x',
      }),
    ).rejects.toMatchObject({ errorCode: 'ATTENDANCE_NOT_FOUND_001' });
    await expect(
      settings.exclude(north.owner, { user_id: south.cashier.id }),
    ).rejects.toMatchObject({ errorCode: 'ATTENDANCE_NOT_FOUND_001' });
  });

  it('cada persona ve solo lo suyo y el Excel trae las filas y totales de la pantalla', async () => {
    const shop = await openShop();
    const other = await hire(shop, 'Beto', shop.role.id);
    await accept(other);
    clock('2027-05-03T08:00');
    await marks.checkIn(shop.cashier, NEAR);
    clock('2027-05-03T08:45');
    await marks.checkIn(other, NEAR);
    clock('2027-05-03T16:00');
    await marks.checkOut(shop.cashier, NEAR);
    clock('2027-05-05T07:00');

    const mine = await report.mine(shop.cashier, {
      user_id: other.id,
    } as never);
    expect(new Set(mine.data.map((row) => row.user_id))).toEqual(
      new Set([shop.cashier.id]),
    );

    for (const filters of [
      {},
      { date_from: '2027-05-04' },
      { date_to: '2027-05-03' },
      { date_from: '2027-05-03', date_to: '2027-05-03' },
      { user_id: other.id },
      { status: 'late' as const },
      { status: 'automatic' as const },
      { status: 'absent' as const },
      { status: 'pending' as const },
    ]) {
      const paged: AttendanceRow[] = [];
      let total = 1;
      for (let page = 1; paged.length < total; page++) {
        const result = await report.records(shop.owner, {
          ...filters,
          page,
          limit: 2,
        });
        total = result.total;
        paged.push(...result.data);
        if (result.data.length === 0) break;
      }
      const { summary } = await report.records(shop.owner, filters);
      const { sheets, context } = await report.workbook(shop.owner, filters);
      const [sheet] = sheets;
      expect(sheet.rows).toHaveLength(summary.total);
      expect(
        sheet.rows.map((row) => [row.user_name, row.check_in_at, row.late]),
      ).toEqual(
        paged.map((row) => [
          row.user_name,
          row.check_in_at,
          row.late_minutes > 0 ? row.late_minutes / 1_440 : null,
        ]),
      );
      expect(sheet.totals?.worked).toBe(summary.worked_minutes / 1_440);
      expect(context.filters).toContainEqual({
        label: 'Ausencias',
        value: String(summary.absent),
      });
      expect(paged.filter((row) => row.status === 'late')).toHaveLength(
        summary.late,
      );
      expect(paged.filter((row) => row.status === 'absent')).toHaveLength(
        summary.absent,
      );
    }
    const all = await report.records(shop.owner, {});
    // Lunes: 2 marcas; martes: 2 ausencias; miércoles: 2 por marcar.
    expect(all.summary).toEqual({
      total: 6,
      late: 1,
      absent: 2,
      worked_minutes: 480 + 960,
    });
  });

  it('quién está ahora: dentro, ya salió, por marcar y ausente', async () => {
    const shop = await openShop();
    const gone = await hire(shop, 'Beto', shop.role.id);
    const missing = await hire(shop, 'Caro', shop.role.id);
    await accept(gone);
    clock('2027-05-03T08:00');
    await marks.checkIn(shop.cashier, NEAR);
    await marks.checkIn(gone, NEAR);
    clock('2027-05-03T12:00');
    await marks.checkOut(gone, NEAR);
    const ids = (rows: { user_id: number }[]) => rows.map((row) => row.user_id);
    const noon = await report.live(shop.owner);
    expect(ids(noon.present)).toEqual([shop.cashier.id]);
    expect(ids(noon.finished)).toEqual([gone.id]);
    expect(ids(noon.pending)).toEqual([missing.id]);
    clock('2027-05-03T20:30');
    const night = await report.live(shop.owner);
    expect(ids(night.absent)).toEqual([missing.id]);
    expect(night.pending).toEqual([]);
  });

  it('encender pasada la entrada no deja a nadie tarde ni ausente ese día', async () => {
    const shop = await newStore();
    const missing = await hire(shop, 'Caro', shop.role.id);
    clock('2027-05-03T11:00');
    await settings.save(shop.owner, form(shop));
    await accept(shop.cashier);
    await marks.checkIn(shop.cashier, NEAR);
    clock('2027-05-04T07:00');
    await job.run(new Date());
    expect(await recordOf(shop.cashier, '2027-05-03')).toMatchObject({
      late_minutes: 0,
      expected_start_at: null,
    });
    expect(await recordOf(missing, '2027-05-03')).toBeNull();
  });

  it('apagar conserva el historial, cierra lo abierto a su hora y no deja ausencias', async () => {
    const shop = await openShop();
    const missing = await hire(shop, 'Caro', shop.role.id);
    clock('2027-05-03T08:00');
    await marks.checkIn(shop.cashier, NEAR);
    clock('2027-05-03T12:00');
    await settings.save(shop.owner, form(shop, { enabled: false }));
    await expect(marks.status(shop.cashier)).resolves.toMatchObject({
      state: 'off',
    });
    clock('2027-05-05T08:00');
    await job.run(new Date());
    expect(await recordOf(shop.cashier, '2027-05-03')).toMatchObject({
      check_out_at: bogota('2027-05-04T00:00'),
      check_out_source: 'auto_hours',
    });
    expect(await recordOf(missing, '2027-05-03')).toBeNull();
    const { data } = await report.records(shop.owner, {});
    expect(data).toHaveLength(1);
  });

  it('cambiar el horario no altera los días pasados ni deja huecos', async () => {
    const shop = await openShop();
    clock('2027-05-03T08:30');
    await marks.checkIn(shop.cashier, NEAR);
    clock('2027-05-04T07:00');
    await settings.save(
      shop.owner,
      form(shop, {
        renewal_time: '05:00',
        schedule: defaultSchedule().map((day) => ({ ...day, start: '09:00' })),
      }),
    );
    expect(await recordOf(shop.cashier, '2027-05-03')).toMatchObject({
      late_minutes: 30,
      expected_start_at: bogota('2027-05-03T08:00'),
    });
    clock('2027-05-04T09:05');
    await marks.checkIn(shop.cashier, NEAR);
    expect(await recordOf(shop.cashier, '2027-05-04')).toMatchObject({
      late_minutes: 0,
      expected_start_at: bogota('2027-05-04T09:00'),
    });
    clock('2027-05-05T06:00');
    await job.run(new Date());
    const days = await db.attendance_workdays.findMany({
      where: { store_id: shop.id },
      orderBy: { starts_at: 'asc' },
    });
    days.slice(1).forEach((day, index) => {
      expect(day.starts_at).toEqual(days[index].ends_at);
    });
  });

  it('recibir el rol pasada la hora de entrada no deja a nadie tarde ni ausente', async () => {
    const shop = await openShop();
    const other = await db.roles.create({
      data: {
        name: `bodega-${++sequence}`,
        organization_id: shop.organization_id,
        store_id: shop.id,
      },
    });
    const moved = await hire(shop, 'Dani', other.id);
    const idle = await hire(shop, 'Eli', other.id);
    clock('2027-05-03T08:03');
    await job.run(new Date());
    clock('2027-05-03T14:00');
    await db.user_roles.updateMany({
      where: { user_id: { in: [moved.id, idle.id] }, store_id: shop.id },
      data: { role_id: shop.role.id },
    });
    await accept(moved);
    await marks.checkIn(moved, NEAR);
    clock('2027-05-04T07:00');
    await job.run(new Date());
    expect(await recordOf(moved, '2027-05-03')).toMatchObject({
      late_minutes: 0,
      expected_start_at: null,
    });
    expect(await recordOf(idle, '2027-05-03')).toBeNull();
    expect(await recordOf(shop.cashier, '2027-05-03')).toMatchObject({
      check_in_at: null,
    });
    clock('2027-05-05T07:00');
    await job.run(new Date());
    expect(await recordOf(idle, '2027-05-04')).toMatchObject({
      check_in_at: null,
    });
  });

  it('excluida con la entrada abierta: todavía puede marcar su salida', async () => {
    const shop = await openShop();
    clock('2027-05-03T08:00');
    await marks.checkIn(shop.cashier, NEAR);
    clock('2027-05-03T12:00');
    await settings.exclude(shop.owner, { user_id: shop.cashier.id });
    await expect(marks.status(shop.cashier)).resolves.toMatchObject({
      state: 'can_check_out',
      place: { radius_m: 100 },
    });
    await marks.checkOut(shop.cashier, NEAR);
    await expect(marks.status(shop.cashier)).resolves.toMatchObject({
      state: 'not_required',
      place: null,
    });
    expect(await recordOf(shop.cashier, '2027-05-03')).toMatchObject({
      worked_minutes: 240,
      check_out_source: 'person',
    });
  });

  it('excluir sin fechas vale desde ese día: las ausencias anteriores siguen en el reporte', async () => {
    const shop = await openShop();
    clock('2027-05-05T10:00');
    await job.run(new Date());
    await settings.exclude(shop.owner, { user_id: shop.cashier.id });
    clock('2027-05-08T10:00');
    const { data } = await report.records(shop.owner, {});
    expect(data.map((row) => row.work_date)).toEqual([
      '2027-05-04',
      '2027-05-03',
    ]);
  });

  it('corregir la salida no vuelve tarde a quien llegó dentro de la tolerancia', async () => {
    const shop = await openShop();
    clock('2027-05-03T08:05');
    await marks.checkIn(shop.cashier, NEAR);
    clock('2027-05-03T18:00');
    await settings.save(
      shop.owner,
      form(shop, {
        schedule: defaultSchedule().map((day) => ({
          ...day,
          tolerance_minutes: 0,
        })),
      }),
    );
    await expect(
      report.correct(shop.owner, {
        user_id: shop.cashier.id,
        work_date: '2027-05-03',
        check_out: '2027-05-03T17:00',
        reason: 'Olvidó marcar',
      }),
    ).resolves.toMatchObject({ status: 'on_time', late_minutes: 0 });
  });

  it('cambiar la hora de entrada cuando ya pasó no juzga a quien falta por marcar', async () => {
    const shop = await openShop();
    clock('2027-05-03T08:30');
    await job.run(new Date());
    await settings.save(
      shop.owner,
      form(shop, {
        schedule: defaultSchedule().map((day) => ({ ...day, start: '07:00' })),
      }),
    );
    await marks.checkIn(shop.cashier, NEAR);
    expect(await recordOf(shop.cashier, '2027-05-03')).toMatchObject({
      late_minutes: 0,
      expected_start_at: null,
    });
  });

  describe('T101 · nunca «A tiempo» si no se calificó', () => {
    const MONDAY = '2027-05-03';
    const starting = (start: string, tolerance_minutes = 10) =>
      defaultSchedule().map((day) => ({ ...day, start, tolerance_minutes }));
    const daysOff = () =>
      defaultSchedule().map((day) => ({ ...day, works: day.weekday !== 1 }));

    /** Lo que dicen la ventana, el perfil, el tablero, el reporte y el Excel. */
    async function everywhere(shop: Shop, person: AttendanceActor) {
      const mine = { date_from: MONDAY, date_to: MONDAY };
      const query = { ...mine, user_id: person.id };
      const [status, profile, board, listed, file] = [
        await marks.status(person),
        await report.mine(person, mine),
        await report.live(shop.owner),
        await report.records(shop.owner, query),
        await report.workbook(shop.owner, query),
      ];
      const row = listed.data[0];
      const same = {
        status: row.status,
        late_minutes: row.late_minutes,
        unscored_reason: row.unscored_reason,
      };
      expect(status.record).toMatchObject(same);
      expect(profile.data[0]).toEqual(row);
      expect(
        [...board.present, ...board.finished].find(
          ({ user_id }) => user_id === person.id,
        ),
      ).toEqual(row);
      expect(file.sheets[0].rows[0]).toMatchObject({
        status: { on_time: 'A tiempo', late: 'Tarde', unscored: 'Sin evaluar' }[
          row.status as 'on_time' | 'late' | 'unscored'
        ],
        late: row.late_minutes > 0 ? row.late_minutes / 1_440 : null,
        unscored_note: row.unscored_note ?? '',
      });
      const today = status.record?.unscored_note?.replace(/\s/g, ' ') ?? null;
      return { ...same, today };
    }

    it('el caso de Rafael: activa a la 1:33 y marca a la 1:34', async () => {
      const shop = await newStore();
      clock(`${MONDAY}T13:33`);
      await settings.save(shop.owner, form(shop));
      await accept(shop.cashier);
      clock(`${MONDAY}T13:34`);
      await marks.checkIn(shop.cashier, NEAR);
      expect(await everywhere(shop, shop.cashier)).toEqual({
        status: 'unscored',
        late_minutes: 0,
        unscored_reason: 'activated_late',
        today:
          'Hoy no cuenta: la asistencia se activó a la 1:33 p. m. Desde mañana se registra si llegas a tiempo o tarde.',
      });
    });

    it.each([
      ['07:55', 'on_time', 0],
      ['08:10', 'on_time', 0],
      ['08:11', 'late', 11],
      ['13:30', 'late', 330],
    ])('día completo: a las %s es %s', async (time, status, late_minutes) => {
      const shop = await openShop();
      clock(`${MONDAY}T${time}`);
      await marks.checkIn(shop.cashier, NEAR);
      expect(await everywhere(shop, shop.cashier)).toEqual({
        status,
        late_minutes,
        unscored_reason: null,
        today: null,
      });
    });

    it('usa la zona horaria de la tienda', async () => {
      const shop = await newStore();
      await db.stores.update({
        where: { id: shop.id },
        data: { timezone: 'Europe/Madrid' },
      });
      const madrid = (time: string) =>
        jest.useFakeTimers({
          now: new Date(`${MONDAY}T${time}:00+02:00`),
          doNotFake: [...REAL_TIMERS],
        });
      madrid('07:00');
      await settings.save(shop.owner, form(shop));
      await accept(shop.cashier);
      madrid('08:11');
      await marks.checkIn(shop.cashier, NEAR);
      expect(await everywhere(shop, shop.cashier)).toMatchObject({
        status: 'late',
        late_minutes: 11,
      });
      await expect(
        report.correct(shop.owner, {
          user_id: shop.cashier.id,
          work_date: MONDAY,
          check_in: `${MONDAY}T08:10`,
          reason: 'Marcó tarde',
        }),
      ).resolves.toMatchObject({
        status: 'on_time',
        check_in_at: new Date(`${MONDAY}T08:10:00+02:00`),
      });
    });

    it('persona nueva ese día, excluida y día no laboral: cada una con su motivo', async () => {
      const shop = await openShop();
      clock(`${MONDAY}T07:50`);
      await marks.checkIn(shop.cashier, NEAR);
      clock(`${MONDAY}T09:00`);
      const fresh = await hire(shop, 'Nueva', shop.role.id);
      await db.users.update({
        where: { id: fresh.id },
        data: { created_at: new Date() },
      });
      await accept(fresh);
      await marks.checkIn(fresh, NEAR);
      expect(await everywhere(shop, fresh)).toMatchObject({
        status: 'unscored',
        unscored_reason: 'new_person',
      });
      await settings.exclude(shop.owner, { user_id: shop.cashier.id });
      expect(await everywhere(shop, shop.cashier)).toMatchObject({
        status: 'unscored',
        unscored_reason: 'excluded',
      });

      // El domingo solo entra quien registra el administrador.
      clock('2027-05-09T12:00');
      await expect(
        report.correct(shop.owner, {
          user_id: fresh.id,
          work_date: '2027-05-09',
          check_in: '2027-05-09T08:00',
          reason: 'Vino a inventario',
        }),
      ).resolves.toMatchObject({
        status: 'unscored',
        unscored_reason: 'not_workday',
      });
    });

    it.each([
      ['más tolerancia', { schedule: starting('08:00', 120) }],
      ['menos tolerancia', { schedule: starting('08:00', 0) }],
    ])(
      '%s, pasada la entrada: ese día vale la anterior',
      async (_case, changes) => {
        const shop = await openShop();
        clock(`${MONDAY}T08:05`);
        await settings.save(shop.owner, form(shop, changes));
        const second = await hire(shop, 'Beto', shop.role.id);
        await accept(second);
        clock(`${MONDAY}T08:09`);
        await marks.checkIn(shop.cashier, NEAR);
        expect(await everywhere(shop, shop.cashier)).toMatchObject({
          status: 'on_time',
        });
        clock(`${MONDAY}T08:40`);
        await expect(
          report.correct(shop.owner, {
            user_id: shop.cashier.id,
            work_date: MONDAY,
            check_in: `${MONDAY}T08:30`,
            reason: 'Llegó después',
          }),
        ).resolves.toMatchObject({ status: 'late', late_minutes: 30 });
      },
    );

    it.each([
      ['correr la entrada a las 10', [{ schedule: starting('10:00') }]],
      [
        'correrla dos veces y apagar y encender',
        [
          { schedule: starting('10:00') },
          { schedule: starting('10:00'), enabled: false },
          { schedule: starting('11:00') },
        ],
      ],
      ['apagar y encender', [{ enabled: false }, {}]],
      [
        'apagar y encender con otra hora',
        [{ enabled: false }, { schedule: starting('10:00') }],
      ],
      [
        'quitar y devolver el día laboral con otra hora',
        [{ schedule: daysOff() }, { schedule: starting('10:00') }],
      ],
    ] as [string, Partial<SaveAttendanceSettingsDto>[]][])(
      '%s a las 9: quien ya marcó conserva su resultado y a quien falta no se le dice «A tiempo»',
      async (_case, steps) => {
        const shop = await openShop();
        const late = await hire(shop, 'Beto', shop.role.id);
        const missing = await hire(shop, 'Caro', shop.role.id);
        await accept(late);
        await accept(missing);
        clock(`${MONDAY}T07:58`);
        await marks.checkIn(shop.cashier, NEAR);
        clock(`${MONDAY}T08:40`);
        await marks.checkIn(late, NEAR);
        clock(`${MONDAY}T09:00`);
        for (const step of steps) {
          await settings.save(shop.owner, form(shop, step));
        }
        clock(`${MONDAY}T09:30`);
        await marks.checkIn(missing, NEAR);
        expect(await everywhere(shop, shop.cashier)).toMatchObject({
          status: 'on_time',
        });
        expect(await everywhere(shop, late)).toMatchObject({
          status: 'late',
          late_minutes: 40,
        });
        const unscored = await everywhere(shop, missing);
        expect(unscored.status).toBe('unscored');
        expect(unscored.today).toContain('Hoy no cuenta: ');
      },
    );

    it('corregir enseguida una hora mal puesta no quita la calificación del día', async () => {
      const shop = await openShop();
      const missing = await hire(shop, 'Caro', shop.role.id);
      clock(`${MONDAY}T07:30`);
      await settings.save(
        shop.owner,
        form(shop, { schedule: starting('07:00') }),
      );
      clock(`${MONDAY}T07:32`);
      await settings.save(shop.owner, form(shop));
      clock(`${MONDAY}T08:40`);
      await marks.checkIn(shop.cashier, NEAR);
      expect(await everywhere(shop, shop.cashier)).toMatchObject({
        status: 'late',
        late_minutes: 40,
      });
      clock('2027-05-04T05:00');
      await job.run(new Date());
      expect(await recordOf(missing, MONDAY)).toMatchObject({
        check_in_at: null,
        expected_start_at: bogota(`${MONDAY}T08:00`),
      });
    });

    it('activa a las 9 y corrige la entrada a las 10: se califica con las 10', async () => {
      const shop = await newStore();
      const early = await hire(shop, 'Beto', shop.role.id);
      clock(`${MONDAY}T09:00`);
      await settings.save(shop.owner, form(shop));
      await accept(shop.cashier);
      await accept(early);
      clock(`${MONDAY}T09:01`);
      await marks.checkIn(early, NEAR);
      clock(`${MONDAY}T09:02`);
      await settings.save(
        shop.owner,
        form(shop, { schedule: starting('10:00') }),
      );
      clock(`${MONDAY}T10:40`);
      await marks.checkIn(shop.cashier, NEAR);
      expect(await everywhere(shop, shop.cashier)).toMatchObject({
        status: 'late',
        late_minutes: 40,
      });
      // Marcó antes de la corrección: no se le dice que no estaba en la lista.
      expect(await everywhere(shop, early)).toMatchObject({
        status: 'unscored',
        unscored_reason: 'partial_day',
      });
    });

    it('suspendida a la hora de entrada: el motivo no culpa a un cambio que nadie hizo', async () => {
      const shop = await openShop();
      await subscribe(shop.id, 'suspended');
      clock(`${MONDAY}T08:05`);
      await job.run(new Date());
      await subscribe(shop.id, 'active');
      clock(`${MONDAY}T09:00`);
      await marks.checkIn(shop.cashier, NEAR);
      const { unscored_reason, today } = await everywhere(shop, shop.cashier);
      expect(unscored_reason).toBe('partial_day');
      expect(today).toContain(
        'la asistencia no estaba disponible a la hora de entrada',
      );
    });

    it('apagar y encender después de marcar: no da una hora de activación posterior a la marca', async () => {
      const shop = await newStore();
      clock(`${MONDAY}T13:33`);
      await settings.save(shop.owner, form(shop));
      await accept(shop.cashier);
      clock(`${MONDAY}T13:34`);
      await marks.checkIn(shop.cashier, NEAR);
      clock(`${MONDAY}T15:00`);
      await settings.save(shop.owner, form(shop, { enabled: false }));
      await settings.save(shop.owner, form(shop));
      expect(await everywhere(shop, shop.cashier)).toMatchObject({
        status: 'unscored',
        unscored_reason: 'partial_day',
      });
    });

    it('apagar y encender antes de la entrada no quita la calificación del día', async () => {
      const shop = await openShop();
      clock(`${MONDAY}T07:00`);
      await settings.save(shop.owner, form(shop, { enabled: false }));
      await settings.save(shop.owner, form(shop));
      clock(`${MONDAY}T08:30`);
      await marks.checkIn(shop.cashier, NEAR);
      expect(await everywhere(shop, shop.cashier)).toMatchObject({
        status: 'late',
        late_minutes: 30,
      });
    });

    it.each([
      ['apagar y encender', [{ enabled: false }, {}]],
      ['cambiar la hora de entrada', [{ schedule: starting('10:00') }]],
      ['quitar el día laboral', [{ schedule: daysOff() }]],
    ] as [string, Partial<SaveAttendanceSettingsDto>[]][])(
      '%s con la entrada ya cerrada conserva la ausencia',
      async (_case, steps) => {
        const shop = await openShop();
        clock(`${MONDAY}T12:00`);
        await job.run(new Date());
        clock(`${MONDAY}T20:30`);
        for (const step of steps) {
          await settings.save(shop.owner, form(shop, step));
        }
        const { absent } = await report.live(shop.owner);
        expect(absent.map(({ user_id }) => user_id)).toEqual([shop.cashier.id]);
        clock('2027-05-04T05:00');
        await job.run(new Date());
        expect(await recordOf(shop.cashier, MONDAY)).toMatchObject({
          check_in_at: null,
          expected_start_at: bogota(`${MONDAY}T08:00`),
        });
      },
    );
  });

  it('tienda inactiva: no acumula ausencias', async () => {
    const shop = await openShop();
    await db.stores.update({
      where: { id: shop.id },
      data: { is_active: false },
    });
    clock('2027-05-06T10:00');
    await job.run(new Date());
    expect(
      await db.attendance_records.count({ where: { store_id: shop.id } }),
    ).toBe(0);
  });

  it('M4 · suspendida por suscripción: no acumula ausencias y al volver se juzga desde el día siguiente', async () => {
    const shop = await openShop();
    await subscribe(shop.id, 'suspended');
    clock('2027-05-03T08:00');
    await job.run(new Date());
    clock('2027-05-04T10:00');
    await job.run(new Date());
    // Se reactiva el martes por la noche, antes de renovar la jornada.
    clock('2027-05-04T22:00');
    await subscribe(shop.id, 'active');
    clock('2027-05-06T10:00');
    await job.run(new Date());
    const days = await db.attendance_records.findMany({
      where: { store_id: shop.id },
    });
    expect(days.map((day) => day.work_date.toISOString().slice(0, 10))).toEqual(
      ['2027-05-05'],
    );
  });

  it('suspendida por suscripción: no se ofrece marcar, y al volver sí', async () => {
    const shop = await openShop();
    clock('2027-05-03T07:30');
    await subscribe(shop.id, 'suspended');
    await expect(marks.status(shop.cashier)).resolves.toMatchObject({
      state: 'off',
      timezone: 'America/Bogota',
    });
    await subscribe(shop.id, 'active');
    await expect(marks.status(shop.cashier)).resolves.toMatchObject({
      state: 'can_check_in',
    });
  });

  it('M4 · suspendida después de la entrada: el día no deja ausentes ni en vivo ni al cerrar', async () => {
    const shop = await openShop();
    clock('2027-05-03T08:00');
    await job.run(new Date());
    await subscribe(shop.id, 'suspended');
    clock('2027-05-03T21:00');
    await expect(report.live(shop.owner)).resolves.toMatchObject({
      absent: [],
    });
    clock('2027-05-04T05:00');
    await job.run(new Date());
    expect(
      await db.attendance_records.count({ where: { store_id: shop.id } }),
    ).toBe(0);
  });

  it('M2 · excluida un día en que llegó tarde: conserva la marca, sin evaluar y sin sumar como tarde', async () => {
    const shop = await openShop();
    clock('2027-05-03T09:00');
    await marks.checkIn(shop.cashier, NEAR);
    const monday = (status?: 'late' | 'unscored' | 'on_time') =>
      report.records(shop.owner, {
        date_from: '2027-05-03',
        date_to: '2027-05-03',
        status,
      });
    await expect(monday()).resolves.toMatchObject({
      data: [{ status: 'late', late_minutes: 60 }],
      summary: { late: 1 },
    });

    clock('2027-05-04T10:00');
    const [exclusion] = await settings.exclude(shop.owner, {
      user_id: shop.cashier.id,
      starts_on: '2027-05-03',
      ends_on: '2027-05-04',
    });
    // Con dos personas excluidas, cada una responde por lo suyo.
    await settings.exclude(shop.owner, { user_id: shop.owner.id });
    await expect(monday()).resolves.toMatchObject({
      data: [
        {
          status: 'unscored',
          late_minutes: 0,
          check_in_at: bogota('2027-05-03T09:00'),
        },
      ],
      summary: { total: 1, late: 0, absent: 0 },
    });
    expect((await monday('late')).total).toBe(0);
    expect((await monday('on_time')).total).toBe(0);
    expect((await monday('unscored')).total).toBe(1);

    // Corregir ese día tampoco la vuelve tarde.
    await expect(
      report.correct(shop.owner, {
        user_id: shop.cashier.id,
        work_date: '2027-05-03',
        check_in: '2027-05-03T09:30',
        reason: 'Marcó mal',
      }),
    ).resolves.toMatchObject({ status: 'unscored', late_minutes: 0 });
    await settings.removeExclusion(shop.owner, exclusion.id);
    await expect(monday()).resolves.toMatchObject({ summary: { late: 1 } });
  });

  it('no se enciende sin punto, sin personas o con un horario imposible', async () => {
    const shop = await newStore();
    clock('2027-05-03T08:00');
    const rejects = (changes: Partial<SaveAttendanceSettingsDto>) =>
      expect(
        settings.save(shop.owner, form(shop, changes)),
      ).rejects.toMatchObject({ errorCode: 'ATTENDANCE_SETTINGS_001' });
    await rejects({ latitude: null });
    await rejects({ role_ids: [] });
    await rejects({ user_ids: [999_999_999] });
    await rejects({
      schedule: defaultSchedule().map((day) => ({
        ...day,
        start: day.weekday === 1 ? '02:00' : '18:00',
        mark_from: day.weekday === 1 ? '01:00' : '17:00',
        mark_until: day.weekday === 1 ? '03:00' : '19:00',
      })),
    });
    await expect(settings.get(shop.owner)).resolves.toMatchObject({
      settings: { enabled: false, auto_close_hours: 16 },
    });
    await expect(
      settings.test(shop.owner, {
        ...NEAR,
        place: { ...PLACE, radius_m: 100 },
      }),
    ).resolves.toMatchObject({ message: 'Estás a 33 m, dentro del rango.' });
  });
});

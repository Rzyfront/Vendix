import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { NoticeDeliveriesService } from '../../notifications/external/notice-deliveries.service';
import { NoticeTargetsService } from '../../notifications/external/notice-targets.service';
import { CloseNoticeSweepJob } from './close-notice-sweep.job';
import { CASH_CLOSE_REPORT_FLOW, CloseNoticeProvider } from './close-notice.provider';

/**
 * QUI-1379 — como dueño, quiero recibir también el cierre que el servidor no
 * alcanzó a avisar, una sola vez, y nunca uno de antes de activar el aviso.
 */
describeDestructiveE2E('Repaso de cierres sin avisar contra Postgres real (QUI-1379)', () => {
  jest.setTimeout(60_000);
  const prisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const sessions = { isBlindClose: async () => false };
  const provider = new CloseNoticeProvider(
    {} as never,
    prisma as never,
    {} as never,
    sessions as never,
    {} as never,
  );
  const staff = {
    classify: async () => new Map(),
    staffUserIds: async () => [],
    adminUserIds: async () => [],
  };
  const deliveries = new NoticeDeliveriesService(
    prisma,
    { get: () => provider } as never,
    new NoticeTargetsService(prisma, staff as never),
    {} as never,
    { resolveFlow: async () => ({ enabled: true }) } as never,
    {} as never,
  );
  const sweep = () => new CloseNoticeSweepJob(prisma, deliveries).handle();
  const run = Date.now();
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  let sequence = 0;

  beforeAll(async () => {
    assertDisposableDatabase();
    await prisma.$connect();
  });
  afterAll(() => prisma.$disconnect());

  async function newStore(options: { flow_since?: Date; recipient_since?: Date } = {}) {
    const tag = `repaso-${run}-${++sequence}`;
    const organization = await db.organizations.create({
      data: { name: tag, slug: tag, email: `${tag}@example.com` },
    });
    const store = await db.stores.create({ data: { name: tag, slug: tag, organization_id: organization.id } });
    const owner_email = `duena-${tag}@example.com`;
    const role = await db.roles.create({ data: { name: 'owner', organization_id: organization.id } });
    const user = await db.users.create({
      data: {
        username: tag,
        email: owner_email,
        password: 'x',
        first_name: 'Dueña',
        last_name: 'Demo',
        state: 'active',
        organization_id: organization.id,
        user_roles: { create: { role_id: role.id } },
      },
    });
    const register = await db.cash_registers.create({ data: { store_id: store.id, name: 'Caja', code: tag.slice(-20) } });
    const flow_since = options.flow_since ?? ago(600);
    await db.store_notification_flows.create({
      data: { store_id: store.id, flow_key: CASH_CLOSE_REPORT_FLOW, enabled: true, updated_at: flow_since },
    });
    const recipients = [`contador-${tag}@example.com`, owner_email];
    for (const address of recipients) {
      await db.notice_recipients.create({
        data: {
          store_id: store.id,
          flow_key: CASH_CLOSE_REPORT_FLOW,
          channel: 'email',
          address,
          status: 'active',
          updated_at: options.recipient_since ?? ago(600),
        },
      });
    }
    const close = (minutes: number, close_notice: object | null = { blind_close: false }) =>
      db.cash_register_sessions.create({
        data: {
          store_id: store.id,
          cash_register_id: register.id,
          opened_by: user.id,
          status: 'closed',
          opening_amount: 0,
          difference: 0,
          closed_at: ago(minutes),
          summary: close_notice ? { close_notice } : {},
        },
      });
    const sent = (source_id: number) =>
      db.notice_recipient_deliveries.findMany({ where: { store_id: store.id, source_id }, orderBy: { id: 'asc' } });
    return { ...store, recipients, close, sent };
  }

  it('recupera el cierre perdido con su modo, una sola vez aunque corra en dos procesos', async () => {
    const store = await newStore();
    const lost = await store.close(10, { blind_close: true });
    await Promise.all([sweep(), sweep()]);
    await sweep();
    const rows = await store.sent(lost.id);
    expect(rows.map((row) => row.address)).toEqual(store.recipients);
    expect(rows.every((row) => (row.payload as { blind_close: boolean }).blind_close)).toBe(true);
  });

  it('no toca un cierre que ya se avisó, ni a mano', async () => {
    const store = await newStore();
    const [automatic, manual] = [await store.close(10), await store.close(10)];
    await deliveries.enqueue(CASH_CLOSE_REPORT_FLOW, store.id, automatic.id, { blind_close: false });
    await deliveries.resend(CASH_CLOSE_REPORT_FLOW, store.id, manual.id, null);
    await sweep();
    expect(await store.sent(automatic.id)).toHaveLength(2);
    expect(await store.sent(manual.id)).toHaveLength(2);
  });

  it('el aviso normal que llega tarde no repite lo que ya recuperó el repaso', async () => {
    const store = await newStore();
    const lost = await store.close(10);
    await sweep();
    await deliveries.enqueue(CASH_CLOSE_REPORT_FLOW, store.id, lost.id, { blind_close: false });
    expect(await store.sent(lost.id)).toHaveLength(2);
  });

  it('no manda cierres recién hechos, viejos, sin marca o de antes de activar el aviso', async () => {
    const store = await newStore();
    const closes = [await store.close(1), await store.close(25 * 60), await store.close(10, null)];
    const later = await newStore({ flow_since: ago(5) });
    const added = await newStore({ recipient_since: ago(5) });
    const before = await later.close(10);
    const earlier = await added.close(10);
    await sweep();
    for (const close of closes) expect(await store.sent(close.id)).toEqual([]);
    expect(await later.sent(before.id)).toEqual([]);
    expect(await added.sent(earlier.id)).toEqual([]);
  });

  it('a los dueños que ya recibieron el correo del cierre ciego no se les repite', async () => {
    const store = await newStore();
    const lost = await store.close(10, { blind_close: true, owners_emailed: true });
    await sweep();
    expect((await store.sent(lost.id)).map((row) => row.address)).toEqual([store.recipients[0]]);
  });
});

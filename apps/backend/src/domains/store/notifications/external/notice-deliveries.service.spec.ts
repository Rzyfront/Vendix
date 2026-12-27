import { RequestContextService } from '@common/context/request-context.service';
import { NoticeDeliveriesService, deliveryState } from './notice-deliveries.service';
import { NoticeTargetsService, NOTICE_BLOCKED } from './notice-targets.service';

const STORE = 5;
const recipient = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  store_id: STORE,
  flow_key: 'demo',
  channel: 'email',
  address: `r${id}@demo.co`,
  user_id: null,
  filters: {},
  status: 'active',
  ...over,
});

function setup(options: { recipients?: any[]; enabled?: boolean; rows?: any[] } = {}) {
  const provider = {
    flow_key: 'demo',
    loadSource: jest.fn().mockResolvedValue({ matches: (f: any) => f.no !== true }),
    adminsOnly: (payload: any) => payload.blind === true,
    resendPayload: jest.fn().mockImplementation(async (_store, previous) => previous ?? { blind: false }),
    content: jest.fn().mockResolvedValue({ subject: 'x' }),
  };
  const recipients = options.recipients ?? [recipient(1)];
  const prisma = {
    notice_recipients: {
      findMany: jest.fn().mockResolvedValue(recipients),
      findFirst: jest.fn().mockImplementation(async ({ where }) => recipients.find((r) => r.id === where.id) ?? null),
    },
    notice_recipient_deliveries: {
      findMany: jest.fn().mockResolvedValue(options.rows ?? []),
      findFirst: jest.fn().mockResolvedValue(null),
      groupBy: jest.fn().mockResolvedValue([]),
      createMany: jest.fn().mockImplementation(async ({ data }) => ({ count: data.length })),
    },
    users: { findMany: jest.fn().mockResolvedValue([{ email: 'Cajero@demo.co', phone: '3001112233' }]) },
  };
  const staff = {
    classify: jest.fn().mockImplementation(async (_store: number, ids: number[]) =>
      new Map(ids.map((id) => [id, { user_id: id, email: `u${id}@demo.co` }])),
    ),
    staffUserIds: jest.fn().mockResolvedValue([10, 20]),
    adminUserIds: jest.fn().mockResolvedValue([10]),
  };
  const sender = { sendNotice: jest.fn().mockResolvedValue({ sent: true, retryable: false, provider_message_id: 'm1' }) };
  const policy = { resolveFlow: jest.fn().mockResolvedValue({ enabled: options.enabled ?? true }) };
  const runner = { runInStoreContext: jest.fn((_store: number, run: () => unknown) => run()) };
  const service = new NoticeDeliveriesService(
    prisma as never,
    { get: (key: string) => (key === 'demo' ? provider : undefined) } as never,
    new NoticeTargetsService(prisma as never, staff as never),
    sender as never,
    policy as never,
    runner as never,
  );
  const created = () => prisma.notice_recipient_deliveries.createMany.mock.calls.flatMap(([arg]) => arg.data);
  return { service, prisma, provider, sender, created };
}

const queued = (over: Record<string, unknown> = {}) => ({
  id: 70, store_id: STORE, recipient_id: 1, flow_key: 'demo', source_id: 9,
  channel: 'email' as const, address: 'r1@demo.co', payload: {}, attempts: 1, ...over,
});

describe('NoticeDeliveriesService (QUI-1379)', () => {
  it('apagado: no encola nada', async () => {
    const { service, prisma } = setup({ enabled: false });
    expect(await service.enqueue('demo', STORE, 9, {})).toBe(0);
    expect(prisma.notice_recipient_deliveries.createMany).not.toHaveBeenCalled();
  });

  it('una fila por destinatario que cumple sus filtros, con llave estable', async () => {
    const { service, created, prisma } = setup({ recipients: [recipient(1), recipient(2, { filters: { no: true } })] });
    await service.enqueue('demo', STORE, 9, {});
    await service.enqueue('demo', STORE, 9, {});
    const rows = created();
    expect(rows.map((row) => row.address)).toEqual(['r1@demo.co', 'r1@demo.co']);
    expect(rows[0].dedupe_key).toBe(rows[1].dedupe_key);
    expect(prisma.notice_recipient_deliveries.createMany.mock.calls[0][0].skipDuplicates).toBe(true);
    expect(prisma.notice_recipients.findMany.mock.calls[0][0].where).toMatchObject({ store_id: STORE, status: 'active' });
  });

  it('a ciegas, el personal que no administra no recibe, ni con su correo o número escritos a mano', async () => {
    const { service, created } = setup({
      recipients: [
        recipient(1, { address: 'user:20', user_id: 20 }),
        recipient(2, { address: 'cajero@demo.co' }),
        recipient(3, { channel: 'whatsapp', address: '+573001112233' }),
        recipient(4, { address: 'user:10', user_id: 10 }),
        recipient(5, { address: 'contador@fuera.co' }),
      ],
    });
    await service.enqueue('demo', STORE, 9, { blind: true });
    expect(created().map((row) => [row.recipient_id, row.status ?? 'pending'])).toEqual([
      [1, 'skipped'], [2, 'skipped'], [3, 'skipped'], [4, 'pending'], [5, 'pending'],
    ]);
  });

  it('sin cierre ciego, el mismo personal sí recibe', async () => {
    const { service, created } = setup({ recipients: [recipient(1, { address: 'user:20', user_id: 20 })] });
    await service.enqueue('demo', STORE, 9, {});
    expect(created()[0]).toMatchObject({ address: 'u20@demo.co' });
    expect(created()[0].status).toBeUndefined();
  });

  it('el primer envío a mano comparte la llave del automático: si coinciden, sale uno solo', async () => {
    const { service, created } = setup();
    await service.enqueue('demo', STORE, 9, {});
    await service.resend('demo', STORE, 9, 3);
    const [automatic, manual] = created();
    expect(manual.dedupe_key).toBe(automatic.dedupe_key);
  });

  it('un encolado tardío solo toma a quien ya estaba en la lista y no repite a quien ya recibió', async () => {
    const { service, created, prisma } = setup({ recipients: [recipient(1), recipient(2)] });
    const as_of = new Date('2027-05-03T23:00:00Z');
    await service.enqueue('demo', STORE, 9, {}, { as_of, skip_emails: new Set(['r1@demo.co']) });
    expect(prisma.notice_recipients.findMany.mock.calls[0][0].where.updated_at).toEqual({ lte: as_of });
    expect(created().map((row) => row.recipient_id)).toEqual([2]);
  });

  it('un reenvío a mano sale con su propia llave', async () => {
    const { service, created, prisma } = setup();
    prisma.notice_recipient_deliveries.groupBy.mockResolvedValue([
      { channel: 'email', address: 'r1@demo.co', _count: { _all: 1 } },
    ]);
    await service.resend('demo', STORE, 9, 3);
    expect(created()[0]).toMatchObject({ requested_by_user_id: 3 });
    expect(created()[0].dedupe_key).toMatch(/:r2$/);
  });

  it('dice qué correos ya tienen su envío guardado, sin contar los omitidos', async () => {
    const { service, prisma, created } = setup({ rows: [{ address: 'R1@demo.co' }] });
    expect([...(await service.enqueuedEmails('demo', STORE, 9, {}))]).toEqual(['r1@demo.co']);
    expect(created()).toHaveLength(1);
    expect(prisma.notice_recipient_deliveries.findMany.mock.calls[0][0].where).toEqual({
      store_id: STORE, flow_key: 'demo', source_id: 9, channel: 'email', requested_by_user_id: null, status: { not: 'skipped' },
    });
    const off = setup({ enabled: false, rows: [{ address: 'r1@demo.co' }] });
    expect((await off.service.enqueuedEmails('demo', STORE, 9, {})).size).toBe(0);
  });

  it('quien está en camino no bloquea a los demás ni recibe dos veces', async () => {
    const rows = [{ status: 'pending', payload: {}, recipient_id: 1 }];
    const both = [recipient(1), recipient(2)];
    const all = setup({ recipients: both, rows });
    await all.service.resend('demo', STORE, 9, 3);
    expect(all.created().map((row) => row.recipient_id)).toEqual([2]);
    await expect(all.service.resend('demo', STORE, 9, 3, 1)).rejects.toMatchObject({ errorCode: 'NOTICE_DELIVERY_IN_PROGRESS' });
    const one = setup({ recipients: [recipient(2)], rows });
    await one.service.resend('demo', STORE, 9, 3, 2);
    expect(one.prisma.notice_recipients.findMany.mock.calls[0][0].where).toMatchObject({ id: 2, store_id: STORE });
    expect(one.created().map((row) => row.recipient_id)).toEqual([2]);
  });

  it('a quien lo acaba de recibir no se le repite; si falló, sí', async () => {
    const both = [recipient(1), recipient(2)];
    const rows = [
      { status: 'sent', payload: {}, recipient_id: 1, sent_at: new Date() },
      { status: 'failed', payload: {}, recipient_id: 2, sent_at: null },
    ];
    const all = setup({ recipients: both, rows });
    await all.service.resend('demo', STORE, 9, 3);
    expect(all.created().map((row) => row.recipient_id)).toEqual([2]);
    await expect(all.service.resend('demo', STORE, 9, 3, 1)).rejects.toMatchObject({ errorCode: 'NOTICE_DELIVERY_WAIT' });
    await expect(setup({ rows: [rows[0]] }).service.resend('demo', STORE, 9, 3)).rejects.toMatchObject({ errorCode: 'NOTICE_DELIVERY_WAIT' });
    const before = setup({ rows: [{ ...rows[0], sent_at: new Date(Date.now() - 6 * 60_000) }] });
    expect(await before.service.resend('demo', STORE, 9, 3, 1)).toBe(1);
  });

  it('el cajero no ve el correo ni el número completos; quien administra la lista, sí', async () => {
    const row = { status: 'sent', recipient: null, requested_by_user_id: null };
    const { service } = setup({
      rows: [
        { ...row, id: 1, channel: 'email', address: 'dueno@demo.co' },
        { ...row, id: 2, channel: 'whatsapp', address: '+573001234567' },
      ],
    });
    const seen = async (permissions: string[]) => {
      const context = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ permissions } as never);
      const list = await service.list(STORE, 'demo', 9);
      context.mockRestore();
      return list.map((send) => send.address);
    };
    expect(await seen(['store:cash_registers:reports', 'store:settings:read'])).toEqual(['d***@demo.co', '***4567']);
    expect(await seen(['store:settings:update'])).toEqual(['dueno@demo.co', '+573001234567']);
  });

  it('el reenvío conserva que el cierre fue a ciegas', async () => {
    const { service } = setup({
      recipients: [recipient(2, { address: 'cajero@demo.co' })],
      rows: [{ status: 'sent', payload: { blind: true } }],
    });
    await expect(service.resend('demo', STORE, 9, 3)).rejects.toMatchObject({ errorCode: 'NOTICE_DELIVERY_NO_RECIPIENTS' });
  });

  it('no reenvía si está apagado, si ya se está enviando o si el registro no es de la tienda', async () => {
    await expect(setup({ enabled: false }).service.resend('demo', STORE, 9, 3)).rejects.toMatchObject({ errorCode: 'NOTICE_DELIVERY_FLOW_OFF' });
    await expect(setup({ rows: [{ status: 'pending', payload: {}, recipient_id: 1 }] }).service.resend('demo', STORE, 9, 3)).rejects.toMatchObject({ errorCode: 'NOTICE_DELIVERY_IN_PROGRESS' });
    const other = setup();
    other.provider.loadSource.mockResolvedValue(null);
    await expect(other.service.resend('demo', STORE, 9, 3)).rejects.toMatchObject({ errorCode: 'NOTICE_DELIVERY_SOURCE_INVALID' });
  });

  it('al entregar vuelve a comprobar: apagado, dado de baja o sin permiso no recibe', async () => {
    const off = setup({ enabled: false });
    expect(await off.service.deliver(queued())).toMatchObject({ status: 'skipped' });
    const gone = setup({ recipients: [] });
    expect(await gone.service.deliver(queued())).toMatchObject({ status: 'skipped' });
    const cashier = setup({ recipients: [recipient(1, { address: 'cajero@demo.co' })] });
    expect(await cashier.service.deliver(queued({ payload: { blind: true } }))).toEqual({
      status: 'skipped', reason: NOTICE_BLOCKED.admins_only,
    });
    for (const { sender } of [off, gone, cashier]) expect(sender.sendNotice).not.toHaveBeenCalled();
  });

  it('entrega con el enlace del propio envío y arma el contenido una sola vez por lote', async () => {
    const { service, sender, provider } = setup({ recipients: [recipient(1), recipient(2)] });
    const contents = new Map();
    expect(await service.deliver(queued(), contents)).toEqual({ status: 'sent', provider_message_id: 'm1' });
    await service.deliver(queued({ id: 71, recipient_id: 2 }), contents);
    expect(provider.content).toHaveBeenCalledTimes(1);
    expect(sender.sendNotice.mock.calls[0][3]).toEqual({ kind: 'detail', store_id: STORE, id: 70 });
  });

  it('un enlace solo lee el envío de su tienda y de un destinatario activo', async () => {
    const { service, prisma } = setup();
    expect(await service.detail({ kind: 'detail', store_id: 6, id: 70 })).toBeNull();
    expect(prisma.notice_recipient_deliveries.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 70, store_id: 6, recipient: { store_id: 6, status: 'active' },
    });
  });

  it.each([
    [{ status: 'pending', error: null, delivered_at: null }, 'sending'],
    [{ status: 'pending', error: 'x', delivered_at: null }, 'retrying'],
    [{ status: 'sent', error: null, delivered_at: null }, 'sent'],
    [{ status: 'sent', error: null, delivered_at: new Date() }, 'delivered'],
    [{ status: 'failed', error: 'x', delivered_at: null }, 'failed'],
  ])('estado visible de %j', (row, state) => {
    expect(deliveryState(row as never)).toBe(state);
  });
});

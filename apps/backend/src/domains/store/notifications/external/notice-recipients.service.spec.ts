import { RequestContextService } from '@common/context/request-context.service';
import { NoticeRecipientsService } from './notice-recipients.service';

const STORE = 5;

function setup(options: { previous?: any; whatsapp?: string; staff_id?: number | null; sentToday?: number; permissions?: string[]; blind?: boolean } = {}) {
  let row: any = options.previous ?? null;
  const prisma = {
    notice_recipients: {
      findUnique: jest.fn().mockImplementation(async () => options.previous ?? null),
      findFirst: jest.fn().mockImplementation(async ({ where }) =>
        row && row.store_id === where.store_id && (where.status?.not !== row.status) ? { ...row, user: null } : null),
      count: jest.fn().mockImplementation(async ({ where }) =>
        where.confirmation_sent_at ? (options.sentToday ?? 0) : where.id ? (row?.status === where.status || !where.status ? 1 : 0) : 0),
      create: jest.fn().mockImplementation(async ({ data }) => (row = { id: 1, confirmation_count: 0, ...data })),
      update: jest.fn().mockImplementation(async ({ data }) => (row = { ...row, ...data })),
      updateMany: jest.fn().mockImplementation(async ({ where, data }) => {
        const wanted = where.status?.in ?? (where.status ? [where.status] : null);
        if (!row || row.store_id !== where.store_id || (wanted && !wanted.includes(row.status))) return { count: 0 };
        row = { ...row, ...data };
        return { count: 1 };
      }),
    },
    notice_recipient_deliveries: {
      groupBy: jest.fn().mockResolvedValue([]),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const provider = {
    what: 'algo',
    whatsapp_template: {},
    normalizeFilters: jest.fn(async (_s: number, raw: unknown) => raw),
    resendPayload: jest.fn(async () => ({ blind: options.blind === true })),
    adminsOnly: (payload: any) => payload.blind === true,
  };
  const sender = {
    sendConfirmation: jest.fn().mockResolvedValue({ sent: true, retryable: false, provider_message_id: 'c1' }),
    sendNotice: jest.fn().mockResolvedValue({ sent: true, retryable: false }),
  };
  const targets = {
    staffMember: jest.fn().mockResolvedValue({ user_id: 20, email: 'ana@demo.co' }),
    staffByEmail: jest.fn().mockResolvedValue(options.staff_id ?? null),
    resolve: jest.fn().mockImplementation(async (_s, rows, admins_only) =>
      new Map(rows.map((r: any) => [r.id, { address: r.address, blocked: admins_only ? 'solo administradores' : null }]))),
  };
  const whatsapp = {
    status: jest.fn().mockResolvedValue({ state: options.whatsapp ?? 'ready', templates: [] }),
    prepare: jest.fn(),
  };
  const redis = { set: jest.fn().mockResolvedValue('OK'), multi: () => ({ incr: () => ({ expire: () => ({ exec: async () => [[null, 1]] }) }) }) };
  const service = new NoticeRecipientsService(
    prisma as never,
    { provider: () => provider, content: jest.fn().mockResolvedValue({}) } as never,
    targets as never,
    sender as never,
    whatsapp as never,
    redis as never,
    { log: jest.fn() } as never,
  );
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: STORE, user_id: 3, permissions: options.permissions ?? ['store:settings:update'],
  } as never);
  return { service, prisma, sender, whatsapp, current: () => row };
}

afterEach(() => jest.restoreAllMocks());

describe('NoticeRecipientsService (QUI-1379)', () => {
  it('un correo ajeno queda por confirmar y solo recibe la confirmación', async () => {
    const { service, sender, current } = setup();
    const view = await service.create({ flow_key: 'demo', channel: 'email', address: ' Contador@Fuera.co ' });
    expect(view).toMatchObject({ status: 'pending', address: 'contador@fuera.co' });
    expect(sender.sendConfirmation).toHaveBeenCalledTimes(1);
    expect(sender.sendNotice).not.toHaveBeenCalled();
    expect(current().confirmation_message_id).toBe('c1');
  });

  it('una persona de la tienda recibe de una vez, también si se escribe su correo', async () => {
    const chosen = setup();
    expect(await chosen.service.create({ flow_key: 'demo', user_id: 20 })).toMatchObject({ status: 'active' });
    const typed = setup({ staff_id: 20 });
    await typed.service.create({ flow_key: 'demo', channel: 'email', address: 'ana@demo.co' });
    expect(typed.current()).toMatchObject({ status: 'active', address: 'user:20', user_id: 20 });
    expect(typed.sender.sendConfirmation).not.toHaveBeenCalled();
  });

  it('a ciegas dice en la lista que a esa persona no le llega', async () => {
    const { service } = setup({ blind: true });
    expect(await service.create({ flow_key: 'demo', user_id: 20 })).toMatchObject({ status: 'active', blocked: 'solo administradores' });
    expect(await setup().service.create({ flow_key: 'demo', user_id: 20 })).toMatchObject({ blocked: null });
  });

  it('quien se dio de baja tiene que volver a aceptar, aunque sea de la tienda', async () => {
    const { service, sender } = setup({
      previous: { id: 1, store_id: STORE, flow_key: 'demo', channel: 'email', address: 'user:20', status: 'opted_out', opted_out_at: new Date(), confirmation_count: 0 },
    });
    expect(await service.create({ flow_key: 'demo', user_id: 20 })).toMatchObject({ status: 'pending' });
    expect(sender.sendConfirmation).toHaveBeenCalledTimes(1);
  });

  it('sin WhatsApp listo no agrega el número', async () => {
    const { service, prisma } = setup({ whatsapp: 'not_connected' });
    await expect(service.create({ flow_key: 'demo', channel: 'whatsapp', address: '3001234567' })).rejects.toMatchObject({ errorCode: 'NOTICE_RECIPIENT_WHATSAPP_NOT_READY' });
    expect(prisma.notice_recipients.create).not.toHaveBeenCalled();
  });

  it('guarda el número en formato internacional', async () => {
    const { service, current } = setup();
    await service.create({ flow_key: 'demo', channel: 'whatsapp', address: '300 123 4567' });
    expect(current().address).toBe('+573001234567');
  });

  it.each(['no-es-correo', ''])('rechaza el correo %p', async (address) => {
    await expect(setup().service.create({ flow_key: 'demo', channel: 'email', address })).rejects.toMatchObject({ errorCode: 'NOTICE_RECIPIENT_ADDRESS_INVALID' });
  });

  it('limita las confirmaciones: por dirección y por tienda en el día', async () => {
    const spent = { id: 1, store_id: STORE, flow_key: 'demo', channel: 'email', address: 'a@b.co', status: 'removed', confirmation_count: 5 };
    await expect(setup({ previous: spent }).service.create({ flow_key: 'demo', channel: 'email', address: 'a@b.co' })).rejects.toMatchObject({ errorCode: 'NOTICE_RECIPIENT_CONFIRMATION_LIMIT' });
    await expect(setup({ sentToday: 30 }).service.create({ flow_key: 'demo', channel: 'email', address: 'a@b.co' })).rejects.toMatchObject({ errorCode: 'NOTICE_RECIPIENT_CONFIRMATION_LIMIT' });
  });

  it('si la confirmación no sale, lo muestra y deja repetirla', async () => {
    const { service, sender, current } = setup();
    sender.sendConfirmation.mockRejectedValue(new Error('boom'));
    const view = await service.create({ flow_key: 'demo', channel: 'email', address: 'a@b.co' });
    expect(view.confirmation_error).toBe('No se pudo enviar la confirmación.');
    expect(current().confirmation_sent_at).toBeNull();
  });

  it('confirma solo desde pendiente y nunca a través de otra tienda', async () => {
    const base = { id: 1, store_id: STORE, flow_key: 'demo', channel: 'email', address: 'a@b.co' };
    const pending = setup({ previous: { ...base, status: 'pending' } });
    expect(await pending.service.confirm({ kind: 'confirm', store_id: 6, id: 1 })).toBe(false);
    expect(await pending.service.confirm({ kind: 'confirm', store_id: STORE, id: 1 })).toBe(true);
    const removed = setup({ previous: { ...base, status: 'removed' } });
    expect(await removed.service.confirm({ kind: 'confirm', store_id: STORE, id: 1 })).toBe(false);
  });

  it('la baja lo saca de la lista', async () => {
    const { service, current } = setup({ previous: { id: 1, store_id: STORE, status: 'active', address: 'a@b.co' } });
    expect(await service.stop({ kind: 'stop', store_id: STORE, id: 1 })).toBe(true);
    expect(current()).toMatchObject({ status: 'opted_out', opted_out_at: expect.any(Date) });
  });

  it('la prueba no sale a quien no ha confirmado', async () => {
    const { service, sender } = setup({ previous: { id: 1, store_id: STORE, flow_key: 'demo', channel: 'email', status: 'pending', address: 'a@b.co' } });
    await expect(service.test(1)).rejects.toMatchObject({ errorCode: 'NOTICE_RECIPIENT_NOT_CONFIRMED' });
    expect(sender.sendNotice).not.toHaveBeenCalled();
  });

  it('mandar plantillas a aprobación pide el permiso de plantillas', async () => {
    const denied = setup();
    await expect(denied.service.prepareWhatsapp('demo')).rejects.toMatchObject({ errorCode: 'AUTH_PERM_001' });
    expect(denied.whatsapp.prepare).not.toHaveBeenCalled();
    const allowed = setup({ permissions: ['store:social_sales:manage'], whatsapp: 'missing_templates' });
    await allowed.service.prepareWhatsapp('demo');
    expect(allowed.whatsapp.prepare).toHaveBeenCalledTimes(1);
  });
});

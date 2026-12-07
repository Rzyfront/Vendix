import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ArCollectionActivityService } from './ar-collection-activity.service';

const AR = { id: 5, store_id: 1, organization_id: 9, customer_id: 7 };

function build(opts: { ar?: typeof AR | null; manual?: any[]; reminders?: any[] } = {}) {
  const unscoped = {
    ar_collection_activities: { findMany: jest.fn().mockResolvedValue(opts.manual ?? []) },
    credit_installment_reminder_logs: { findMany: jest.fn().mockResolvedValue(opts.reminders ?? []) },
  };
  const prisma = {
    accounts_receivable: {
      findFirst: jest.fn().mockResolvedValue(opts.ar === undefined ? AR : opts.ar),
    },
    ar_collection_activities: {
      create: jest.fn(async ({ data }) => ({ id: 1, ...data })),
      findMany: jest.fn().mockResolvedValue([]),
    },
    store_settings: {
      findFirst: jest.fn().mockResolvedValue({ settings: {}, stores: { timezone: 'America/Bogota' } }),
    },
    withoutScope: () => unscoped,
  };
  return { service: new ArCollectionActivityService(prisma as any), prisma, unscoped };
}

describe('ArCollectionActivityService (QUI-1113)', () => {
  afterEach(() => jest.useRealTimers());

  it('registra la gestión con fecha, usuario, canal y resultado', async () => {
    const { service, prisma } = build();

    await service.create(
      5,
      { channel: 'phone_call', result: 'contacted', contacted_at: '2026-12-01T15:00:00.000Z', notes: '  Pagará el viernes ' },
      42,
    );

    expect(prisma.ar_collection_activities.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        store_id: 1,
        organization_id: 9,
        accounts_receivable_id: 5,
        channel: 'phone_call',
        direction: 'outbound',
        result: 'contacted',
        notes: 'Pagará el viernes',
        contacted_at: new Date('2026-12-01T15:00:00.000Z'),
        outside_legal_window: false,
        legal_window_reason: null,
        created_by_user_id: 42,
      }),
    });
  });

  it('un contacto saliente un domingo queda registrado y marcado fuera de la ley', async () => {
    const { service, prisma } = build();

    await service.create(5, { channel: 'whatsapp', result: 'message_sent', contacted_at: '2026-11-29T15:00:00.000Z' }, 42);

    expect(prisma.ar_collection_activities.create.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ outside_legal_window: true, legal_window_reason: 'sunday' }),
    );
  });

  it('un segundo contacto saliente el mismo día queda marcado', async () => {
    const { service, prisma } = build({
      manual: [{ contacted_at: new Date('2026-12-01T13:00:00.000Z'), channel: 'phone_call' }],
    });

    await service.create(5, { channel: 'phone_call', result: 'no_answer', contacted_at: '2026-12-01T16:00:00.000Z' }, 42);

    expect(prisma.ar_collection_activities.create.mock.calls[0][0].data.legal_window_reason).toBe(
      'already_contacted_today',
    );
  });

  it('cuando el cliente se comunica (entrante) no aplica la restricción', async () => {
    const { service, prisma } = build();

    await service.create(
      5,
      { channel: 'phone_call', direction: 'inbound', result: 'contacted', contacted_at: '2026-11-29T15:00:00.000Z' },
      42,
    );

    expect(prisma.ar_collection_activities.create.mock.calls[0][0].data.outside_legal_window).toBe(false);
  });

  it('rechaza un contacto con fecha futura y un compromiso de pago sin fecha', async () => {
    const { service } = build();
    const future = new Date(Date.now() + 3600_000).toISOString();

    await expect(service.create(5, { channel: 'sms', result: 'message_sent', contacted_at: future }, 42)).rejects.toThrow(
      BadRequestException,
    );
    await expect(service.create(5, { channel: 'sms', result: 'promise_to_pay' }, 42)).rejects.toThrow(
      'Indica la fecha en que el cliente se compromete a pagar.',
    );
  });

  it('una cuenta ajena a la tienda responde 404 y no registra nada', async () => {
    const { service, prisma } = build({ ar: null });

    await expect(service.list(5)).rejects.toThrow(NotFoundException);
    await expect(service.create(5, { channel: 'sms', result: 'message_sent' }, 42)).rejects.toThrow(NotFoundException);
    expect(prisma.ar_collection_activities.create).not.toHaveBeenCalled();
  });

  it('el estado legal cuenta los correos automáticos de la semana', async () => {
    const { service, unscoped } = build({
      reminders: [{ sent_at: new Date('2026-12-01T13:00:00.000Z') }],
    });

    const policy = await service.contactPolicy(1, 7, new Date('2026-12-01T16:00:00.000Z'));

    expect(policy.window.allowed).toBe(true);
    expect(policy.contacted_today).toBe(true);
    expect(policy.week_channels).toEqual(['email']);
    expect(unscoped.ar_collection_activities.findMany.mock.calls[0][0].where).toEqual(
      expect.objectContaining({ store_id: 1, direction: 'outbound', accounts_receivable: { customer_id: 7 } }),
    );
  });
});

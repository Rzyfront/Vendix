import { BadRequestException } from '@nestjs/common';
import { RequestContext, RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { ServiceRemindersService } from './service-reminders.service';
import { OutboundEmailContext } from '../../../email/outbound-log/outbound-email-context';

describe('ServiceRemindersService — envío (punto 7 review)', () => {
  const context: RequestContext = { store_id: 1, user_id: 5, is_super_admin: false, is_owner: false };
  let service: ServiceRemindersService;
  let prisma: Record<string, any>;
  let email: { sendEmail: jest.Mock };
  const record = jest.fn();

  const ctx: any = {
    row: {
      customer: { name: 'Ana', email: 'ana@test.com', phone: '3001234567' },
      service: { name: 'Corte', recurrence_interval_days: 30 },
      service_date: new Date('2026-09-01T00:00:00.000Z'),
      days_since: 30,
    },
    subjectPhrase: null,
    storeName: 'Tienda',
    tz: 'America/Bogota',
  };

  beforeEach(() => {
    prisma = {
      service_reminder_logs: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    email = { sendEmail: jest.fn() };
    service = new ServiceRemindersService(
      prisma as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      email as any,
      // Flow on, no store template: the sender asks for the default email.
      { send: jest.fn().mockResolvedValue({ send_default_email: true, email: null, whatsapp: null }) } as any,
      { record } as any,
    );
    jest.spyOn(service as any, 'contextForLog').mockResolvedValue(ctx);
  });

  it('generar el enlace de WhatsApp no marca el recordatorio como enviado', async () => {
    const result = await RequestContextService.runIsolated(context, () => service.whatsappLink(9));
    expect(result.url).toContain('https://wa.me/573001234567?text=');
    expect(prisma.service_reminder_logs.updateMany).not.toHaveBeenCalled();
  });

  it('marca enviado cuando el correo se entrega (success)', async () => {
    email.sendEmail.mockResolvedValue({ success: true });
    const result = await RequestContextService.runIsolated(context, () => service.sendEmail(9));
    expect(result.success).toBe(true);
    expect(prisma.service_reminder_logs.updateMany).toHaveBeenCalledWith({
      where: { id: 9, store_id: 1 },
      data: { status: 'sent', channel: 'email', sent_at: expect.any(Date) },
    });
  });

  it('con plantilla encendida pasa la reserva del servicio al resolver (booking.*)', async () => {
    const templates = {
      send: jest.fn().mockResolvedValue({
        send_default_email: false,
        email: { sent: true, channel: 'email' },
        whatsapp: null,
      }),
    };
    service = new ServiceRemindersService(
      prisma as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      email as any,
      templates as any,
      {} as any,
    );
    jest
      .spyOn(service as any, 'contextForLog')
      .mockResolvedValue({ ...ctx, row: { ...ctx.row, customer: { ...ctx.row.customer, id: 3 }, service: { ...ctx.row.service, id: 11 }, source_order_id: 40 }, bookingId: 77 });
    const result = await RequestContextService.runIsolated(context, () => service.sendEmail(9));
    expect(result.success).toBe(true);
    expect(templates.send).toHaveBeenCalledWith(
      expect.objectContaining({
        storeId: 1,
        flow_key: 'service_reminder',
        context: { customer_id: 3, product_id: 11, order_id: 40, booking_id: 77 },
      }),
    );
    expect(email.sendEmail).not.toHaveBeenCalled();
  });

  it('QUI-1198: el correo fijo queda en la Bandeja como «Mensaje directo» del asesor', async () => {
    email.sendEmail.mockResolvedValue({ success: true });
    await RequestContextService.runIsolated(context, () => service.sendEmail(9));
    expect(email.sendEmail.mock.calls[0][5]).toEqual({
      outbound_log: {
        store_id: 1,
        origin: 'direct',
        origin_key: 'service_reminder',
        sent_by_user_id: 5,
      },
    });
  });

  it('QUI-1198: con plantilla, el envío corre dentro del mismo contexto de Bandeja', async () => {
    let seen: unknown;
    // QUI-1196: the flow sender runs inside the same inbox context.
    const templates = {
      send: jest.fn().mockImplementation(async () => {
        seen = OutboundEmailContext.current();
        return { send_default_email: false, email: { sent: true, channel: 'email' }, whatsapp: null };
      }),
    };
    service = new ServiceRemindersService(
      prisma as unknown as StorePrismaService,
      {} as any,
      {} as any,
      {} as any,
      email as any,
      templates as any,
      {} as any,
    );
    jest
      .spyOn(service as any, 'contextForLog')
      .mockResolvedValue({ ...ctx, row: { ...ctx.row, customer: { ...ctx.row.customer, id: 3 } } });
    await RequestContextService.runIsolated(context, () => service.sendEmail(9));
    expect(seen).toEqual({
      store_id: 1,
      origin: 'direct',
      origin_key: 'service_reminder',
      customer_id: 3,
      sent_by_user_id: 5,
    });
  });

  it('no marca enviado y lanza cuando el proveedor rechaza el correo', async () => {
    email.sendEmail.mockResolvedValue({ success: false, error: 'quota' });
    await expect(RequestContextService.runIsolated(context, () => service.sendEmail(9))).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.service_reminder_logs.updateMany).not.toHaveBeenCalled();
  });

  it('asignar el cliente queda en el historial de la orden, y solo si se asignó', async () => {
    const tx = { orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } };
    prisma.users = { findFirst: jest.fn().mockResolvedValue({ id: 3 }) };
    prisma.$transaction = jest.fn((work: (client: typeof tx) => unknown) => work(tx));
    jest.spyOn(service as any, 'resolveRow').mockResolvedValue(ctx);
    record.mockClear();
    const assign = () =>
      RequestContextService.runIsolated({ ...context, organization_id: 7 }, () =>
        service.registryAssignCustomer({ source_order_id: 40, product_id: 11, customer_id: 3 }),
      );
    await assign();
    expect(record).toHaveBeenCalledWith(tx, {
      orderId: 40,
      storeId: 1,
      organizationId: 7,
      type: 'customer_changed',
      payload: { from_customer_id: null, to_customer_id: 3 },
    });

    tx.orders.updateMany.mockResolvedValue({ count: 0 });
    await expect(assign()).rejects.toBeInstanceOf(BadRequestException);
    expect(record).toHaveBeenCalledTimes(1);
  });
});

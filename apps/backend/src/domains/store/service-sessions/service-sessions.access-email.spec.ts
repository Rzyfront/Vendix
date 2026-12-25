import { ServiceSessionsService } from './service-sessions.service';

/**
 * QUI-1196 §4.5 (D39) · «Acceso a la sesión de servicio» is locked: the access
 * link always goes out. A store template that carries
 * `{{service_session.url}}` replaces the default email; without a template,
 * or when the template cannot go out, the default email goes as before. The
 * delivery row records the result either way.
 */
const STORE = 7;
const ISSUED = { id: 50, access_token_id: 3, access_token: 'tok/abc' };
const URL_SENT = 'https://tienda.test/seguimiento-servicio/tok%2Fabc';

function build(templated: { sent: boolean; provider_message_id?: string } | null | undefined) {
  const prisma = {
    service_session_email_deliveries: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue({ id: 9, recipient: 'ana@shop.co' }),
    },
    service_sessions: {
      findFirst: jest.fn().mockResolvedValue({ booking_id: 31, booking: { customer_id: 12 } }),
    },
    domain_settings: { findFirst: jest.fn().mockResolvedValue({ hostname: 'tienda.test' }) },
    stores: { findFirst: jest.fn().mockResolvedValue({ name: 'Taller Sol' }) },
  };
  const email = { sendEmail: jest.fn().mockResolvedValue({ success: true, messageId: 'default-1' }) };
  const customerFlows =
    templated === undefined
      ? undefined
      : {
          send: jest.fn().mockResolvedValue({
            send_default_email: !templated?.sent,
            email: templated ? { channel: 'email', ...templated } : null,
            whatsapp: null,
          }),
        };
  const none = {} as never;
  const service = new ServiceSessionsService(
    prisma as never,
    none,
    none,
    none,
    none,
    email as never,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    none,
    customerFlows as never,
    none,
  );
  const attempt = () =>
    (service as unknown as {
      sendAccessEmailAttempt(storeId: number, issued: typeof ISSUED): Promise<string>;
    }).sendAccessEmailAttempt(STORE, ISSUED);
  const finalUpdate = () => prisma.service_session_email_deliveries.updateMany.mock.calls.at(-1)?.[0];
  return { attempt, email, customerFlows, finalUpdate, prisma };
}

describe('ServiceSessionsService — access email with the store template (QUI-1196 §4.5)', () => {
  it('a template with the link goes out instead of the default email and is recorded as sent', async () => {
    const { attempt, email, customerFlows, finalUpdate } = build({ sent: true, provider_message_id: 'tpl-1' });

    await expect(attempt()).resolves.toBe('sent');

    expect(customerFlows!.send).toHaveBeenCalledWith({
      storeId: STORE,
      flow_key: 'service_session_link',
      recipient: { email: 'ana@shop.co' },
      // The booking of the session and its customer fill the tokens the flow offers.
      context: { customer_id: 12, booking_id: 31, extra: { service_session: { url: URL_SENT } } },
      // QUI-1198: recorded in the inbox without the private link.
      outbound_log: { origin: 'notification', origin_key: 'service_session_link', protected_content: true },
    });
    expect(email.sendEmail).not.toHaveBeenCalled();
    expect(finalUpdate()).toMatchObject({
      where: { id: 9, store_id: STORE, status: 'sending' },
      data: { status: 'sent', provider_message_id: 'tpl-1', last_error: null },
    });
  });

  it('a session without a booking sends only the link and the store data', async () => {
    const { attempt, customerFlows, prisma } = build({ sent: true, provider_message_id: 'tpl-2' });
    prisma.service_sessions.findFirst.mockResolvedValueOnce({ booking_id: null, booking: null });

    await expect(attempt()).resolves.toBe('sent');

    expect(prisma.service_sessions.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: ISSUED.id, store_id: STORE } }),
    );
    expect(customerFlows!.send).toHaveBeenCalledWith(
      expect.objectContaining({
        recipient: { email: 'ana@shop.co' },
        context: { customer_id: null, booking_id: null, extra: { service_session: { url: URL_SENT } } },
      }),
    );
  });

  it.each([
    ['no template assigned', null],
    ['the template could not go out (e.g. without the link)', { sent: false }],
  ])('%s: the default email goes out as before', async (_label, templated) => {
    const { attempt, email, finalUpdate } = build(templated);

    await expect(attempt()).resolves.toBe('sent');

    expect(email.sendEmail).toHaveBeenCalledTimes(1);
    expect(email.sendEmail.mock.calls[0][0]).toBe('ana@shop.co');
    expect(email.sendEmail.mock.calls[0][1]).toBe('Seguimiento de tu servicio en Taller Sol');
    expect(email.sendEmail.mock.calls[0][2]).toContain(URL_SENT);
    expect(finalUpdate()).toMatchObject({ data: { status: 'sent', provider_message_id: 'default-1' } });
  });

  it('a failed read of the session never leaves the delivery in «sending»: the default email goes out', async () => {
    const { attempt, email, customerFlows, finalUpdate, prisma } = build(null);
    prisma.service_sessions.findFirst.mockRejectedValueOnce(new Error('db down'));

    await expect(attempt()).resolves.toBe('sent');

    expect(customerFlows!.send).not.toHaveBeenCalled();
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
    expect(finalUpdate()).toMatchObject({ data: { status: 'sent', provider_message_id: 'default-1' } });
  });

  it('a provider exception on the default email marks the delivery failed', async () => {
    const { attempt, email, finalUpdate } = build(null);
    email.sendEmail.mockRejectedValueOnce(new Error('smtp down'));

    await expect(attempt()).resolves.toBe('failed');

    expect(finalUpdate()).toMatchObject({ data: { status: 'failed', last_error: 'smtp down' } });
  });
});

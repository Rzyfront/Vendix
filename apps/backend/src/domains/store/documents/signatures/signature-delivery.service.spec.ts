jest.mock('../../../../messaging/messaging.service', () => ({ MessagingService: class {} }));
jest.mock('../../../../email/email.service', () => ({ EmailService: class {} }));

import { SignatureDeliveryService } from './signature-delivery.service';

/** QUI-1198 r3 H4: a signer of the store's own team never lands in the inbox. */
describe('SignatureDeliveryService inbox context', () => {
  function build() {
    const base = {
      users: { count: jest.fn().mockResolvedValue(1) },
      organizations: { count: jest.fn().mockResolvedValue(0) },
    };
    const prisma = { withoutScope: () => base };
    const email = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
    const service = new SignatureDeliveryService(prisma as never, email as never, {} as never);
    return { service, base, email };
  }
  const signer = {
    id: 1,
    name: 'Ana',
    method: 'otp_email' as const,
    email: 'ana@tienda.co',
    phone: null,
  };

  it('the signing link carries the staff exclusion of its store, and still hides the link', async () => {
    const { service, base, email } = build();
    await service.sendLink(signer, {
      store_id: 10,
      store_name: 'Tienda',
      document_title: 'Contrato',
      url: 'https://t.co/firmar/x',
      expires_at: new Date('2027-01-01T00:00:00Z'),
    });
    const log = email.sendEmail.mock.calls[0][5].outbound_log;
    expect(log).toMatchObject({ store_id: 10, origin_key: 'signature_link', protected_content: true });
    await expect(log.exclude_recipient('Ana@Tienda.co')).resolves.toBe(true);
    expect(base.users.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        organizations: { stores: { some: { id: 10 } } },
        email: 'ana@tienda.co',
      }),
    });
  });

  it('the one-time code carries the same staff exclusion', async () => {
    const { service, base, email } = build();
    base.users.count.mockResolvedValue(0);
    await service.sendOtp(signer, { store_id: 10, store_name: 'Tienda', code: '123456' });
    const log = email.sendEmail.mock.calls[0][5].outbound_log;
    expect(log).toMatchObject({ origin_key: 'signature_otp', protected_content: true });
    await expect(log.exclude_recipient('cliente@b.co')).resolves.toBe(false);
  });
});

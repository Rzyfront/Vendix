import { OutboundEmailCustomerLinkListener } from './outbound-email-customer-link.listener';

function build(updateMany = jest.fn().mockResolvedValue({ count: 1 })) {
  const prisma = { crm_conversations: { updateMany } };
  return { listener: new OutboundEmailCustomerLinkListener(prisma as never), updateMany };
}

describe('OutboundEmailCustomerLinkListener (QUI-1198)', () => {
  it('links only the unlinked email conversations of that store and address', async () => {
    const { listener, updateMany } = build();
    await listener.handleCustomerCreated({ store_id: 7, customer_id: 55, email: '  Ana@Correo.CO ' });
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { store_id: 7, channel: 'email', contact_address: 'ana@correo.co', customer_id: null },
      data: { customer_id: 55 },
    });
  });

  it('is idempotent: a second event changes nothing (only customer_id null rows match)', async () => {
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 2 }).mockResolvedValueOnce({ count: 0 });
    const { listener } = build(updateMany);
    const payload = { store_id: 7, customer_id: 55, email: 'ana@correo.co' };
    await listener.handleCustomerCreated(payload);
    await listener.handleCustomerCreated(payload);
    expect(updateMany.mock.calls[1][0].where.customer_id).toBeNull();
  });

  it.each([
    ['no email', { store_id: 7, customer_id: 55, email: null }],
    ['invalid email', { store_id: 7, customer_id: 55, email: 'no-es-correo' }],
    ['no store', { store_id: 0, customer_id: 55, email: 'ana@correo.co' }],
    ['no customer', { store_id: 7, customer_id: 0, email: 'ana@correo.co' }],
  ])('does nothing with %s', async (_name, payload) => {
    const { listener, updateMany } = build();
    await listener.handleCustomerCreated(payload);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('never throws back into the emitter when the database fails', async () => {
    const { listener } = build(jest.fn().mockRejectedValue(new Error('db down')));
    await expect(
      listener.handleCustomerCreated({ store_id: 7, customer_id: 55, email: 'ana@correo.co' }),
    ).resolves.toBeUndefined();
  });
});

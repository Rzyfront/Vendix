import { CustomersService } from './customers.service';

/**
 * QUI-1217 · the two permissions of the customer forms (admin, POS, import)
 * are recorded with their history. Spec: odd/tasks/crm-permiso-whatsapp.md S1, S3.
 */
describe('CustomersService consent (QUI-1217)', () => {
  const createService = () => {
    const prisma = {
      users: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockImplementation(async ({ data }) => ({ id: 10, ...data })),
      },
      price_tiers: { findFirst: jest.fn() },
      store_users: {
        update: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn().mockResolvedValue({
          id: 55,
          whatsapp_consent: 'unknown',
          sms_consent: 'unknown',
          email_consent: 'unknown',
          ai_ads_consent: 'unknown',
        }),
      },
      crm_consent_events: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      withoutScope: jest.fn(),
    };
    prisma.withoutScope.mockReturnValue(prisma);
    const service = new CustomersService(prisma as never, {} as never);
    jest.spyOn(service, 'findOne').mockResolvedValue({
      id: 10,
      organization_id: 3,
      document_type: null,
      document_number: null,
      first_name: 'Ana',
      last_name: 'Diaz',
      person_type: null,
    } as never);
    return { service, prisma };
  };

  it('editing a customer from the POS records the permissions with their origin', async () => {
    const { service, prisma } = createService();
    await service.update(2, 10, {
      first_name: 'Ana',
      contact_consent: false,
      smart_ads_consent: true,
      consent_source: 'pos',
    });

    expect(prisma.store_users.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: 2, user_id: 10 } }),
    );
    expect(prisma.store_users.update).toHaveBeenCalledWith({
      where: { id: 55 },
      data: expect.objectContaining({
        whatsapp_consent: 'opted_out',
        sms_consent: 'opted_out',
        email_consent: 'opted_out',
        ai_ads_consent: 'opted_in',
        consent_source: 'pos',
      }),
    });
    const events = prisma.crm_consent_events.createMany.mock.calls[0][0].data;
    expect(events.map((e: { consent: string }) => e.consent)).toEqual(['whatsapp', 'sms', 'email', 'ai_ads']);
    expect(events.every((e: { source: string; store_id: number }) => e.source === 'pos' && e.store_id === 2)).toBe(true);
  });

  it('without a declared origin the admin form is the origin', async () => {
    const { service, prisma } = createService();
    await service.update(2, 10, { first_name: 'Ana', contact_consent: true });
    expect(prisma.crm_consent_events.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([expect.objectContaining({ consent: 'whatsapp', source: 'customer_form' })]),
    });
  });

  it('editing without permission fields leaves them untouched (as before)', async () => {
    const { service, prisma } = createService();
    await service.update(2, 10, { first_name: 'Ana' });
    expect(prisma.store_users.findFirst).not.toHaveBeenCalled();
    expect(prisma.crm_consent_events.createMany).not.toHaveBeenCalled();
    expect(prisma.users.update).toHaveBeenCalled();
  });
});

import { PlatformDianEventsService } from './platform-dian-events.service';

/**
 * QUI-913: platform invoices live in `fiscal_transmissions`, not in `invoices`,
 * so RADIAN events cannot be registered or listed for them yet. The endpoints
 * must say so explicitly instead of blaming the organization.
 */
describe('PlatformDianEventsService — platform rail without RADIAN support', () => {
  function build(opts: { invoice: unknown; transmission: unknown }) {
    const prisma: any = {
      invoices: { findFirst: jest.fn().mockResolvedValue(opts.invoice) },
      fiscal_transmissions: {
        findFirst: jest.fn().mockResolvedValue(opts.transmission),
      },
      dian_document_events: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const svc = new PlatformDianEventsService(
      { withoutScope: () => prisma } as any,
      {
        requirePlatformContext: jest
          .fn()
          .mockResolvedValue({ organization_id: 1 }),
      } as any,
      {} as any,
    );
    return { svc, prisma };
  }

  it('listEvents rejects a platform invoice (fiscal transmission) with FISCAL_DOCUMENT_UNSUPPORTED', async () => {
    const { svc, prisma } = build({
      invoice: null,
      transmission: { id: 7 },
    });

    await expect(svc.listEvents(7)).rejects.toMatchObject({
      errorCode: 'FISCAL_DOCUMENT_UNSUPPORTED',
    });
    expect(prisma.fiscal_transmissions.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 7, organization_id: 1 }),
      }),
    );
    expect(prisma.dian_document_events.findMany).not.toHaveBeenCalled();
  });

  it('registerEvent rejects a platform invoice (fiscal transmission) with FISCAL_DOCUMENT_UNSUPPORTED', async () => {
    const { svc } = build({ invoice: null, transmission: { id: 7 } });

    await expect(
      svc.registerEvent(7, { event_code: '030' } as any),
    ).rejects.toMatchObject({ errorCode: 'FISCAL_DOCUMENT_UNSUPPORTED' });
  });

  it('keeps INVOICING_FIND_001 when the id belongs to no platform document', async () => {
    const { svc } = build({ invoice: null, transmission: null });

    await expect(svc.listEvents(99)).rejects.toMatchObject({
      errorCode: 'INVOICING_FIND_001',
    });
  });

  it('still lists events for an existing platform invoice row', async () => {
    const { svc, prisma } = build({ invoice: { id: 5 }, transmission: null });

    await expect(svc.listEvents(5)).resolves.toEqual([]);
    expect(prisma.fiscal_transmissions.findFirst).not.toHaveBeenCalled();
  });
});

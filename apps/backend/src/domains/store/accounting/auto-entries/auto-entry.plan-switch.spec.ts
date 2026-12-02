import { AutoEntryService } from './auto-entry.service';

/**
 * QUI-1092: plan switch `auto_accounting_enabled`. With the switch off the
 * business flow completes without its automatic journal entry; manual
 * accounting never passes through `postAutoEntry`, so it stays available.
 */
describe('AutoEntryService — plan switch auto_accounting_enabled (QUI-1092)', () => {
  const event = (over: Record<string, unknown> = {}) =>
    ({
      source_type: 'order.completed',
      source_id: 55,
      organization_id: 7,
      store_id: 10,
      entry_date: new Date('2026-12-01T05:00:00Z'),
      description: 'Venta #55',
      lines: [],
      ...over,
    }) as any;

  const build = (
    planFeatures?: {
      isEnabled?: jest.Mock;
      isEnabledForOrganization?: jest.Mock;
    } | null,
  ) => {
    const prisma: any = { $transaction: jest.fn(), withoutScope: jest.fn() };
    // The area gate answers "inactive" so a call that passes the plan gate
    // ends right after it, without touching the ledger.
    const fiscalGate: any = { isAreaEnabled: jest.fn().mockResolvedValue(false) };
    const failures: any = {
      recordSkip: jest.fn().mockResolvedValue(undefined),
      recordFailure: jest.fn().mockResolvedValue(undefined),
    };
    const service = new AutoEntryService(
      prisma,
      {} as any,
      {} as any,
      fiscalGate,
      failures,
      (planFeatures ?? undefined) as any,
    );
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
    return { service, prisma, fiscalGate, failures };
  };

  it('switch off on the store plan ⇒ no automatic entry, no failure row, no retry', async () => {
    const isEnabled = jest.fn().mockResolvedValue(false);
    const { service, prisma, fiscalGate, failures } = build({ isEnabled });

    await expect(service.createAutoEntry(event())).resolves.toBeNull();

    expect(isEnabled).toHaveBeenCalledWith('auto_accounting', 10);
    expect(fiscalGate.isAreaEnabled).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(failures.recordSkip).not.toHaveBeenCalled();
    expect(failures.recordFailure).not.toHaveBeenCalled();
  });

  it('switch off also stops the per-account (financial) path and retries', async () => {
    const isEnabled = jest.fn().mockResolvedValue(false);
    const { service, prisma } = build({ isEnabled });

    await expect(
      service.postAutoEntry(event({ financial_account_id: 3 })),
    ).resolves.toBeNull();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('switch on ⇒ the entry follows its usual path', async () => {
    const isEnabled = jest.fn().mockResolvedValue(true);
    const { service, fiscalGate } = build({ isEnabled });

    await service.postAutoEntry(event());

    expect(isEnabled).toHaveBeenCalledWith('auto_accounting', 10);
    expect(fiscalGate.isAreaEnabled).toHaveBeenCalledWith(7, 10, 'accounting');
  });

  it('organization event (no store) ⇒ organization union rule', async () => {
    const isEnabled = jest.fn();
    const isEnabledForOrganization = jest.fn().mockResolvedValue(false);
    const { service, fiscalGate } = build({ isEnabled, isEnabledForOrganization });

    await expect(
      service.postAutoEntry(event({ store_id: undefined })),
    ).resolves.toBeNull();

    expect(isEnabledForOrganization).toHaveBeenCalledWith('auto_accounting', 7);
    expect(isEnabled).not.toHaveBeenCalled();
    expect(fiscalGate.isAreaEnabled).not.toHaveBeenCalled();
  });

  it.each([
    ['saas_revenue'],
    ['saas_refund'],
    ['platform_invoice.payment_received'],
  ])('Vendix platform books (%s) never follow a customer plan', async (source_type) => {
    const isEnabled = jest.fn().mockResolvedValue(false);
    const isEnabledForOrganization = jest.fn().mockResolvedValue(false);
    const { service, fiscalGate } = build({ isEnabled, isEnabledForOrganization });

    await service.postAutoEntry(event({ source_type, store_id: undefined }));

    expect(isEnabled).not.toHaveBeenCalled();
    expect(isEnabledForOrganization).not.toHaveBeenCalled();
    expect(fiscalGate.isAreaEnabled).toHaveBeenCalled();
  });

  it('the customer side of a SaaS charge follows the plan', async () => {
    const isEnabled = jest.fn().mockResolvedValue(false);
    const { service } = build({ isEnabled });

    await expect(
      service.postAutoEntry(event({ source_type: 'saas_subscription_expense' })),
    ).resolves.toBeNull();
    expect(isEnabled).toHaveBeenCalledWith('auto_accounting', 10);
  });

  it('without the plan gate (worker without the module) ⇒ fail-open, as today', async () => {
    const { service, fiscalGate } = build(null);

    await service.postAutoEntry(event());

    expect(fiscalGate.isAreaEnabled).toHaveBeenCalled();
  });
});

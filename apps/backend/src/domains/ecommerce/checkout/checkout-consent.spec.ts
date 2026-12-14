import { CheckoutService } from './checkout.service';

/**
 * QUI-1217 · permissions marked at checkout. A signed-in buyer or a newly
 * created guest customer sets them both ways; a guest that matched an
 * existing account can only withdraw them. Spec: odd/tasks/crm-permiso-whatsapp.md S1.
 */
describe('CheckoutService consent (QUI-1217)', () => {
  const setup = () => {
    const customersService = { recordCustomerConsent: jest.fn().mockResolvedValue(undefined) };
    const logger = { error: jest.fn() };
    const service = Object.create(CheckoutService.prototype) as CheckoutService;
    Object.assign(service, { customersService, logger });
    const record = (
      storeId: number | null,
      customerId: number | null,
      dto: { contact_consent?: boolean; smart_ads_consent?: boolean },
      who: { authenticated: boolean; created: boolean },
    ) =>
      (service as unknown as {
        recordCheckoutConsent: (...args: unknown[]) => Promise<void>;
      }).recordCheckoutConsent(storeId, customerId, dto, who);
    return { customersService, logger, record };
  };

  it('a signed-in buyer records both permissions from the checkout', async () => {
    const { customersService, record } = setup();
    await record(1, 9, { contact_consent: true, smart_ads_consent: false }, { authenticated: true, created: false });
    expect(customersService.recordCustomerConsent).toHaveBeenCalledWith(
      1,
      9,
      { contact_consent: true, smart_ads_consent: false },
      'checkout',
    );
  });

  it('a new guest customer records both permissions', async () => {
    const { customersService, record } = setup();
    await record(1, 9, { contact_consent: true, smart_ads_consent: true }, { authenticated: false, created: true });
    expect(customersService.recordCustomerConsent).toHaveBeenCalledWith(
      1,
      9,
      { contact_consent: true, smart_ads_consent: true },
      'checkout',
    );
  });

  it('a guest matching an existing account can withdraw but never grant', async () => {
    const { customersService, record } = setup();
    await record(1, 9, { contact_consent: true, smart_ads_consent: false }, { authenticated: false, created: false });
    expect(customersService.recordCustomerConsent).toHaveBeenCalledWith(
      1,
      9,
      { contact_consent: undefined, smart_ads_consent: false },
      'checkout',
    );
  });

  it('does nothing without a customer or a store', async () => {
    const { customersService, record } = setup();
    await record(1, null, { contact_consent: true }, { authenticated: true, created: false });
    await record(null, 9, { contact_consent: true }, { authenticated: true, created: false });
    expect(customersService.recordCustomerConsent).not.toHaveBeenCalled();
  });

  it('a signed-in buyer who did not touch the toggles keeps the saved permission (unsubscribed stays unsubscribed)', async () => {
    const { customersService, record } = setup();
    await record(1, 9, {}, { authenticated: true, created: false });
    expect(customersService.recordCustomerConsent).toHaveBeenCalledWith(
      1,
      9,
      { contact_consent: undefined, smart_ads_consent: undefined },
      'checkout',
    );
  });

  it('a failed permission write after the order is placed is logged, not thrown', async () => {
    const { customersService, logger, record } = setup();
    customersService.recordCustomerConsent.mockRejectedValueOnce(new Error('db down'));
    await expect(
      record(1, 9, { contact_consent: false }, { authenticated: true, created: false }),
    ).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('db down'));
  });
});

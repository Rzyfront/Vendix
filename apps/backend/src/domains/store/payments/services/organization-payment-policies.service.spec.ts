import { OrganizationPaymentPoliciesService } from './organization-payment-policies.service';

describe('OrganizationPaymentPoliciesService · medios de pago de la tienda', () => {
  it.each([
    ['sin política', null],
    ['con política', { enforce_policies: true, allowed_methods: ['2'] }],
    ['con política opcional', { enforce_policies: false, allowed_methods: [] }],
  ])('%s: consulta solo los campos de la lista', async (_, policy) => {
    const findMany = jest.fn().mockResolvedValue([]);
    const service = new OrganizationPaymentPoliciesService({
      stores: {
        findUnique: jest.fn().mockResolvedValue({
          id: 1,
          organizations: { organization_payment_policies: policy },
        }),
      },
      store_payment_methods: { findMany },
    } as never);

    await service.getEffectivePaymentMethods(1);

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        omit: { custom_config: true },
        include: { system_payment_method: true },
      }),
    );
  });
});

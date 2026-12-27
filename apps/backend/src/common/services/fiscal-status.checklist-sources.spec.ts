import { FiscalStatusService } from './fiscal-status.service';

/**
 * QUI-1396 — el checklist fiscal pide la precarga del asistente y las fuentes de
 * pendientes en una lectura; antes se leía todo dos veces.
 */
describe('FiscalStatusService.readChecklistSources', () => {
  const settings = {
    fiscal_data: { nit: '900123456', nit_dv: '8', tax_regime: 'COMUN' },
    inventory: { costing_method: 'cpp' },
    payroll: { minimal: { payment_frequency: 'monthly' } },
  };

  const setup = () => {
    const none = () => jest.fn().mockResolvedValue(null);
    const zero = () => jest.fn().mockResolvedValue(0);
    const empty = () => jest.fn().mockResolvedValue([]);
    const client = {
      organizations: {
        findUnique: jest.fn().mockResolvedValue({ id: 1, legal_name: 'Org SAS' }),
      },
      stores: { findUnique: none() },
      store_settings: { findUnique: jest.fn().mockResolvedValue({ settings }) },
      organization_settings: { findUnique: none() },
      dian_configurations: { findFirst: none() },
      addresses: { findFirst: none() },
      invoice_resolutions: { findFirst: none() },
      chart_of_accounts: { count: zero(), findMany: empty() },
      fiscal_periods: { findFirst: none() },
      tax_categories: {
        findMany: jest
          .fn()
          .mockResolvedValue([
            { id: 3, name: 'IVA', tax_type: 'iva', _count: { tax_rates: 1 }, tax_rates: [{ rate: '0.19' }] },
          ]),
      },
      accounting_account_mappings: { findMany: empty() },
      inventory_transactions: { count: zero() },
      payroll_system_defaults: { findFirst: none() },
    };
    const service = new FiscalStatusService(
      { withoutScope: () => client } as never,
      {
        getStatusBlock: jest.fn().mockResolvedValue({
          store_id: 2,
          fiscal_scope: 'STORE',
          fiscal_status: {},
        }),
      } as never,
      {} as never,
      { findFiscalAccountingEntityId: jest.fn().mockResolvedValue(7) } as never,
    );
    return { client, service };
  };
  const params = { organization_id: 1, store_id: 2 };

  it('la precarga es la misma que entrega el asistente', async () => {
    const { service } = setup();
    const { prefill, emission_sources } =
      await service.readChecklistSources(params);

    expect(prefill).toEqual(await service.buildWizardPrefill(params));
    expect(prefill.satisfied_steps).toEqual(
      expect.arrayContaining(['default_taxes', 'initial_inventory', 'payroll_config']),
    );
    expect(emission_sources).toMatchObject({
      store_id: 2,
      accounting_entity_id: 7,
      legal_data: prefill.legal_data,
    });
  });

  it('lee los ajustes y cada fuente una sola vez, y los de la tienda pedida', async () => {
    const { client, service } = setup();
    await service.readChecklistSources(params);

    expect(client.store_settings.findUnique).toHaveBeenCalledTimes(1);
    expect(client.store_settings.findUnique.mock.calls[0][0].where).toEqual({ store_id: 2 });
    expect(client.organization_settings.findUnique).not.toHaveBeenCalled();
    expect(client.tax_categories.findMany).toHaveBeenCalledTimes(1);
    expect(client.accounting_account_mappings.findMany).toHaveBeenCalledTimes(1);
    expect(client.fiscal_periods.findFirst.mock.calls[0][0].where).toEqual({
      accounting_entity_id: 7,
      status: 'open',
    });
  });
});

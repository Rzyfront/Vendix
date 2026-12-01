import { PlanEmissionGateService } from './plan-emission-gate.service';

/**
 * QUI-680: the fiscal onboarding is open on every plan; the plan only stops
 * the EMISSION of what it does not include, with a clear message.
 */
describe('PlanEmissionGateService', () => {
  const emprendedor = {
    code: 'emprendedor-pro-monthly',
    name: 'Emprendedor',
    cycle: 'monthly',
  };
  const offers = [
    { code: 'empresarial-pro-monthly', name: 'Empresarial Pro', price: 1, currency: 'COP', cycle: 'monthly' },
    { code: 'empresarial-pro-annual', name: 'Empresarial Pro', price: 2, currency: 'COP', cycle: 'annual' },
    { code: 'ia-business', name: 'IA Business', price: 3, currency: 'COP', cycle: 'monthly' },
  ];

  const build = (opts: {
    store?: { current: typeof emprendedor | null; blocked: string[] } | Error;
    org?: string[];
  }) => {
    const planAccess: any = {
      blockedForStore: jest.fn(() =>
        opts.store instanceof Error
          ? Promise.reject(opts.store)
          : Promise.resolve(opts.store ?? { current: null, blocked: [] }),
      ),
      blockedForOrganization: jest.fn().mockResolvedValue(opts.org ?? []),
      denial: jest.fn((module: string, current: unknown) =>
        Promise.resolve({
          module,
          module_name: 'Facturación electrónica',
          current_plan: current,
          required_plans: offers,
          upgrade_url: `/admin/subscription/plans?from=${module}`,
        }),
      ),
    };
    return { gate: new PlanEmissionGateService(planAccess), planAccess };
  };

  const catchError = async (promise: Promise<unknown>): Promise<any> => {
    try {
      await promise;
    } catch (error) {
      return error;
    }
    throw new Error('expected a rejection');
  };

  it('plan that blocks invoicing ⇒ PLAN_MODULE_NOT_INCLUDED with message and details', async () => {
    const { gate, planAccess } = build({
      store: { current: emprendedor, blocked: ['invoicing', 'payroll'] },
    });

    const error = await catchError(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    );

    expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(error.getStatus()).toBe(403);
    const body = error.getResponse();
    expect(body.message).toBe(
      'Tu plan Emprendedor no incluye la emisión de documentos electrónicos (facturas, notas crédito y débito, documento soporte y documento equivalente POS). Puedes dejar lista tu configuración de facturación; para emitir, cambia a un plan que la incluya: Empresarial Pro · IA Business.',
    );
    expect(body.details).toEqual({
      module: 'invoicing',
      module_name: 'Facturación electrónica',
      current_plan: emprendedor,
      required_plans: offers,
      upgrade_url: '/admin/subscription/plans?from=invoicing',
      reason: 'emission',
    });
    expect(planAccess.blockedForStore).toHaveBeenCalledWith(10);
    expect(planAccess.blockedForOrganization).not.toHaveBeenCalled();
  });

  it('plan that includes the family ⇒ passes', async () => {
    const { gate, planAccess } = build({
      store: { current: emprendedor, blocked: ['accounting'] },
    });
    await expect(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
    expect(planAccess.denial).not.toHaveBeenCalled();
  });

  it('plan outside the matrix (empty blocked) ⇒ passes', async () => {
    const { gate } = build({ store: { current: null, blocked: [] } });
    await expect(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
  });

  it('no store and no organization ⇒ passes without resolving', async () => {
    const { gate, planAccess } = build({});
    await expect(gate.assertIncludes('invoicing', {})).resolves.toBeUndefined();
    await expect(
      gate.assertIncludes('payroll', { organization_id: null, store_id: null }),
    ).resolves.toBeUndefined();
    expect(planAccess.blockedForStore).not.toHaveBeenCalled();
    expect(planAccess.blockedForOrganization).not.toHaveBeenCalled();
  });

  it('internal error resolving the plan ⇒ fail-open', async () => {
    const { gate } = build({ store: new Error('redis down') });
    await expect(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
  });

  it('payroll ⇒ electronic payroll message', async () => {
    const { gate } = build({
      store: { current: emprendedor, blocked: ['invoicing', 'payroll'] },
    });

    const error = await catchError(
      gate.assertIncludes('payroll', { organization_id: 6, store_id: 10 }),
    );

    expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(error.getResponse().message).toBe(
      'Tu plan Emprendedor no incluye la nómina electrónica. Puedes dejar lista tu configuración; para transmitirla a la DIAN, cambia a un plan que la incluya: Empresarial Pro · IA Business.',
    );
    expect(error.getResponse().details).toMatchObject({
      module: 'payroll',
      reason: 'emission',
    });
  });

  it('organization without store ⇒ uses blockedForOrganization', async () => {
    const { gate, planAccess } = build({ org: ['invoicing', 'payroll'] });

    const error = await catchError(
      gate.assertIncludes('invoicing', { organization_id: 6 }),
    );

    expect(planAccess.blockedForOrganization).toHaveBeenCalledWith(6);
    expect(planAccess.blockedForStore).not.toHaveBeenCalled();
    expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(error.getResponse().message).toMatch(/^Tu plan actual no incluye/);
    expect(error.getResponse().details.current_plan).toBeNull();
  });

  it('offers unavailable ⇒ still blocks, with a degraded payload', async () => {
    const { gate, planAccess } = build({
      store: { current: emprendedor, blocked: ['invoicing'] },
    });
    planAccess.denial.mockRejectedValueOnce(new Error('db down'));

    const error = await catchError(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    );

    expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(error.getResponse().message).toMatch(/cambia a un plan que la incluya\.$/);
    expect(error.getResponse().details).toMatchObject({
      module: 'invoicing',
      required_plans: [],
      reason: 'emission',
    });
  });
});

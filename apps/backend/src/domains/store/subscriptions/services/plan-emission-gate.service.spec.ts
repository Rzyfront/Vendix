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
    store?: { current: typeof emprendedor | null; enabled: boolean | null } | Error;
    orgBlocked?: boolean;
  }) => {
    const planAccess: any = {
      emissionForStore: jest.fn(() =>
        opts.store instanceof Error
          ? Promise.reject(opts.store)
          : Promise.resolve(opts.store ?? { current: null, enabled: null }),
      ),
      emissionBlockedForOrganization: jest
        .fn()
        .mockResolvedValue(opts.orgBlocked ?? false),
      emissionDenial: jest.fn((module: string, current: unknown) =>
        Promise.resolve({
          module,
          module_name: 'Facturación electrónica',
          current_plan: current,
          required_plans: offers,
          upgrade_url: `/admin/subscription/plans?from=${module}`,
        }),
      ),
      // The matrix path must never decide the emission any more (QUI-680b).
      blockedForStore: jest.fn(),
      blockedForOrganization: jest.fn(),
      denial: jest.fn(),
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

  it('plan configured not to emit (false) ⇒ PLAN_MODULE_NOT_INCLUDED with message and details', async () => {
    const { gate, planAccess } = build({
      store: { current: emprendedor, enabled: false },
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
    expect(planAccess.emissionForStore).toHaveBeenCalledWith(10);
    expect(planAccess.emissionDenial).toHaveBeenCalledWith('invoicing', emprendedor);
    expect(planAccess.emissionBlockedForOrganization).not.toHaveBeenCalled();
    // The decision no longer comes from the module matrix.
    expect(planAccess.blockedForStore).not.toHaveBeenCalled();
    expect(planAccess.denial).not.toHaveBeenCalled();
  });

  it('plan configured to emit (true) ⇒ passes', async () => {
    const { gate, planAccess } = build({
      store: { current: emprendedor, enabled: true },
    });
    await expect(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
    await expect(
      gate.assertIncludes('payroll', { organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
    expect(planAccess.emissionDenial).not.toHaveBeenCalled();
  });

  it('plan with the flag undefined (null) ⇒ passes', async () => {
    const accesoExclusivo = { code: 'acceso-exclusivo-annual', name: 'Acceso exclusivo', cycle: 'annual' };
    const { gate } = build({ store: { current: accesoExclusivo as any, enabled: null } });
    await expect(
      gate.assertIncludes('invoicing', { organization_id: 1, store_id: 1 }),
    ).resolves.toBeUndefined();
  });

  it('store without a resolvable plan ⇒ passes', async () => {
    const { gate } = build({ store: { current: null, enabled: null } });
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
    expect(planAccess.emissionForStore).not.toHaveBeenCalled();
    expect(planAccess.emissionBlockedForOrganization).not.toHaveBeenCalled();
  });

  it('internal error resolving the plan ⇒ fail-open', async () => {
    const { gate } = build({ store: new Error('redis down') });
    await expect(
      gate.assertIncludes('invoicing', { organization_id: 6, store_id: 10 }),
    ).resolves.toBeUndefined();
  });

  it('payroll ⇒ electronic payroll message', async () => {
    const { gate } = build({
      store: { current: emprendedor, enabled: false },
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

  it('organization where every store does not emit ⇒ blocks', async () => {
    const { gate, planAccess } = build({ orgBlocked: true });

    const error = await catchError(
      gate.assertIncludes('invoicing', { organization_id: 6 }),
    );

    expect(planAccess.emissionBlockedForOrganization).toHaveBeenCalledWith(6);
    expect(planAccess.emissionForStore).not.toHaveBeenCalled();
    expect(error.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect(error.getResponse().message).toMatch(/^Tu plan actual no incluye/);
    expect(error.getResponse().details.current_plan).toBeNull();
  });

  it('organization with at least one store that may emit ⇒ passes', async () => {
    const { gate } = build({ orgBlocked: false });
    await expect(
      gate.assertIncludes('payroll', { organization_id: 6 }),
    ).resolves.toBeUndefined();
  });

  it('offers unavailable ⇒ still blocks, with a degraded payload', async () => {
    const { gate, planAccess } = build({
      store: { current: emprendedor, enabled: false },
    });
    planAccess.emissionDenial.mockRejectedValueOnce(new Error('db down'));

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

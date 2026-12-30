import { PlanAccessService, upgradeUrl } from './plan-access.service';

describe('PlanAccessService', () => {
  type Sw = {
    electronic_emission_enabled: boolean | null;
    ai_workflow_nodes_enabled: boolean | null;
    vex_editor_enabled: boolean | null;
    auto_accounting_enabled: boolean | null;
    auto_payment_validation_enabled: boolean | null;
  };
  // QUI-680b + QUI-1092: plan switches (PlanSwitchesService output).
  const SWITCHES: Record<string, Sw> = {
    'vendix-impulsa': {
      electronic_emission_enabled: false,
      ai_workflow_nodes_enabled: false,
      vex_editor_enabled: true,
      auto_accounting_enabled: true,
      auto_payment_validation_enabled: true,
    },
    'empresarial-pro-monthly': {
      electronic_emission_enabled: true,
      ai_workflow_nodes_enabled: false,
      vex_editor_enabled: false,
      auto_accounting_enabled: false,
      auto_payment_validation_enabled: false,
    },
    'ia-business': {
      electronic_emission_enabled: true,
      ai_workflow_nodes_enabled: true,
      vex_editor_enabled: true,
      auto_accounting_enabled: true,
      auto_payment_validation_enabled: true,
    },
    starter: {
      electronic_emission_enabled: null,
      ai_workflow_nodes_enabled: null,
      vex_editor_enabled: null,
      auto_accounting_enabled: null,
      auto_payment_validation_enabled: null,
    },
  };
  const NONE: Sw = {
    electronic_emission_enabled: null,
    ai_workflow_nodes_enabled: null,
    vex_editor_enabled: null,
    auto_accounting_enabled: null,
    auto_payment_validation_enabled: null,
  };
  const EMISSION_OFFERS = [
    { code: 'empresarial-pro-monthly', name: 'Empresarial Pro', price: 89900, currency: 'COP', cycle: 'monthly' },
    { code: 'ia-business', name: 'IA Business', price: 190000, currency: 'COP', cycle: 'monthly' },
    { code: 'empresarial-pro', name: 'Empresarial Pro', price: 899000, currency: 'COP', cycle: 'annual' },
  ];
  const AI_OFFERS = [
    { code: 'ia-business', name: 'IA Business', price: 190000, currency: 'COP', cycle: 'monthly' },
  ];
  const OFFERS: Record<string, any[]> = {
    electronic_emission_enabled: EMISSION_OFFERS,
    ai_workflow_nodes_enabled: AI_OFFERS,
    vex_editor_enabled: [],
    auto_accounting_enabled: [],
    auto_payment_validation_enabled: [],
  };

  const build = (opts: {
    planByStore?: Record<number, string | null>;
    found?: boolean;
    orgStores?: number[];
    resolverError?: boolean;
    capabilityByStore?: Record<number, string>;
  }) => {
    const resolver: any = {
      resolveSubscription: jest.fn(async (storeId: number) => {
        if (opts.resolverError) throw new Error('redis down');
        const code = opts.planByStore?.[storeId] ?? null;
        return {
          found: opts.found ?? true,
          planCode: code ?? '',
          capabilityPlanCode: opts.capabilityByStore?.[storeId] ?? code,
        };
      }),
    };
    const switches: any = {
      switchesFor: jest.fn(async (code: string) => ({ ...(SWITCHES[code] ?? NONE) })),
      offersWith: jest.fn(async (key: string) => OFFERS[key] ?? []),
      planByCode: jest.fn(async (code: string) =>
        code === 'vendix-impulsa'
          ? { code, name: 'Vendix Impulsa', price: 49900, currency: 'COP', cycle: 'monthly' }
          : code === 'empresarial-pro-monthly'
            ? { code, name: 'Empresarial Pro', price: 89900, currency: 'COP', cycle: 'monthly' }
            : null,
      ),
    };
    const prisma: any = {
      stores: {
        findMany: jest.fn(async () =>
          (opts.orgStores ?? []).map((id) => ({ id, name: id === 1 ? 'Norte' : 'Sur' })),
        ),
      },
      subscription_plans: {
        findUnique: jest.fn(async ({ where }: any) =>
          where.code === 'starter'
            ? { code: 'starter', name: 'Starter', billing_cycle: 'monthly' }
            : where.code === 'ia-business'
              ? { code: 'ia-business', name: 'IA Business', billing_cycle: 'monthly' }
              : null,
        ),
      },
    };
    const svc = new PlanAccessService(resolver, switches, prisma);
    jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    return { svc, resolver, switches, prisma };
  };

  it('QUI-1092 store state: never blocks a module; exposes the switches and their offers', async () => {
    const { svc } = build({ planByStore: { 1: 'vendix-impulsa' } });
    const state = await svc.storeState(1);
    expect(state).toEqual({
      mode: 'audit',
      current_plan: { code: 'vendix-impulsa', name: 'Vendix Impulsa', cycle: 'monthly' },
      blocked: [],
      required_plans: {},
      switches: SWITCHES['vendix-impulsa'],
      switch_offers: OFFERS,
    });
  });

  it('QUI-1092 a basic plan reports no blocked module at all', async () => {
    for (const code of ['vendix-impulsa', 'empresarial-pro-monthly', 'ia-business', 'starter']) {
      const state = await build({ planByStore: { 1: code } }).svc.storeState(1);
      expect(state.blocked).toEqual([]);
      expect(state.required_plans).toEqual({});
    }
  });

  it('no subscription, no store or resolver failure → every switch null (never restricts)', async () => {
    await expect(build({ found: false }).svc.storeState(1)).resolves.toMatchObject({
      current_plan: null,
      blocked: [],
      switches: NONE,
    });
    await expect(build({}).svc.storeState(null)).resolves.toMatchObject({ switches: NONE });
    await expect(
      build({ resolverError: true, planByStore: { 1: 'vendix-impulsa' } }).svc.storeState(1),
    ).resolves.toMatchObject({ current_plan: null, switches: NONE });
  });

  it('F6 (R9 · DT-73): the plan of each store, by name, never the union', async () => {
    const { svc, prisma } = build({
      planByStore: { 1: 'vendix-impulsa', 2: 'empresarial-pro-monthly' },
      orgStores: [1, 2],
    });
    const stores = await svc.storesPlanState(9);
    expect(prisma.stores.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organization_id: 9, is_active: true } }),
    );
    expect(stores).toEqual([
      {
        store_id: 1,
        store_name: 'Norte',
        current_plan: { code: 'vendix-impulsa', name: 'Vendix Impulsa', cycle: 'monthly' },
        switches: SWITCHES['vendix-impulsa'],
      },
      {
        store_id: 2,
        store_name: 'Sur',
        current_plan: { code: 'empresarial-pro-monthly', name: 'Empresarial Pro', cycle: 'monthly' },
        switches: SWITCHES['empresarial-pro-monthly'],
      },
    ]);
    // Unresolvable plan: null switches (never restrict); no organization: none.
    const failing = build({ resolverError: true, orgStores: [1] });
    await expect(failing.svc.storesPlanState(9)).resolves.toEqual([
      { store_id: 1, store_name: 'Norte', current_plan: null, switches: NONE },
    ]);
    await expect(build({ orgStores: [1] }).svc.storesPlanState(null)).resolves.toEqual([]);
  });

  it('F6: a store whose plan fails does not hide the others (fail-open per store)', async () => {
    const { svc, switches } = build({
      planByStore: { 1: 'boom', 2: 'empresarial-pro-monthly' },
      orgStores: [1, 2],
    });
    const base = switches.switchesFor.getMockImplementation();
    switches.switchesFor.mockImplementation(async (code: string) => {
      if (code === 'boom') throw new Error('plan table down');
      return base(code);
    });
    await expect(svc.storesPlanState(9)).resolves.toEqual([
      { store_id: 1, store_name: 'Norte', current_plan: null, switches: NONE },
      {
        store_id: 2,
        store_name: 'Sur',
        current_plan: { code: 'empresarial-pro-monthly', name: 'Empresarial Pro', cycle: 'monthly' },
        switches: SWITCHES['empresarial-pro-monthly'],
      },
    ]);
  });

  it('organization: a switch is off only when every active store has it off', async () => {
    const { svc } = build({
      planByStore: { 1: 'vendix-impulsa', 2: 'empresarial-pro-monthly' },
      orgStores: [1, 2],
    });
    await expect(svc.switchesForOrganization(9)).resolves.toEqual({
      electronic_emission_enabled: true,
      ai_workflow_nodes_enabled: false,
      vex_editor_enabled: true,
      auto_accounting_enabled: true,
      auto_payment_validation_enabled: true,
    });
    const withUndefined = build({
      planByStore: { 1: 'vendix-impulsa', 2: 'starter' },
      orgStores: [1, 2],
    });
    await expect(withUndefined.svc.switchesForOrganization(9)).resolves.toEqual({
      electronic_emission_enabled: null,
      ai_workflow_nodes_enabled: null,
      vex_editor_enabled: true,
      auto_accounting_enabled: true,
      auto_payment_validation_enabled: true,
    });
    await expect(build({ orgStores: [] }).svc.organizationState(9)).resolves.toMatchObject({
      blocked: [],
      switches: NONE,
    });
  });

  it('feature denial: offers are the plans with the switch on, same cycle preferred', async () => {
    const { svc } = build({});
    const current = { code: 'vendix-impulsa', name: 'Vendix Impulsa', cycle: 'monthly' };
    await expect(svc.featureDenial('ai_workflow_nodes', current)).resolves.toEqual({
      module: 'ai_workflow_nodes',
      module_name: 'Flujos automatizados impulsados con IA',
      current_plan: current,
      required_plans: AI_OFFERS,
      upgrade_url: '/admin/subscription/plans?plan=ia-business&cycle=monthly&from=ai_workflow_nodes',
    });
    await expect(svc.featureDenial('vex_editor', current)).resolves.toMatchObject({
      module: 'vex_editor',
      module_name: 'Vex en los editores de diseño',
      required_plans: [],
      upgrade_url: '/admin/subscription/plans?from=vex_editor',
    });
    await expect(svc.featureDenial('auto_accounting', current)).resolves.toMatchObject({
      module: 'auto_accounting',
      module_name: 'Contabilidad automática',
    });
  });

  it('upgradeUrl keeps plan, cycle and origin', () => {
    expect(upgradeUrl('invoicing', { code: 'x', cycle: 'annual' })).toBe(
      '/admin/subscription/plans?plan=x&cycle=annual&from=invoicing',
    );
    expect(upgradeUrl('invoicing', null)).toBe('/admin/subscription/plans?from=invoicing');
  });

  describe('emission (QUI-680b: plan configuration)', () => {
    it('store: reads the flag of the plan in force', async () => {
      const { svc } = build({
        planByStore: { 1: 'vendix-impulsa', 2: 'empresarial-pro-monthly', 3: 'starter' },
      });
      await expect(svc.emissionForStore(1)).resolves.toMatchObject({
        current: { code: 'vendix-impulsa' },
        enabled: false,
      });
      await expect(svc.emissionForStore(2)).resolves.toMatchObject({ enabled: true });
      await expect(svc.emissionForStore(3)).resolves.toMatchObject({
        current: { code: 'starter' },
        enabled: null,
      });
    });

    it('store without a resolvable plan ⇒ enabled null', async () => {
      await expect(build({ found: false }).svc.emissionForStore(1)).resolves.toEqual({
        current: null,
        enabled: null,
      });
      await expect(
        build({ resolverError: true }).svc.emissionForStore(1),
      ).resolves.toEqual({ current: null, enabled: null });
    });

    it('organization: blocked only when every active store has false', async () => {
      const allFalse = build({ planByStore: { 1: 'vendix-impulsa', 2: 'vendix-impulsa' }, orgStores: [1, 2] });
      await expect(allFalse.svc.emissionBlockedForOrganization(9)).resolves.toBe(true);
      const oneTrue = build({ planByStore: { 1: 'vendix-impulsa', 2: 'ia-business' }, orgStores: [1, 2] });
      await expect(oneTrue.svc.emissionBlockedForOrganization(9)).resolves.toBe(false);
      const oneNull = build({ planByStore: { 1: 'vendix-impulsa', 2: 'starter' }, orgStores: [1, 2] });
      await expect(oneNull.svc.emissionBlockedForOrganization(9)).resolves.toBe(false);
      const oneWithoutPlan = build({ planByStore: { 1: 'vendix-impulsa', 2: null }, orgStores: [1, 2] });
      await expect(oneWithoutPlan.svc.emissionBlockedForOrganization(9)).resolves.toBe(false);
      await expect(build({ orgStores: [] }).svc.emissionBlockedForOrganization(9)).resolves.toBe(false);
    });

    it('emission denial: offers are the plans configured to emit, same cycle preferred', async () => {
      const { svc } = build({});
      const current = { code: 'vendix-impulsa', name: 'Vendix Impulsa', cycle: 'annual' };
      await expect(svc.emissionDenial('payroll', current)).resolves.toEqual({
        module: 'payroll',
        module_name: 'Nómina',
        current_plan: current,
        required_plans: EMISSION_OFFERS,
        upgrade_url:
          '/admin/subscription/plans?plan=empresarial-pro&cycle=annual&from=payroll',
      });
    });
  });
  describe('prueba gratis: el espejo de Impulsa solo aplica a la IA (release #1519 P0-1)', () => {
    it('una tienda en prueba conserva su emisión y su contabilidad automática, y toma de Impulsa solo los interruptores de IA', async () => {
      const { svc, switches } = build({
        planByStore: { 1: 'trial-default' },
        capabilityByStore: { 1: 'vendix-impulsa' },
      });
      const { switches: result } = await svc.switchesForStore(1);
      // Propios de la prueba (NONE = null = nunca restringe): Impulsa tiene emisión en false.
      expect(result.electronic_emission_enabled).toBeNull();
      expect(result.auto_accounting_enabled).toBeNull();
      // IA: reflejo de Impulsa.
      expect(result.ai_workflow_nodes_enabled).toBe(false);
      expect(result.vex_editor_enabled).toBe(true);
      expect(switches.switchesFor).toHaveBeenCalledWith('trial-default');
      expect(switches.switchesFor).toHaveBeenCalledWith('vendix-impulsa');
    });

    it('un plan que no es prueba usa solo sus propios interruptores', async () => {
      const { svc, switches } = build({ planByStore: { 1: 'empresarial-pro-monthly' } });
      const { switches: result } = await svc.switchesForStore(1);
      expect(result).toEqual(SWITCHES['empresarial-pro-monthly']);
      expect(switches.switchesFor).toHaveBeenCalledTimes(1);
    });
  });
});

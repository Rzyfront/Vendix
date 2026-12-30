import { PLAN_SWITCHES_CACHE_TTL_MS, PlanSwitchesService } from './plan-switches.service';

describe('PlanSwitchesService (QUI-1092)', () => {
  const AI_FLOWS = {
    key: 'flujos-automatizados-impulsados-con-ia',
    label: 'Flujos Automatizados impulsados con IA',
    enabled: true,
  };
  const row = (over: Record<string, unknown>) => ({
    code: 'x',
    name: 'X',
    base_price: 1000,
    currency: 'COP',
    billing_cycle: 'monthly',
    state: 'active',
    archived_at: null,
    is_promotional: false,
    resellable: true,
    sort_order: 0,
    electronic_emission_enabled: null,
    feature_matrix: [],
    vex_editor_enabled: true,
    auto_accounting_enabled: false,
    auto_payment_validation_enabled: false,
    ...over,
  });
  const ROWS = [
    row({ code: 'vendix-impulsa', name: 'Vendix Impulsa', base_price: 49900, electronic_emission_enabled: false }),
    row({ code: 'ia-business', name: 'IA Business', base_price: 190000, electronic_emission_enabled: true, feature_matrix: [AI_FLOWS], auto_accounting_enabled: true, auto_payment_validation_enabled: true }),
    row({ code: 'ia-business-annual', name: 'IA Business', base_price: 1900000, billing_cycle: 'annual', feature_matrix: [AI_FLOWS], archived_at: new Date() }),
    row({ code: 'ia-promo', name: 'Promo', base_price: 1, feature_matrix: [AI_FLOWS], is_promotional: true }),
    row({ code: 'ia-private', name: 'Privado', base_price: 2, feature_matrix: [AI_FLOWS], resellable: false }),
    row({ code: 'ia-business-quarterly', name: 'IA Business', base_price: 500000, billing_cycle: 'quarterly', resellable: false }),
    row({ code: 'sin-vex', name: 'Sin Vex', base_price: 3, vex_editor_enabled: false }),
    // Key declared off on a commercial line, and on an outside plan.
    row({ code: 'emprendedor-pro', name: 'Emprendedor', base_price: 89900, feature_matrix: [{ ...AI_FLOWS, enabled: false }] }),
    row({ code: 'acceso-exclusivo-off', name: 'Exclusivo apagado', feature_matrix: [{ ...AI_FLOWS, enabled: false }], resellable: false }),
    // Plans outside the commercial lines without the key (legacy object shape).
    row({ code: 'trial-default', name: 'Trial Inicial', base_price: 0, feature_matrix: { pos: true, accounting: true }, resellable: false }),
    row({ code: 'legacy-obj', name: 'Legacy', feature_matrix: { 'flujos-automatizados-impulsados-con-ia': { enabled: true } }, resellable: false }),
  ];

  const build = (rows: unknown[] | Error = ROWS) => {
    const prisma: any = {
      subscription_plans: {
        findMany: jest.fn(async () => {
          if (rows instanceof Error) throw rows;
          return rows;
        }),
      },
    };
    const svc = new PlanSwitchesService(prisma);
    jest.spyOn((svc as any).logger, 'warn').mockImplementation(() => undefined);
    return { svc, prisma };
  };

  it('reads every switch of a plan; an unknown plan answers null (never restricts)', async () => {
    const { svc } = build();
    await expect(svc.switchesFor('ia-business')).resolves.toEqual({
      electronic_emission_enabled: true,
      ai_workflow_nodes_enabled: true,
      vex_editor_enabled: true,
      auto_accounting_enabled: true,
      auto_payment_validation_enabled: true,
    });
    await expect(svc.switchValue('sin-vex', 'vex_editor_enabled')).resolves.toBe(false);
    await expect(svc.switchValue('vendix-impulsa', 'auto_accounting_enabled')).resolves.toBe(false);
    await expect(svc.switchesFor('nope')).resolves.toEqual({
      electronic_emission_enabled: null,
      ai_workflow_nodes_enabled: null,
      vex_editor_enabled: null,
      auto_accounting_enabled: null,
      auto_payment_validation_enabled: null,
    });
    await expect(svc.emissionEnabled(null)).resolves.toBeNull();
  });

  it('ai_workflow_nodes_enabled comes from the feature_matrix key, never from a column', async () => {
    const { svc, prisma } = build();
    // Key on (canonical array and legacy object shape).
    await expect(svc.switchValue('ia-business', 'ai_workflow_nodes_enabled')).resolves.toBe(true);
    await expect(svc.switchValue('legacy-obj', 'ai_workflow_nodes_enabled')).resolves.toBe(true);
    // Key declared off.
    await expect(svc.switchValue('emprendedor-pro', 'ai_workflow_nodes_enabled')).resolves.toBe(false);
    await expect(svc.switchValue('acceso-exclusivo-off', 'ai_workflow_nodes_enabled')).resolves.toBe(false);
    // Key absent: commercial line → its ticket default (on only in IA
    // Business); any other plan (trial…) → never restricts.
    await expect(svc.switchValue('vendix-impulsa', 'ai_workflow_nodes_enabled')).resolves.toBe(false);
    await expect(svc.switchValue('ia-business-quarterly', 'ai_workflow_nodes_enabled')).resolves.toBe(true);
    await expect(svc.switchValue('trial-default', 'ai_workflow_nodes_enabled')).resolves.toBeNull();
    const select = prisma.subscription_plans.findMany.mock.calls[0][0].select;
    expect(select).toEqual(expect.objectContaining({ feature_matrix: true }));
    expect(select).not.toHaveProperty('ai_workflow_nodes_enabled');
  });

  it('offers: only buyable plans (active, not archived/promotional, resellable) with the switch on, cheapest first', async () => {
    const { svc } = build();
    await expect(svc.offersWith('ai_workflow_nodes_enabled')).resolves.toEqual([
      { code: 'ia-business', name: 'IA Business', price: 190000, currency: 'COP', cycle: 'monthly' },
    ]);
    const vex = await svc.offersWith('vex_editor_enabled');
    expect(vex.map((offer) => offer.code)).toEqual(['vendix-impulsa', 'emprendedor-pro', 'ia-business']);
    const accounting = await svc.offersWith('auto_accounting_enabled');
    expect(accounting.map((offer) => offer.code)).toEqual(['ia-business']);
    const autoPayments = await svc.offersWith('auto_payment_validation_enabled');
    expect(autoPayments.map((offer) => offer.code)).toEqual(['ia-business']);
    await expect(svc.emissionOffers()).resolves.toEqual([
      expect.objectContaining({ code: 'ia-business' }),
    ]);
  });

  it('caches per process and invalidate() rereads (super-admin changes apply without deploy)', async () => {
    const { svc, prisma } = build();
    await svc.switchesFor('ia-business');
    await svc.switchesFor('vendix-impulsa');
    expect(prisma.subscription_plans.findMany).toHaveBeenCalledTimes(1);
    svc.invalidate();
    await svc.switchesFor('ia-business');
    expect(prisma.subscription_plans.findMany).toHaveBeenCalledTimes(2);
    expect(PLAN_SWITCHES_CACHE_TTL_MS).toBe(60_000);
  });

  it('DB failure without snapshot: every switch null, never throws', async () => {
    const { svc } = build(new Error('db down'));
    await expect(svc.switchValue('ia-business', 'ai_workflow_nodes_enabled')).resolves.toBeNull();
    await expect(svc.offersWith('ai_workflow_nodes_enabled')).resolves.toEqual([]);
  });

  it('a mutated result never leaks into the snapshot', async () => {
    const { svc } = build();
    const first = await svc.switchesFor('ia-business');
    first.ai_workflow_nodes_enabled = false;
    await expect(svc.switchValue('ia-business', 'ai_workflow_nodes_enabled')).resolves.toBe(true);
  });
});

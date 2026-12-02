import { PLAN_SWITCHES_CACHE_TTL_MS, PlanSwitchesService } from './plan-switches.service';

describe('PlanSwitchesService (QUI-1092)', () => {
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
    ai_workflow_nodes_enabled: false,
    vexi_editor_enabled: true,
    ...over,
  });
  const ROWS = [
    row({ code: 'vendix-impulsa', name: 'Vendix Impulsa', base_price: 49900, electronic_emission_enabled: false }),
    row({ code: 'ia-business', name: 'IA Business', base_price: 190000, electronic_emission_enabled: true, ai_workflow_nodes_enabled: true }),
    row({ code: 'ia-business-annual', name: 'IA Business', base_price: 1900000, billing_cycle: 'annual', ai_workflow_nodes_enabled: true, archived_at: new Date() }),
    row({ code: 'ia-promo', name: 'Promo', base_price: 1, ai_workflow_nodes_enabled: true, is_promotional: true }),
    row({ code: 'ia-private', name: 'Privado', base_price: 2, ai_workflow_nodes_enabled: true, resellable: false }),
    row({ code: 'sin-vexi', name: 'Sin Vexi', base_price: 3, vexi_editor_enabled: false }),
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
      vexi_editor_enabled: true,
    });
    await expect(svc.switchValue('sin-vexi', 'vexi_editor_enabled')).resolves.toBe(false);
    await expect(svc.switchValue('vendix-impulsa', 'ai_workflow_nodes_enabled')).resolves.toBe(false);
    await expect(svc.switchesFor('nope')).resolves.toEqual({
      electronic_emission_enabled: null,
      ai_workflow_nodes_enabled: null,
      vexi_editor_enabled: null,
    });
    await expect(svc.emissionEnabled(null)).resolves.toBeNull();
  });

  it('offers: only buyable plans (active, not archived/promotional, resellable) with the switch on, cheapest first', async () => {
    const { svc } = build();
    await expect(svc.offersWith('ai_workflow_nodes_enabled')).resolves.toEqual([
      { code: 'ia-business', name: 'IA Business', price: 190000, currency: 'COP', cycle: 'monthly' },
    ]);
    const vexi = await svc.offersWith('vexi_editor_enabled');
    expect(vexi.map((offer) => offer.code)).toEqual(['vendix-impulsa', 'ia-business']);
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

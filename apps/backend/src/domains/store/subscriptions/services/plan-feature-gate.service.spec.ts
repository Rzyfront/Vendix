import { VendixHttpException } from '../../../../common/errors';
import { PlanFeatureGateService } from './plan-feature-gate.service';

describe('PlanFeatureGateService (QUI-1092)', () => {
  const impulsa = { code: 'vendix-impulsa', name: 'Vendix Impulsa', cycle: 'monthly' };
  const offers = [
    { code: 'ia-business', name: 'IA Business', price: 190000, currency: 'COP', cycle: 'monthly' },
  ];
  const switchesOf = (value: boolean | null) => ({
    electronic_emission_enabled: null,
    ai_workflow_nodes_enabled: value,
    vexi_editor_enabled: value,
  });

  const build = (opts: { value?: boolean | null; error?: Error; offersError?: Error } = {}) => {
    const planAccess: any = {
      switchesForStore: jest.fn(async () => {
        if (opts.error) throw opts.error;
        return { current: impulsa, switches: switchesOf(opts.value ?? null) };
      }),
      featureDenial: jest.fn(async (feature: string, current: unknown) => {
        if (opts.offersError) throw opts.offersError;
        return {
          module: feature,
          module_name: 'Nodos de IA en flujos',
          current_plan: current,
          required_plans: offers,
          upgrade_url: `/admin/subscription/plans?plan=ia-business&cycle=monthly&from=${feature}`,
        };
      }),
    };
    const gate = new PlanFeatureGateService(planAccess);
    jest.spyOn((gate as any).logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn((gate as any).logger, 'log').mockImplementation(() => undefined);
    return { gate, planAccess };
  };

  const caught = async (p: Promise<unknown>) => {
    try {
      await p;
      return null;
    } catch (e) {
      return e as VendixHttpException;
    }
  };

  it('switch off ⇒ 403 PLAN_MODULE_NOT_INCLUDED with reason and the plans that include it', async () => {
    const { gate, planAccess } = build({ value: false });
    const error = await caught(gate.assertIncludes('ai_workflow_nodes', 10));
    expect(error).toBeInstanceOf(VendixHttpException);
    expect(error!.getStatus()).toBe(403);
    expect(error!.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
    expect((error!.getResponse() as any).message).toContain('Tu plan Vendix Impulsa no incluye los nodos de IA en flujos');
    expect((error!.getResponse() as any).message).toContain(': IA Business.');
    expect((error!.getResponse() as any).details).toEqual({
      module: 'ai_workflow_nodes',
      module_name: 'Nodos de IA en flujos',
      current_plan: impulsa,
      required_plans: offers,
      upgrade_url: '/admin/subscription/plans?plan=ia-business&cycle=monthly&from=ai_workflow_nodes',
      reason: 'ai_workflow_nodes',
    });
    expect(planAccess.switchesForStore).toHaveBeenCalledWith(10);
    await expect(gate.isEnabled('ai_workflow_nodes', 10)).resolves.toBe(false);
  });

  it('vexi_editor off ⇒ 403 with its own message', async () => {
    const { gate } = build({ value: false });
    const error = await caught(gate.assertIncludes('vexi_editor', 10));
    expect((error!.getResponse() as any).message).toContain('no incluye Vexi en los editores de diseño');
    expect((error!.getResponse() as any).details.reason).toBe('vexi_editor');
  });

  it.each([[true], [null]])('switch %p ⇒ allowed', async (value) => {
    const { gate } = build({ value });
    await expect(gate.assertIncludes('ai_workflow_nodes', 10)).resolves.toBeUndefined();
    await expect(gate.isEnabled('vexi_editor', 10)).resolves.toBe(true);
  });

  it('no store or plan resolution failure ⇒ fail-open', async () => {
    const { gate, planAccess } = build({ error: new Error('redis down') });
    await expect(gate.assertIncludes('ai_workflow_nodes', 10)).resolves.toBeUndefined();
    await expect(gate.isEnabled('ai_workflow_nodes', null)).resolves.toBe(true);
    expect(planAccess.switchesForStore).toHaveBeenCalledTimes(1);
  });

  it('offers unavailable ⇒ still denies, with an empty offer list', async () => {
    const { gate } = build({ value: false, offersError: new Error('db') });
    const error = await caught(gate.assertIncludes('ai_workflow_nodes', 10));
    expect((error!.getResponse() as any).details).toMatchObject({
      module: 'ai_workflow_nodes',
      module_name: 'Nodos de IA en flujos',
      required_plans: [],
      upgrade_url: '/admin/subscription/plans?from=ai_workflow_nodes',
      reason: 'ai_workflow_nodes',
    });
  });
});

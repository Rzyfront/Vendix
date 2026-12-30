import { VendixHttpException } from '../../../../common/errors';
import { Logger } from '@nestjs/common';
import {
  PlanFeatureGateService,
  warnIfPlanFeatureGateMissing,
} from './plan-feature-gate.service';

describe('PlanFeatureGateService (QUI-1092)', () => {
  const impulsa = { code: 'vendix-impulsa', name: 'Vendix Impulsa', cycle: 'monthly' };
  const offers = [
    { code: 'ia-business', name: 'IA Business', price: 190000, currency: 'COP', cycle: 'monthly' },
  ];
  const switchesOf = (value: boolean | null) => ({
    electronic_emission_enabled: null,
    ai_workflow_nodes_enabled: value,
    vex_editor_enabled: value,
    auto_accounting_enabled: value,
    auto_payment_validation_enabled: value,
  });

  const build = (
    opts: {
      value?: boolean | null;
      switches?: Partial<ReturnType<typeof switchesOf>>;
      error?: Error;
      offersError?: Error;
    } = {},
  ) => {
    const planAccess: any = {
      switchesForStore: jest.fn(async () => {
        if (opts.error) throw opts.error;
        return {
          current: impulsa,
          switches: { ...switchesOf(opts.value ?? null), ...opts.switches },
        };
      }),
      featureDenial: jest.fn(async (feature: string, current: unknown) => {
        if (opts.offersError) throw opts.offersError;
        return {
          module: feature,
          module_name: 'Flujos automatizados impulsados con IA',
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
    expect((error!.getResponse() as any).message).toContain('Tu plan Vendix Impulsa no incluye los flujos automatizados impulsados con IA');
    expect((error!.getResponse() as any).message).toContain(': IA Business.');
    expect((error!.getResponse() as any).details).toEqual({
      module: 'ai_workflow_nodes',
      module_name: 'Flujos automatizados impulsados con IA',
      current_plan: impulsa,
      required_plans: offers,
      upgrade_url: '/admin/subscription/plans?plan=ia-business&cycle=monthly&from=ai_workflow_nodes',
      reason: 'ai_workflow_nodes',
    });
    expect(planAccess.switchesForStore).toHaveBeenCalledWith(10);
    await expect(gate.isEnabled('ai_workflow_nodes', 10)).resolves.toBe(false);
  });

  it('vex_editor off ⇒ 403 with its own message (Vex in apps, pages and flows)', async () => {
    const { gate } = build({ value: false });
    const error = await caught(gate.assertIncludes('vex_editor', 10));
    const message = (error!.getResponse() as any).message as string;
    expect(message).toContain('no incluye Vex en los editores de diseño de apps, páginas y flujos');
    expect(message).not.toMatch(/vexi/i);
    expect((error!.getResponse() as any).details.reason).toBe('vex_editor');
  });

  describe('assertIncludesAll (QUI-1094: «Diseñar con Vex» in flows)', () => {
    const both = ['ai_workflow_nodes', 'vex_editor'] as const;

    it('only vex_editor off ⇒ 403 of vex_editor, with ONE plan lookup', async () => {
      const { gate, planAccess } = build({
        switches: { ai_workflow_nodes_enabled: true, vex_editor_enabled: false },
      });
      const error = await caught(gate.assertIncludesAll(both, 10));
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error!.getStatus()).toBe(403);
      expect((error!.getResponse() as any).details).toMatchObject({
        module: 'vex_editor',
        reason: 'vex_editor',
      });
      expect(planAccess.switchesForStore).toHaveBeenCalledTimes(1);
      expect(planAccess.featureDenial).toHaveBeenCalledWith('vex_editor', impulsa);
    });

    it('both off ⇒ 403 of the first feature in the given order', async () => {
      const { gate } = build({ value: false });
      const first = await caught(gate.assertIncludesAll(both, 10));
      expect((first!.getResponse() as any).details.reason).toBe('ai_workflow_nodes');
      const reversed = await caught(gate.assertIncludesAll(['vex_editor', 'ai_workflow_nodes'], 10));
      expect((reversed!.getResponse() as any).details.reason).toBe('vex_editor');
    });

    it.each([
      [true, true],
      [null, null],
      [true, null],
    ])('ai_workflow_nodes %p + vex_editor %p ⇒ allowed with one lookup', async (ai, vex) => {
      const { gate, planAccess } = build({
        switches: { ai_workflow_nodes_enabled: ai, vex_editor_enabled: vex },
      });
      await expect(gate.assertIncludesAll(both, 10)).resolves.toBeUndefined();
      expect(planAccess.switchesForStore).toHaveBeenCalledTimes(1);
    });

    it('no store, empty list or plan resolution failure ⇒ fail-open', async () => {
      const { gate, planAccess } = build({ error: new Error('redis down') });
      await expect(gate.assertIncludesAll(both, 10)).resolves.toBeUndefined();
      await expect(gate.assertIncludesAll(both, null)).resolves.toBeUndefined();
      await expect(gate.assertIncludesAll([], 10)).resolves.toBeUndefined();
      expect(planAccess.switchesForStore).toHaveBeenCalledTimes(1);
    });
  });

  it('auto_accounting off ⇒ isEnabled false; manual accounting stays in the message', async () => {
    const { gate } = build({ value: false });
    await expect(gate.isEnabled('auto_accounting', 10)).resolves.toBe(false);
    const error = await caught(gate.assertIncludes('auto_accounting', 10));
    expect((error!.getResponse() as any).message).toContain('Puedes seguir registrando tus asientos a mano');
  });

  it('organization events: union rule; restricts only when the organization answers false', async () => {
    const { gate, planAccess } = build();
    planAccess.switchesForOrganization = jest
      .fn()
      .mockResolvedValueOnce(switchesOf(false))
      .mockResolvedValueOnce(switchesOf(null))
      .mockRejectedValueOnce(new Error('db'));
    await expect(gate.isEnabledForOrganization('auto_accounting', 7)).resolves.toBe(false);
    await expect(gate.isEnabledForOrganization('auto_accounting', 7)).resolves.toBe(true);
    await expect(gate.isEnabledForOrganization('auto_accounting', 7)).resolves.toBe(true);
    await expect(gate.isEnabledForOrganization('auto_accounting', null)).resolves.toBe(true);
    expect(planAccess.switchesForOrganization).toHaveBeenCalledWith(7);
  });

  it.each([[true], [null]])('switch %p ⇒ allowed', async (value) => {
    const { gate } = build({ value });
    await expect(gate.assertIncludes('ai_workflow_nodes', 10)).resolves.toBeUndefined();
    await expect(gate.isEnabled('vex_editor', 10)).resolves.toBe(true);
  });

  describe('QUI-1522: strict grant (auto_payment_validation)', () => {
    const feature = 'auto_payment_validation';

    it('only an explicit true grants; false, undefined, no store or a failure do not', async () => {
      const on = build({ value: true }).gate;
      await expect(on.isGranted(feature, 10)).resolves.toBe(true);
      await expect(on.assertGranted(feature, 10)).resolves.toBeUndefined();
      await expect(on.isGranted(feature, null)).resolves.toBe(false);
      for (const opts of [{ value: false }, { value: null }, { error: new Error('redis down') }]) {
        const { gate } = build(opts);
        await expect(gate.isGranted(feature, 10)).resolves.toBe(false);
        const error = await caught(gate.assertGranted(feature, 10));
        expect(error!.errorCode).toBe('PLAN_MODULE_NOT_INCLUDED');
        expect((error!.getResponse() as any).details.reason).toBe(feature);
      }
    });

    it('says which plans include it, without repeating the cycles', async () => {
      const { gate, planAccess } = build({ value: false });
      planAccess.featureDenial.mockResolvedValue({ required_plans: [offers[0], { ...offers[0], cycle: 'annual' }] });
      await expect(gate.planNamesWith(feature)).resolves.toEqual(['IA Business']);
      planAccess.featureDenial.mockRejectedValue(new Error('db'));
      await expect(gate.planNamesWith(feature)).resolves.toEqual([]);
    });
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
      module_name: 'Flujos automatizados impulsados con IA',
      required_plans: [],
      upgrade_url: '/admin/subscription/plans?from=ai_workflow_nodes',
      reason: 'ai_workflow_nodes',
    });
  });
});

describe('warnIfPlanFeatureGateMissing (QUI-1092 r2)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('warns at construction when the gate is not injected', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    warnIfPlanFeatureGateMissing(undefined, 'AutoEntryService');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('PlanFeatureGateService is not injected in AutoEntryService');
  });

  it('stays silent when the gate is injected', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    warnIfPlanFeatureGateMissing({} as PlanFeatureGateService, 'AutoEntryService');
    expect(warn).not.toHaveBeenCalled();
  });
});

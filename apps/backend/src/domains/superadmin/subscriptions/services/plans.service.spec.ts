import { Prisma } from '@prisma/client';
import { PlansService } from './plans.service';
import { PlanSwitchesService } from '../../../../common/access/plan-switches.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { API_PLAN_AI_MESSAGE } from '../utils/api-plan-ai.util';
import { AI_CAPABILITIES } from '../../../store/subscriptions/types/ai-capabilities';

describe('PlansService', () => {
  let service: PlansService;
  let prisma: any;
  let tx: any;
  let rulesCache: { invalidate: jest.Mock };

  beforeEach(() => {
    // `tx` is the transaction client handed to the $transaction callback. It
    // mirrors the subset of Prisma methods the multi-cycle update()/create()
    // paths touch, so tests can assert on the in-transaction calls.
    tx = {
      subscription_plans: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(),
        create: jest.fn(),
        delete: jest.fn(),
      },
      store_subscriptions: {
        count: jest.fn().mockResolvedValue(0),
      },
      subscription_terms_acceptances: {
        count: jest.fn().mockResolvedValue(0),
      },
      plan_module_rules: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      plan_ai_entitlements: {
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        findMany: jest.fn().mockResolvedValue([]),
        upsert: jest.fn().mockResolvedValue({}),
      },
    };

    prisma = {
      subscription_plans: {
        findUnique: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      subscription_terms_acceptances: {
        count: jest.fn().mockResolvedValue(0),
      },
      plan_ai_entitlements: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      // Execute the callback with the tx client and ignore the isolation opts.
      $transaction: jest.fn((fn: any) => fn(tx)),
    };
    rulesCache = { invalidate: jest.fn() };
    service = new PlansService(
      prisma,
      rulesCache as unknown as PlanSwitchesService,
    );
  });

  function planFixture(overrides: Partial<any> = {}) {
    return {
      id: 1,
      code: 'pro',
      name: 'Pro Plan',
      plan_type: 'base',
      state: 'draft',
      billing_cycle: 'monthly',
      base_price: new Prisma.Decimal(99000),
      currency: 'COP',
      plan_group_code: 'pro',
      ...overrides,
    };
  }

  describe('create (scalar / legacy single-cycle)', () => {
    it('inserts with defaults when optional fields missing', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());

      await service.create({
        code: 'pro',
        name: 'Pro Plan',
        base_price: new Prisma.Decimal(99000) as any,
      } as any);

      const args = prisma.subscription_plans.create.mock.calls[0][0];
      expect(args.data.plan_type).toBe('base');
      expect(args.data.state).toBe('draft');
      expect(args.data.billing_cycle).toBe('monthly');
      expect(args.data.currency).toBe('COP');
      expect(args.data.grace_period_soft_days).toBe(5);
      expect(args.data.resellable).toBe(true);
      expect(args.data.is_promotional).toBe(false);
      // plan_group_code defaults to the plan code for single-cycle plans.
      expect(args.data.plan_group_code).toBe('pro');
    });

    it('throws SYS_CONFLICT_001 when code already exists', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      let err: any = null;
      try {
        await service.create({ code: 'pro', name: 'x', base_price: 1 } as any);
      } catch (e) {
        err = e;
      }
      expect(err).toBeTruthy();
      expect(err instanceof VendixHttpException).toBe(true);
      expect(prisma.subscription_plans.create).not.toHaveBeenCalled();
    });

    // feature_matrix canonical shape is an ARRAY of "what the plan includes"
    // items. It must reach the Prisma Json column as PLAIN objects (never the
    // class instances produced by @Type(() => PlanFeatureItemDto)).
    it('persists feature_matrix as a plain array of items', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());

      await service.create({
        code: 'pro',
        name: 'Pro Plan',
        base_price: 99000,
        feature_matrix: [
          {
            key: 'usuarios',
            label: 'Usuarios del equipo',
            enabled: true,
            is_limited: true,
            value: '1 usuario',
          },
          { key: 'api', label: 'API pública', enabled: false },
        ],
      } as any);

      const args = prisma.subscription_plans.create.mock.calls[0][0];
      expect(Array.isArray(args.data.feature_matrix)).toBe(true);
      expect(args.data.feature_matrix).toEqual([
        {
          key: 'usuarios',
          label: 'Usuarios del equipo',
          enabled: true,
          is_limited: true,
          value: '1 usuario',
        },
        { key: 'api', label: 'API pública', enabled: false },
      ]);
      // Plain objects only — no class instance leaks into the Json column.
      expect(args.data.feature_matrix[0].constructor).toBe(Object);
    });

    it('defaults feature_matrix to an empty array when omitted', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());

      await service.create({
        code: 'pro',
        name: 'Pro Plan',
        base_price: 99000,
      } as any);

      const args = prisma.subscription_plans.create.mock.calls[0][0];
      expect(args.data.feature_matrix).toEqual([]);
    });
  });

  describe('createMultiCycle (pricings[])', () => {
    const multiCycleDto = () =>
      ({
        code: 'pro',
        name: 'Pro Plan',
        is_default: true,
        pricings: [
          { billing_cycle: 'monthly', price: 99000, is_default: true },
          { billing_cycle: 'annual', price: 990000, is_default: false },
        ],
      }) as any;

    it('creates one row per cycle sharing plan_group_code; canonical keeps code, others suffixed', async () => {
      tx.subscription_plans.findUnique.mockResolvedValue(null);
      tx.subscription_plans.create.mockImplementation(({ data }: any) =>
        Promise.resolve({ id: 1, ...data }),
      );

      const result = await service.create(multiCycleDto());

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.subscription_plans.create).toHaveBeenCalledTimes(2);

      const created = tx.subscription_plans.create.mock.calls.map(
        (c: any[]) => c[0].data,
      );
      // Canonical cycle (is_default pricing) keeps the bare code.
      const monthly = created.find((d: any) => d.billing_cycle === 'monthly');
      const annual = created.find((d: any) => d.billing_cycle === 'annual');
      expect(monthly.code).toBe('pro');
      expect(annual.code).toBe('pro-annual');
      // Both rows share the same plan_group_code.
      expect(monthly.plan_group_code).toBe('pro');
      expect(annual.plan_group_code).toBe('pro');
      // Each row carries its own price.
      expect(monthly.base_price).toBe(99000);
      expect(annual.base_price).toBe(990000);
    });

    it('only the canonical row carries the global is_default flag', async () => {
      tx.subscription_plans.findUnique.mockResolvedValue(null);
      tx.subscription_plans.create.mockImplementation(({ data }: any) =>
        Promise.resolve({ id: 1, ...data }),
      );

      await service.create(multiCycleDto());

      const created = tx.subscription_plans.create.mock.calls.map(
        (c: any[]) => c[0].data,
      );
      const monthly = created.find((d: any) => d.billing_cycle === 'monthly');
      const annual = created.find((d: any) => d.billing_cycle === 'annual');
      // Global default flag (guarded by the partial unique index) lives only on
      // the canonical cycle, never on the secondary cycle rows.
      expect(monthly.is_default).toBe(true);
      expect(annual.is_default).toBe(false);
    });

    it('throws when not exactly one pricing is is_default=true', async () => {
      const dto = multiCycleDto();
      dto.pricings = [
        { billing_cycle: 'monthly', price: 99000, is_default: false },
        { billing_cycle: 'annual', price: 990000, is_default: false },
      ];
      await expect(service.create(dto)).rejects.toBeInstanceOf(
        VendixHttpException,
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('rejects duplicate billing cycles within the group', async () => {
      const dto = multiCycleDto();
      dto.pricings = [
        { billing_cycle: 'monthly', price: 99000, is_default: true },
        { billing_cycle: 'monthly', price: 88000, is_default: false },
      ];
      await expect(service.create(dto)).rejects.toBeInstanceOf(
        VendixHttpException,
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('rolls back (throws) when a derived code collides', async () => {
      // Canonical insert ok, secondary cycle code already taken.
      tx.subscription_plans.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(planFixture({ code: 'pro-annual' }));
      tx.subscription_plans.create.mockResolvedValue(planFixture());

      await expect(service.create(multiCycleDto())).rejects.toBeInstanceOf(
        VendixHttpException,
      );
    });
  });

  describe('findAll', () => {
    it('applies state and plan_type filters', async () => {
      prisma.subscription_plans.findMany.mockResolvedValue([]);
      prisma.subscription_plans.count.mockResolvedValue(0);

      await service.findAll({
        page: 1,
        limit: 10,
        state: 'active',
        plan_type: 'base',
      } as any);

      const args = prisma.subscription_plans.findMany.mock.calls[0][0];
      expect(args.where.state).toBe('active');
      expect(args.where.plan_type).toBe('base');
    });

    /**
     * Pagination moved OUT of the query: a multi-cycle plan is stored as one row
     * per billing cycle, so the list first resolves plan_group_code keys and
     * then paginates the collapsed groups. Asserting skip/take on the first
     * findMany would pin an internal step; the contract the controller consumes
     * is `meta`.
     */
    it('reports the requested page and limit in meta', async () => {
      prisma.subscription_plans.findMany.mockResolvedValue([]);
      prisma.subscription_plans.count.mockResolvedValue(0);

      const result = await service.findAll({ page: 2, limit: 25 } as any);

      expect(result.meta).toEqual({
        total: 0,
        page: 2,
        limit: 25,
        totalPages: 0,
      });
    });
  });

  describe('findOne', () => {
    it('returns the plan plus a pricings[] grouped by plan_group_code', async () => {
      const plan = planFixture();
      prisma.subscription_plans.findUnique.mockResolvedValue(plan);
      prisma.subscription_plans.findMany.mockResolvedValue([
        planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' }),
        planFixture({
          id: 2,
          code: 'pro-annual',
          billing_cycle: 'annual',
          base_price: new Prisma.Decimal(990000),
        }),
      ]);

      const result: any = await service.findOne(1);

      // Plan identity fields are preserved.
      expect(result.id).toBe(1);
      expect(result.code).toBe('pro');
      // Group is exposed as a pricings array, one entry per cycle.
      expect(result.pricings).toHaveLength(2);
      const monthly = result.pricings.find(
        (p: any) => p.billing_cycle === 'monthly',
      );
      const annual = result.pricings.find(
        (p: any) => p.billing_cycle === 'annual',
      );
      // Canonical cycle = the row whose code equals the group code.
      expect(monthly.is_default).toBe(true);
      expect(annual.is_default).toBe(false);

      const includeArgs =
        prisma.subscription_plans.findUnique.mock.calls[0][0];
      expect(includeArgs.include.parent_plan).toBeDefined();
      expect(includeArgs.include.partner_overrides).toBe(true);
    });

    it('falls back to the plan itself when the group resolves empty', async () => {
      const plan = planFixture({ plan_group_code: null });
      prisma.subscription_plans.findUnique.mockResolvedValue(plan);
      prisma.subscription_plans.findMany.mockResolvedValue([]);

      const result: any = await service.findOne(1);
      expect(result.pricings).toHaveLength(1);
      expect(result.pricings[0].billing_cycle).toBe('monthly');
    });

    it('throws SYS_NOT_FOUND_001 when plan missing', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      let err: any = null;
      try {
        await service.findOne(999);
      } catch (e) {
        err = e;
      }
      expect(err).toBeTruthy();
      expect(err instanceof VendixHttpException).toBe(true);
    });
  });

  describe('legacy tools_allowed (inert, N4)', () => {
    it('create: accepts tools_allowed without validating it', async () => {
      await service.create({
        code: 'x',
        name: 'X',
        ai_feature_flags: { tools_allowed: ['products.search'] },
      } as any);
      expect(prisma.subscription_plans.create).toHaveBeenCalled();
    });

    it("update: accepts any tools_allowed shape (unknown names, '*' mixed)", async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      await service.update(1, {
        ai_feature_flags: {
          tool_agents: {
            enabled: true,
            tools_allowed: ['*', 'brand.new', 'products.search'],
          },
        },
      } as any);
      expect(tx.subscription_plans.updateMany).toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('propagates shared fields to the whole group via updateMany', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());

      await service.update(1, { name: 'New' } as any);

      // Shared fields go through updateMany scoped by plan_group_code.
      expect(tx.subscription_plans.updateMany).toHaveBeenCalledTimes(1);
      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.where.plan_group_code).toBe('pro');
      expect(args.data.name).toBe('New');
      // Per-cycle fields (code) are never part of the shared payload.
      expect(args.data.code).toBeUndefined();
    });

    it('adds a new cycle row when pricings introduce an unseen billing_cycle', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      // Group currently has only the monthly canonical row.
      tx.subscription_plans.findMany.mockResolvedValue([
        planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' }),
      ]);
      tx.subscription_plans.findUnique.mockResolvedValue(null); // derived code free

      await service.update(1, {
        pricings: [
          { billing_cycle: 'monthly', price: 99000, is_default: true },
          { billing_cycle: 'annual', price: 990000, is_default: false },
        ],
      } as any);

      // Existing monthly row updated; new annual row created with suffixed code.
      expect(tx.subscription_plans.update).toHaveBeenCalled();
      const createArgs = tx.subscription_plans.create.mock.calls[0][0];
      expect(createArgs.data.billing_cycle).toBe('annual');
      expect(createArgs.data.plan_group_code).toBe('pro');
      // `code` is a required column — the new cycle row must carry the derived
      // `${group}-${cycle}` code, never be omitted (regression: Prisma rejects
      // the insert with "Argument `code` is missing").
      expect(createArgs.data.code).toBe('pro-annual');
    });

    it('archives (not deletes) a removed cycle that is still referenced by a subscription', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      tx.subscription_plans.findMany.mockResolvedValue([
        planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' }),
        planFixture({ id: 2, code: 'pro-annual', billing_cycle: 'annual' }),
      ]);
      // The annual cycle is referenced by a live subscription.
      tx.store_subscriptions.count.mockResolvedValue(1);

      await service.update(1, {
        pricings: [{ billing_cycle: 'monthly', price: 99000, is_default: true }],
      } as any);

      // Referenced removed cycle must be archived, never hard-deleted.
      expect(tx.subscription_plans.delete).not.toHaveBeenCalled();
      const archiveCall = tx.subscription_plans.update.mock.calls.find(
        (c: any[]) => c[0].data?.state === 'archived',
      );
      expect(archiveCall).toBeTruthy();
      expect(archiveCall[0].where.id).toBe(2);
    });

    it('hard-deletes a removed cycle with no subscription references', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      tx.subscription_plans.findMany.mockResolvedValue([
        planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' }),
        planFixture({ id: 2, code: 'pro-annual', billing_cycle: 'annual' }),
      ]);
      tx.store_subscriptions.count.mockResolvedValue(0);

      await service.update(1, {
        pricings: [{ billing_cycle: 'monthly', price: 99000, is_default: true }],
      } as any);

      expect(tx.subscription_plans.delete).toHaveBeenCalledWith({
        where: { id: 2 },
      });
    });

    it('archives (never deletes) a removed cycle with recorded terms acceptances', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      tx.subscription_plans.findMany.mockResolvedValue([
        planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' }),
        planFixture({ id: 2, code: 'pro-annual', billing_cycle: 'annual' }),
      ]);
      tx.store_subscriptions.count.mockResolvedValue(0);
      tx.subscription_terms_acceptances.count.mockResolvedValue(1);

      await service.update(1, {
        pricings: [{ billing_cycle: 'monthly', price: 99000, is_default: true }],
      } as any);

      expect(tx.subscription_plans.delete).not.toHaveBeenCalled();
      expect(tx.subscription_terms_acceptances.count).toHaveBeenCalledWith({
        where: { plan_id: 2 },
      });
    });

    it('borra las reglas de la matriz del ciclo removido ANTES del plan (FK RESTRICT)', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      tx.subscription_plans.findMany.mockResolvedValue([
        planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' }),
        planFixture({ id: 2, code: 'pro-annual', billing_cycle: 'annual' }),
      ]);
      tx.store_subscriptions.count.mockResolvedValue(0);

      await service.update(1, {
        pricings: [{ billing_cycle: 'monthly', price: 99000, is_default: true }],
      } as any);

      expect(tx.plan_module_rules.deleteMany).toHaveBeenCalledWith({
        where: { plan_id: 2 },
      });
      expect(
        tx.plan_module_rules.deleteMany.mock.invocationCallOrder[0],
      ).toBeLessThan(tx.subscription_plans.delete.mock.invocationCallOrder[0]);
      // T9: plan_ai_entitlements.plan_id is also ON DELETE RESTRICT.
      expect(tx.plan_ai_entitlements.deleteMany).toHaveBeenCalledWith({
        where: { plan_id: 2 },
      });
      expect(
        tx.plan_ai_entitlements.deleteMany.mock.invocationCallOrder[0],
      ).toBeLessThan(tx.subscription_plans.delete.mock.invocationCallOrder[0]);
      expect(rulesCache.invalidate).toHaveBeenCalledTimes(1);
    });

    it('no toca reglas al archivar un ciclo referenciado (la caché sí se invalida)', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      tx.subscription_plans.findMany.mockResolvedValue([
        planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' }),
        planFixture({ id: 2, code: 'pro-annual', billing_cycle: 'annual' }),
      ]);
      tx.store_subscriptions.count.mockResolvedValue(1);

      await service.update(1, {
        pricings: [{ billing_cycle: 'monthly', price: 99000, is_default: true }],
      } as any);

      expect(tx.plan_module_rules.deleteMany).not.toHaveBeenCalled();
      expect(tx.plan_ai_entitlements.deleteMany).not.toHaveBeenCalled();
      // QUI-680b: every plan write refreshes the plan cache (emission flag).
      expect(rulesCache.invalidate).toHaveBeenCalledTimes(1);
    });

    it('propagates feature_matrix to the whole group as a plain array', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());

      await service.update(1, {
        feature_matrix: [
          { key: 'pos', label: 'POS', enabled: true, is_limited: false },
          { key: 'api', label: 'API', enabled: false },
        ],
      } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.where.plan_group_code).toBe('pro');
      expect(args.data.feature_matrix).toEqual([
        { key: 'pos', label: 'POS', enabled: true, is_limited: false },
        { key: 'api', label: 'API', enabled: false },
      ]);
    });

    it('inherits the existing feature_matrix on a newly created cycle row', async () => {
      const items = [
        { key: 'pos', label: 'POS', enabled: true },
        { key: 'api', label: 'API', enabled: false },
      ];
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({ feature_matrix: items }),
      );
      tx.subscription_plans.findMany.mockResolvedValue([
        planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' }),
      ]);
      tx.subscription_plans.findUnique.mockResolvedValue(null);

      await service.update(1, {
        pricings: [
          { billing_cycle: 'monthly', price: 99000, is_default: true },
          { billing_cycle: 'annual', price: 990000, is_default: false },
        ],
      } as any);

      const createArgs = tx.subscription_plans.create.mock.calls[0][0];
      expect(createArgs.data.billing_cycle).toBe('annual');
      expect(createArgs.data.feature_matrix).toEqual(items);
    });

    /**
     * Legacy rows can carry a NULL plan_group_code. `groupCode` already falls
     * back to the plan code, but leaving the column null keeps the row OUT of
     * its own group, so the updateMany skips it and every shared field written
     * from that point on is lost silently.
     */
    it('auto-heals a null plan_group_code to the plan code inside the transaction', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({ plan_group_code: null }),
      );

      await service.update(1, { name: 'New' } as any);

      const healCall = tx.subscription_plans.update.mock.calls.find(
        (c: any[]) => c[0].data?.plan_group_code === 'pro',
      );
      expect(healCall).toBeTruthy();
      expect(healCall[0].where.id).toBe(1);
      // The shared propagation targets that very same group code.
      expect(
        tx.subscription_plans.updateMany.mock.calls[0][0].where
          .plan_group_code,
      ).toBe('pro');
    });

    it('does not rewrite plan_group_code when the row already has one', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());

      await service.update(1, { name: 'New' } as any);

      const healCall = tx.subscription_plans.update.mock.calls.find(
        (c: any[]) => c[0].data?.plan_group_code !== undefined,
      );
      expect(healCall).toBeFalsy();
    });

    it('throws SYS_NOT_FOUND_001 when the plan does not exist', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      await expect(
        service.update(999, { name: 'x' } as any),
      ).rejects.toBeInstanceOf(VendixHttpException);
    });

    it('propagates is_ai_plan to the whole group via updateMany', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());

      await service.update(1, { is_ai_plan: true } as any);

      expect(tx.subscription_plans.updateMany).toHaveBeenCalledTimes(1);
      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.where.plan_group_code).toBe('pro');
      expect(args.data.is_ai_plan).toBe(true);
    });

    it('inherits is_ai_plan on a newly created cycle row', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({ is_ai_plan: true }),
      );
      tx.subscription_plans.findMany.mockResolvedValue([
        planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' }),
      ]);
      tx.subscription_plans.findUnique.mockResolvedValue(null);

      await service.update(1, {
        pricings: [
          { billing_cycle: 'monthly', price: 99000, is_default: true },
          { billing_cycle: 'annual', price: 990000, is_default: false },
        ],
      } as any);

      const createArgs = tx.subscription_plans.create.mock.calls[0][0];
      expect(createArgs.data.billing_cycle).toBe('annual');
      expect(createArgs.data.is_ai_plan).toBe(true);
    });
  });

  describe('QUI-1092 interruptores vex_editor_enabled y auto_accounting_enabled (flujos con IA = clave del feature_matrix)', () => {
    it('create sin interruptores ⇒ no los envía (default de columna: Vex encendido, contabilidad automática apagada)', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());

      await service.create({ code: 'pro', name: 'Pro', base_price: 1 } as any);

      const args = prisma.subscription_plans.create.mock.calls[0][0];
      expect(args.data).not.toHaveProperty('vex_editor_enabled');
      expect(args.data).not.toHaveProperty('auto_accounting_enabled');
      // No column for the AI workflow switch.
      expect(args.data).not.toHaveProperty('ai_workflow_nodes_enabled');
    });

    it('create con interruptores los persiste en todos los ciclos', async () => {
      tx.subscription_plans.findUnique.mockResolvedValue(null);
      tx.subscription_plans.create.mockImplementation(({ data }: any) => data);
      await service.create({
        code: 'biz',
        name: 'Biz',
        vex_editor_enabled: false,
        auto_accounting_enabled: true,
        pricings: [
          { billing_cycle: 'monthly', price: 1, is_default: true },
          { billing_cycle: 'annual', price: 10, is_default: false },
        ],
      } as any);
      const rows = tx.subscription_plans.create.mock.calls.map((call: any) => [
        call[0].data.vex_editor_enabled,
        call[0].data.auto_accounting_enabled,
      ]);
      expect(rows).toEqual([
        [false, true],
        [false, true],
      ]);
      expect(rulesCache.invalidate).toHaveBeenCalledTimes(1);
    });

    it('update los propaga a todo el grupo e invalida la caché (sin desplegar código)', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());

      await service.update(1, {
        vex_editor_enabled: false,
        auto_accounting_enabled: true,
      } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.where.plan_group_code).toBe('pro');
      expect(args.data).toMatchObject({
        vex_editor_enabled: false,
        auto_accounting_enabled: true,
      });
      expect(rulesCache.invalidate).toHaveBeenCalledTimes(1);
    });

    it('update sin interruptores conserva los guardados', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());

      await service.update(1, { name: 'Pro 2' } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.data).not.toHaveProperty('vex_editor_enabled');
      expect(args.data).not.toHaveProperty('auto_accounting_enabled');
      // No column for the AI workflow switch.
      expect(args.data).not.toHaveProperty('ai_workflow_nodes_enabled');
    });

    it('un ciclo nuevo hereda los interruptores guardados', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({ vex_editor_enabled: false, auto_accounting_enabled: true }),
      );
      tx.subscription_plans.findMany.mockResolvedValue([
        planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' }),
      ]);
      tx.subscription_plans.findUnique.mockResolvedValue(null);

      await service.update(1, {
        pricings: [
          { billing_cycle: 'monthly', price: 99000, is_default: true },
          { billing_cycle: 'annual', price: 990000, is_default: false },
        ],
      } as any);
      expect(tx.subscription_plans.create.mock.calls[0][0].data).toMatchObject({
        vex_editor_enabled: false,
        auto_accounting_enabled: true,
      });
    });
  });

  describe('QUI-1522 auto_payment_validation_enabled (validación automática de pagos con IA)', () => {
    it('create sin el interruptor no lo envía: queda apagado por el default de la columna', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());
      await service.create({ code: 'pro', name: 'Pro', base_price: 1 } as any);
      expect(prisma.subscription_plans.create.mock.calls[0][0].data).not.toHaveProperty('auto_payment_validation_enabled');
    });

    it('update lo guarda en todo el grupo e invalida la caché; sin el campo lo conserva', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      await service.update(1, { auto_payment_validation_enabled: true } as any);
      expect(tx.subscription_plans.updateMany.mock.calls[0][0].data).toMatchObject({ auto_payment_validation_enabled: true });
      expect(rulesCache.invalidate).toHaveBeenCalledTimes(1);
      tx.subscription_plans.updateMany.mockClear();
      await service.update(1, { name: 'Pro 2' } as any);
      expect(tx.subscription_plans.updateMany.mock.calls[0][0].data).not.toHaveProperty('auto_payment_validation_enabled');
    });

    it('un ciclo nuevo hereda el valor guardado', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture({ auto_payment_validation_enabled: true }));
      tx.subscription_plans.findMany.mockResolvedValue([planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' })]);
      tx.subscription_plans.findUnique.mockResolvedValue(null);
      await service.update(1, {
        pricings: [
          { billing_cycle: 'monthly', price: 99000, is_default: true },
          { billing_cycle: 'annual', price: 990000, is_default: false },
        ],
      } as any);
      expect(tx.subscription_plans.create.mock.calls[0][0].data).toMatchObject({ auto_payment_validation_enabled: true });
    });
  });

  describe('QUI-1093 max_concurrent_sessions (usuarios conectados a la vez)', () => {
    it('create without the field ⇒ NULL (unlimited)', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());

      await service.create({ code: 'pro', name: 'Pro', base_price: 1 } as any);

      const args = prisma.subscription_plans.create.mock.calls[0][0];
      expect(args.data.max_concurrent_sessions).toBeNull();
    });

    it('create with the field persists it', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());

      await service.create({
        code: 'impulsa',
        name: 'Vendix Impulsa',
        base_price: 1,
        max_concurrent_sessions: 1,
      } as any);

      const args = prisma.subscription_plans.create.mock.calls[0][0];
      expect(args.data.max_concurrent_sessions).toBe(1);
    });

    it.each([
      [1, 1],
      [null, null],
    ])('update with %p propagates to the whole group', async (sent, stored) => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());

      await service.update(1, { max_concurrent_sessions: sent } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.where.plan_group_code).toBe('pro');
      expect(args.data).toHaveProperty('max_concurrent_sessions', stored);
    });

    it('update without the field keeps the stored value', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());

      await service.update(1, { name: 'Pro 2' } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.data).not.toHaveProperty('max_concurrent_sessions');
    });
  });

  describe('PR A planes — tax_rate_pct, terms and is_api_plan', () => {
    it('create without the fields ⇒ 0 % tax, no terms (version 0), not an API plan', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());

      await service.create({ code: 'pro', name: 'Pro', base_price: 1 } as any);

      const args = prisma.subscription_plans.create.mock.calls[0][0];
      expect(args.data.tax_rate_pct).toBe(0);
      expect(args.data.terms_text).toBeNull();
      expect(args.data.terms_version).toBe(0);
      expect(args.data.is_api_plan).toBe(false);
    });

    it('create with the fields persists them; terms start at version 1', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());

      await service.create({
        code: 'api',
        name: 'API',
        base_price: 1,
        tax_rate_pct: 19,
        terms_text: '  Términos del plan API  ',
        is_api_plan: true,
      } as any);

      const args = prisma.subscription_plans.create.mock.calls[0][0];
      expect(args.data.tax_rate_pct).toBe(19);
      expect(args.data.terms_text).toBe('Términos del plan API');
      expect(args.data.terms_version).toBe(1);
      expect(args.data.is_api_plan).toBe(true);
    });

    it('update with new terms text bumps the version for the whole group', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({ terms_text: 'v1', terms_version: 1 }),
      );

      await service.update(1, {
        terms_text: 'v2',
        tax_rate_pct: 5,
        is_api_plan: true,
      } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.where.plan_group_code).toBe('pro');
      expect(args.data).toMatchObject({
        terms_text: 'v2',
        terms_version: 2,
        tax_rate_pct: 5,
        is_api_plan: true,
      });
    });

    it('update with the same terms text keeps the version', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({ terms_text: 'v1', terms_version: 1 }),
      );

      await service.update(1, { terms_text: ' v1 ' } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.data).not.toHaveProperty('terms_text');
      expect(args.data).not.toHaveProperty('terms_version');
    });

    it('update without the fields keeps the stored values', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());

      await service.update(1, { name: 'Pro 2' } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.data).not.toHaveProperty('tax_rate_pct');
      expect(args.data).not.toHaveProperty('terms_text');
      expect(args.data).not.toHaveProperty('terms_version');
      expect(args.data).not.toHaveProperty('is_api_plan');
    });

    // 3A — an API plan carries no AI.
    it.each([
      ['is_ai_plan', { is_ai_plan: true }],
      [
        'ai_entitlements',
        {
          ai_entitlements: [
            {
              agent_key: 'vex',
              capability_key: 'chat',
              enabled: true,
              on_limit: 'block',
            },
          ],
        },
      ],
      ['ai_feature_flags', { ai_feature_flags: { text_generation: { enabled: true } } }],
    ])('create an API plan with %s on ⇒ 400, nothing saved', async (input, ai) => {
      const err = await service
        .create({
          code: 'api',
          name: 'API',
          base_price: 1,
          is_api_plan: true,
          ...ai,
        } as any)
        .catch((e: VendixHttpException) => e);

      expect(err).toBeInstanceOf(VendixHttpException);
      expect((err as VendixHttpException).message).toBe(API_PLAN_AI_MESSAGE);
      expect(
        ((err as VendixHttpException).getResponse() as any).details,
      ).toEqual({ field: 'is_api_plan', active_ai_inputs: [input] });
      expect(prisma.subscription_plans.create).not.toHaveBeenCalled();
    });

    it('create an API plan with only engine config (async_queue) and AI off ⇒ saved', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());

      await service.create({
        code: 'api',
        name: 'API',
        base_price: 1,
        is_api_plan: true,
        is_ai_plan: false,
        ai_feature_flags: {
          async_queue: { enabled: true },
          text_generation: { enabled: false },
        },
      } as any);

      expect(prisma.subscription_plans.create).toHaveBeenCalled();
    });

    it('update turning a stored AI plan into an API plan ⇒ 400, nothing saved', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({ is_ai_plan: true, is_api_plan: false }),
      );

      await expect(
        service.update(1, { is_api_plan: true } as any),
      ).rejects.toMatchObject({ message: API_PLAN_AI_MESSAGE });
      expect(tx.subscription_plans.updateMany).not.toHaveBeenCalled();
    });

    it('update of a stored API plan switching AI flags on ⇒ 400', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({ is_api_plan: true }),
      );

      await expect(
        service.update(1, {
          ai_feature_flags: { streaming_chat: { enabled: true } },
        } as any),
      ).rejects.toMatchObject({ message: API_PLAN_AI_MESSAGE });
      expect(tx.subscription_plans.updateMany).not.toHaveBeenCalled();
    });

    it('update turning an API plan on while switching its AI off ⇒ saved', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({ is_ai_plan: true, is_api_plan: false }),
      );

      await service.update(1, { is_api_plan: true, is_ai_plan: false } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.data).toMatchObject({ is_api_plan: true, is_ai_plan: false });
    });

    // A plan sold with AI: every legacy AI feature on, no capability rows yet
    // (they come from the legacy translation of these flags).
    const AI_ON_FLAGS = {
      async_queue: { enabled: true },
      vex_agent: { enabled: true },
      streaming_chat: { enabled: true },
      text_generation: { enabled: true },
      realtime_voice: { enabled: true },
      rag_embeddings: { enabled: true },
      conversations: { enabled: true },
      tool_agents: { enabled: true },
    };
    const allAIOff = () =>
      AI_CAPABILITIES.map((def) => ({
        agent_key: def.agent_key,
        capability_key: def.capability_key,
        enabled: false,
        cap_value: null,
        on_limit: 'warn',
      }));

    it('update turning a plan with AI on into an API plan with every capability sent off ⇒ saved, AI flags off', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({
          is_ai_plan: true,
          is_api_plan: false,
          ai_feature_flags: AI_ON_FLAGS,
        }),
      );

      // What the plan form sends for an API plan (no ai_feature_flags).
      await service.update(1, {
        is_api_plan: true,
        is_ai_plan: false,
        ai_entitlements: allAIOff(),
      } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.data).toMatchObject({ is_api_plan: true, is_ai_plan: false });
      const saved = args.data.ai_feature_flags as Record<string, any>;
      for (const key of Object.keys(AI_ON_FLAGS).filter((k) => k !== 'async_queue')) {
        expect(saved[key].enabled).toBe(false);
      }
    });

    it('update turning a plan into an API plan while its STORED capability rows are on ⇒ 400, nothing saved', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({ is_ai_plan: false, is_api_plan: false, ai_feature_flags: {} }),
      );
      prisma.plan_ai_entitlements.findMany.mockResolvedValue([
        {
          agent_key: 'vexi',
          capability_key: 'agent',
          enabled: true,
          cap_value: null,
          on_limit: 'warn',
        },
      ]);

      await expect(
        service.update(1, { is_api_plan: true } as any),
      ).rejects.toMatchObject({ message: API_PLAN_AI_MESSAGE });
      expect(prisma.plan_ai_entitlements.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { plan_id: 1 } }),
      );
      expect(tx.subscription_plans.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('QUI-680b electronic_emission_enabled (tri-state)', () => {
    it('create without the flag ⇒ NULL ("not defined") and invalidates the cache', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());

      await service.create({ code: 'pro', name: 'Pro', base_price: 1 } as any);

      const args = prisma.subscription_plans.create.mock.calls[0][0];
      expect(args.data.electronic_emission_enabled).toBeNull();
      expect(rulesCache.invalidate).toHaveBeenCalledTimes(1);
    });

    it('create with the flag persists it (single and multi-cycle)', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());
      await service.create({
        code: 'pro',
        name: 'Pro',
        base_price: 1,
        electronic_emission_enabled: false,
      } as any);
      expect(
        prisma.subscription_plans.create.mock.calls[0][0].data
          .electronic_emission_enabled,
      ).toBe(false);

      tx.subscription_plans.findUnique.mockResolvedValue(null);
      tx.subscription_plans.create.mockImplementation(({ data }: any) => data);
      await service.create({
        code: 'biz',
        name: 'Biz',
        electronic_emission_enabled: true,
        pricings: [
          { billing_cycle: 'monthly', price: 1, is_default: true },
          { billing_cycle: 'annual', price: 10, is_default: false },
        ],
      } as any);
      const rows = tx.subscription_plans.create.mock.calls.map(
        (call: any) => call[0].data.electronic_emission_enabled,
      );
      expect(rows).toEqual([true, true]);
      expect(rulesCache.invalidate).toHaveBeenCalledTimes(2);
    });

    it.each([
      [false, false],
      [true, true],
      [null, null],
    ])('update with %p propagates to the whole group', async (sent, stored) => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());

      await service.update(1, { electronic_emission_enabled: sent } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.where.plan_group_code).toBe('pro');
      expect(args.data).toHaveProperty('electronic_emission_enabled', stored);
      expect(rulesCache.invalidate).toHaveBeenCalledTimes(1);
    });

    it('update without the flag keeps the stored value', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());

      await service.update(1, { name: 'Pro 2' } as any);

      const args = tx.subscription_plans.updateMany.mock.calls[0][0];
      expect(args.data).not.toHaveProperty('electronic_emission_enabled');
      expect(rulesCache.invalidate).toHaveBeenCalledTimes(1);
    });

    it('a new cycle inherits the stored flag, or takes the one sent', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(
        planFixture({ electronic_emission_enabled: true }),
      );
      tx.subscription_plans.findMany.mockResolvedValue([
        planFixture({ id: 1, code: 'pro', billing_cycle: 'monthly' }),
      ]);
      tx.subscription_plans.findUnique.mockResolvedValue(null);
      const pricings = [
        { billing_cycle: 'monthly', price: 99000, is_default: true },
        { billing_cycle: 'annual', price: 990000, is_default: false },
      ];

      await service.update(1, { pricings } as any);
      expect(
        tx.subscription_plans.create.mock.calls[0][0].data
          .electronic_emission_enabled,
      ).toBe(true);

      await service.update(1, {
        pricings,
        electronic_emission_enabled: null,
      } as any);
      expect(
        tx.subscription_plans.create.mock.calls[1][0].data
          .electronic_emission_enabled,
      ).toBeNull();
    });

    it('archive invalidates the cache (the plan stops being offered)', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      prisma.subscription_plans.update.mockResolvedValue(
        planFixture({ state: 'archived' }),
      );
      await service.archive(1);
      expect(rulesCache.invalidate).toHaveBeenCalledTimes(1);
    });
  });

  describe('archive', () => {
    it('sets state=archived and archived_at (no delete)', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      prisma.subscription_plans.update.mockResolvedValue(
        planFixture({ state: 'archived' }),
      );

      await service.archive(1);

      expect(prisma.subscription_plans.delete).not.toHaveBeenCalled();
      const args = prisma.subscription_plans.update.mock.calls[0][0];
      expect(args.data.state).toBe('archived');
      expect(args.data.archived_at).toBeInstanceOf(Date);
    });
  });

  describe('remove', () => {
    it('deletes plan when it exists', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      tx.subscription_plans.delete.mockResolvedValue(planFixture());

      await service.remove(1);

      expect(tx.subscription_plans.delete).toHaveBeenCalledWith({
        where: { id: 1 },
      });
    });

    it('borra las reglas de la matriz antes del plan, dentro de la transacción', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      tx.subscription_plans.delete.mockResolvedValue(planFixture());

      await service.remove(1);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(tx.plan_module_rules.deleteMany).toHaveBeenCalledWith({
        where: { plan_id: 1 },
      });
      expect(
        tx.plan_module_rules.deleteMany.mock.invocationCallOrder[0],
      ).toBeLessThan(tx.subscription_plans.delete.mock.invocationCallOrder[0]);
      expect(tx.plan_ai_entitlements.deleteMany).toHaveBeenCalledWith({
        where: { plan_id: 1 },
      });
      expect(
        tx.plan_ai_entitlements.deleteMany.mock.invocationCallOrder[0],
      ).toBeLessThan(tx.subscription_plans.delete.mock.invocationCallOrder[0]);
      expect(prisma.subscription_plans.delete).not.toHaveBeenCalled();
      expect(rulesCache.invalidate).toHaveBeenCalledTimes(1);
    });

    it('refuses to delete a plan with recorded terms acceptances (archive it instead)', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      prisma.subscription_terms_acceptances.count.mockResolvedValue(2);

      await expect(service.remove(1)).rejects.toMatchObject({
        errorCode: ErrorCodes.SYS_CONFLICT_001.code,
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.subscription_plans.delete).not.toHaveBeenCalled();
    });

    it('throws SYS_NOT_FOUND_001 when plan missing', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      let err: any = null;
      try {
        await service.remove(999);
      } catch (e) {
        err = e;
      }
      expect(err).toBeTruthy();
      expect(err instanceof VendixHttpException).toBe(true);
      expect(tx.subscription_plans.delete).not.toHaveBeenCalled();
      expect(tx.plan_module_rules.deleteMany).not.toHaveBeenCalled();
    });
  });

  // Note: remove() does not check for active subscriptions nor throw PLAN_001 in current source.
  // ErrorCodes.PLAN_001 exists in registry but is not wired into remove().
  it('ErrorCodes registry contains PLAN_001 for future wiring', () => {
    expect(ErrorCodes.PLAN_001).toBeDefined();
  });

  describe('P7.1 workflow_limits', () => {
    const updateData = () => tx.subscription_plans.updateMany.mock.calls[0][0].data;

    it('create persists a valid workflow_limits object and keeps null keys (unlimited)', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());
      await service.create({
        code: 'pro',
        name: 'Pro',
        base_price: 1,
        workflow_limits: { monthly_instances: 500, storage_bytes: null },
      } as any);
      expect(prisma.subscription_plans.create.mock.calls[0][0].data.workflow_limits).toEqual({
        monthly_instances: 500,
        storage_bytes: null,
      });
    });

    it('create without workflow_limits leaves the column out (platform defaults)', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      prisma.subscription_plans.create.mockResolvedValue(planFixture());
      await service.create({ code: 'pro', name: 'Pro', base_price: 1 } as any);
      expect(prisma.subscription_plans.create.mock.calls[0][0].data).not.toHaveProperty('workflow_limits');
    });

    it('create rejects an invalid object with WORKFLOW_LIMITS_INVALID and writes nothing', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(null);
      const err: any = await service
        .create({ code: 'pro', name: 'Pro', base_price: 1, workflow_limits: { monthly_instances: -1 } } as any)
        .catch((e) => e);
      expect(err).toBeInstanceOf(VendixHttpException);
      expect(err.errorCode).toBe('WORKFLOW_LIMITS_INVALID');
      expect(prisma.subscription_plans.create).not.toHaveBeenCalled();
    });

    it('update persists the limits, null clears the column, absent keeps it', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      await service.update(1, { workflow_limits: { monthly_http_calls: 10 } } as any);
      expect(updateData().workflow_limits).toEqual({ monthly_http_calls: 10 });

      tx.subscription_plans.updateMany.mockClear();
      await service.update(1, { workflow_limits: null } as any);
      expect(updateData().workflow_limits).toBe(Prisma.DbNull);

      tx.subscription_plans.updateMany.mockClear();
      await service.update(1, { name: 'Otro' } as any);
      expect(updateData()).not.toHaveProperty('workflow_limits');
    });

    it('update rejects an unknown key with WORKFLOW_LIMITS_INVALID and writes nothing', async () => {
      prisma.subscription_plans.findUnique.mockResolvedValue(planFixture());
      const err: any = await service.update(1, { workflow_limits: { nope: 1 } } as any).catch((e) => e);
      expect(err.errorCode).toBe('WORKFLOW_LIMITS_INVALID');
      expect(tx.subscription_plans.updateMany).not.toHaveBeenCalled();
    });
  });
});

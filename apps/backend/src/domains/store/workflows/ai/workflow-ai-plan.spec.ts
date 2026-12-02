import { VendixHttpException } from '@common/errors';
import {
  WORKFLOW_SCHEMA_V1,
  WorkflowDefinitionV1,
  WorkflowStageDef,
} from '@common/workflows/contract';
import {
  buildWorkflowKit,
  purchaseDefinition,
  seedDefinition,
  seedPeople,
  seedWorkGroup,
} from '../../../../testing/workflows/workflow-test-kit';
import { WorkflowDefinitionsService } from '../definitions/workflow-definitions.service';
import { AiStepRow } from '../engine/workflow-ai-step.service';
import {
  WorkflowAiPlanService,
  definitionHasAiNodes,
  resolveAiWorkflowNodesFlag,
} from './workflow-ai-plan.service';

const failure = async (p: Promise<unknown>) => {
  try {
    await p;
    return undefined;
  } catch (e) {
    return e instanceof VendixHttpException
      ? { code: e.errorCode, details: (e.getResponse() as any)?.details ?? (e as any).details, message: e.message }
      : { code: `OTHER:${(e as Error).message}` };
  }
};

const FEATURE = 'flujos-automatizados-impulsados-con-ia';
const PLANS = [
  { code: 'emprendedor-pro-mensual', name: 'Emprendedor', base_price: 99, currency: 'COP', billing_cycle: 'monthly', state: 'active', archived_at: null, is_promotional: false, resellable: true, is_ai_plan: false, feature_matrix: [{ key: 'todo-lo-de-emprendedor', label: 'Todo', enabled: true }] },
  { code: 'ia-business-mensual', name: 'IA Business', base_price: 499, currency: 'COP', billing_cycle: 'monthly', state: 'active', archived_at: null, is_promotional: false, resellable: true, is_ai_plan: true, feature_matrix: [{ key: FEATURE, label: 'Flujos Automatizados impulsados con IA', enabled: true }] },
];

/** Real gate over a mocked plan in force and plan table. */
function planService(
  code: string | null,
  plans: Array<Record<string, unknown>> = PLANS,
  trial = false,
) {
  const current = code
    ? { code, name: String(plans.find((p) => p.code === code)?.name ?? code), cycle: 'monthly' }
    : null;
  const planAccess = {
    currentPlanStateForStore: jest.fn().mockResolvedValue({ plan: current, trial }),
  };
  const globalPrisma = { subscription_plans: { findMany: jest.fn().mockResolvedValue(plans) } };
  return new WorkflowAiPlanService(planAccess as any, globalPrisma as any);
}

const FIELDS: WorkflowDefinitionV1['fields'] = [
  { key: 'asunto', type: 'text', label: 'Asunto' },
  {
    key: 'tipo',
    type: 'select',
    label: 'Tipo',
    options: [
      { value: 'peticion', label: 'Petición' },
      { value: 'queja', label: 'Queja' },
    ],
  },
];

const aiStage: WorkflowStageDef = {
  key: 'ia',
  name: 'Clasificar con IA',
  type: 'ai',
  ai: { task: 'classify', instructions: 'Clasifica la PQR.', inputs: ['asunto'], outputs: ['tipo'] },
  transitions: [{ to: 'fin', on: 'auto' }],
} as WorkflowStageDef;

function aiFlow(extra: Partial<WorkflowDefinitionV1> = {}): WorkflowDefinitionV1 {
  return {
    schema: WORKFLOW_SCHEMA_V1,
    key: 'pqr',
    name: 'PQR',
    fields: FIELDS,
    stages: [
      {
        key: 'inicio',
        name: 'Inicio',
        type: 'form',
        start: true,
        assignee: { kind: 'user', user_id: 1 },
        form: { fields: ['asunto'] },
        transitions: [{ to: 'ia', on: 'submit' }],
      },
      aiStage,
      { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
    ],
    ...extra,
  } as WorkflowDefinitionV1;
}

describe('QUI-1094 · plan switch «Nodos de IA en flujos»', () => {
  describe('pure rules', () => {
    it('a flow has AI nodes when any stage is of type ai', () => {
      expect(definitionHasAiNodes(aiFlow())).toBe(true);
      expect(definitionHasAiNodes(purchaseDefinition())).toBe(false);
      expect(definitionHasAiNodes(null)).toBe(false);
    });

    it('the feature_matrix key wins when present (only false is off); otherwise is_ai_plan decides', () => {
      const entry = (enabled?: unknown) => ({ key: FEATURE, label: 'Flujos', ...(enabled === undefined ? {} : { enabled }) });
      expect(resolveAiWorkflowNodesFlag({ is_ai_plan: false, feature_matrix: [entry(true)] })).toBe(true);
      expect(resolveAiWorkflowNodesFlag({ is_ai_plan: false, feature_matrix: [entry()] })).toBe(true);
      expect(resolveAiWorkflowNodesFlag({ is_ai_plan: true, feature_matrix: [entry(false)] })).toBe(false);
      expect(resolveAiWorkflowNodesFlag({ is_ai_plan: true, feature_matrix: [{ key: 'otra', enabled: true }] })).toBe(true);
      expect(resolveAiWorkflowNodesFlag({ is_ai_plan: false, feature_matrix: [] })).toBe(false);
      expect(resolveAiWorkflowNodesFlag({ is_ai_plan: true, feature_matrix: null })).toBe(true);
      expect(resolveAiWorkflowNodesFlag({})).toBe(false);
    });

    it('unknown is null: no plan row, or a trial plan without the key', () => {
      const entry = (enabled: boolean) => ({ key: FEATURE, enabled });
      expect(resolveAiWorkflowNodesFlag(null)).toBeNull();
      expect(resolveAiWorkflowNodesFlag(undefined)).toBeNull();
      expect(resolveAiWorkflowNodesFlag({ is_ai_plan: false, feature_matrix: [] }, { trial: true })).toBeNull();
      expect(resolveAiWorkflowNodesFlag({ is_ai_plan: false, feature_matrix: [entry(false)] }, { trial: true })).toBe(false);
      expect(resolveAiWorkflowNodesFlag({ is_ai_plan: false, feature_matrix: [entry(true)] }, { trial: true })).toBe(true);
    });
  });

  describe('capabilities', () => {
    it('IA Business has the switch; the paywall offers only plans with the switch', async () => {
      const caps = await planService('ia-business-mensual').capabilities(1);
      expect(caps).toMatchObject({ ai_workflow_nodes_enabled: true });
      const low = await planService('emprendedor-pro-mensual').capabilities(1);
      expect(low).toMatchObject({ ai_workflow_nodes_enabled: false });
      expect(low.required_plans.map((p) => p.code)).toEqual(['ia-business-mensual']);
      expect(low.upgrade_url).toContain('plan=ia-business-mensual');
    });

    it('true, false and null from the plan in force', async () => {
      expect(await planService('ia-business-mensual').aiNodesAllowed(1)).toBe(true);
      expect(await planService('emprendedor-pro-mensual').aiNodesAllowed(1)).toBe(false);
      expect(await planService(null).aiNodesAllowed(1)).toBeNull();
    });

    it('a store without a resolvable plan (currentPlan → null) is unknown and never locked', async () => {
      const svc = planService(null);
      expect((await svc.capabilities(1)).ai_workflow_nodes_enabled).toBeNull();
      expect(await svc.isLocked(1, aiFlow())).toBe(false);
    });

    it('a plan code without a plan row is unknown and never locked', async () => {
      const svc = planService('plan-borrado');
      expect((await svc.capabilities(1)).ai_workflow_nodes_enabled).toBeNull();
      expect(await svc.isLocked(1, aiFlow())).toBe(false);
    });

    it('a trial plan without the key is unknown and never locked; with the key it decides', async () => {
      expect(await planService('emprendedor-pro-mensual', PLANS, true).isLocked(1, aiFlow())).toBe(false);
      const off = [{ ...PLANS[0], feature_matrix: [{ key: FEATURE, enabled: false }] }];
      expect(await planService('emprendedor-pro-mensual', off, true).isLocked(1, aiFlow())).toBe(true);
    });

    it('a DB error never locks (plan layer or plan table)', async () => {
      const svc = planService('emprendedor-pro-mensual');
      (svc as any).planAccess.currentPlanStateForStore.mockRejectedValue(new Error('db down'));
      expect(await svc.aiNodesAllowed(1)).toBeNull();
      expect(await svc.isLocked(1, aiFlow())).toBe(false);
      const table = planService('emprendedor-pro-mensual');
      (table as any).globalPrisma.subscription_plans.findMany.mockRejectedValue(new Error('db down'));
      expect(await table.isLocked(1, aiFlow())).toBe(false);
    });

    it('only false locks: a flow with AI nodes is locked only on the plan without the switch', async () => {
      expect(await planService('emprendedor-pro-mensual').isLocked(1, aiFlow())).toBe(true);
      expect(await planService('ia-business-mensual').isLocked(1, aiFlow())).toBe(false);
    });
  });

  describe('engine', () => {
    let kit: ReturnType<typeof buildWorkflowKit>;
    const outbox = (kind: string) => kit.db.table('workflow_outbox').filter((r) => r.kind === kind);
    const instances = () => kit.db.table('workflow_instances');

    function wire(code: string | null) {
      (kit.engine as any).starter.aiPlan = planService(code);
      (kit.aiStep as any).aiPlan = planService(code);
    }

    beforeEach(() => {
      kit = buildWorkflowKit();
      seedPeople(kit.db);
    });
    afterEach(() => jest.restoreAllMocks());

    it('without the switch a flow with AI nodes does not start: 403 paywall, no request created', async () => {
      wire('emprendedor-pro-mensual');
      seedDefinition(kit.db, aiFlow());
      const r = await failure(kit.engine.start({ definitionKey: 'pqr' }));
      expect(r?.code).toBe('PLAN_MODULE_NOT_INCLUDED');
      expect(r?.details).toMatchObject({ module: 'ai_workflow_nodes', reason: 'ai_workflow_nodes' });
      expect(r?.message).toContain('queda inactivo');
      expect(instances()).toHaveLength(0);
    });

    it('without the switch a flow WITHOUT AI nodes starts as always', async () => {
      wire('emprendedor-pro-mensual');
      seedDefinition(kit.db, purchaseDefinition());
      const r = await kit.engine.start({ definitionKey: 'purchase' });
      expect(r.instance.status).toBe('active');
    });

    it('with the switch the flow with AI nodes starts', async () => {
      wire('ia-business-mensual');
      seedDefinition(kit.db, aiFlow());
      const r = await kit.engine.start({ definitionKey: 'pqr' });
      expect(r.instance.status).toBe('active');
    });

    it('the scheduler does not fire a locked flow', async () => {
      wire('emprendedor-pro-mensual');
      const def = aiFlow({ triggers: [{ kind: 'schedule', cron: '0 8 * * *' }] });
      def.stages[0].assignee = { kind: 'role', role_key: 'manager' } as any;
      const { definitionId } = seedDefinition(kit.db, def);
      kit.as({ user_id: undefined });
      const r = await kit.engine.startScheduled({ definitionId, cron: '0 8 * * *', fireAt: '2026-12-02T13:00:00Z' });
      expect(r).toBeNull();
      expect(instances()).toHaveLength(0);
    });

    it('a live request reaching an AI step after the downgrade never calls the AI', async () => {
      wire('ia-business-mensual');
      seedDefinition(kit.db, aiFlow());
      const started = await kit.engine.start({ definitionKey: 'pqr' });
      const task = kit.db.table('workflow_tasks').find((t) => t.instance_id === started.instance.id)!;
      await kit.engine.completeTask({
        taskId: task.id,
        outcome: 'submit',
        values: { asunto: 'Cobro doble' },
        expectedRowVersion: started.instance.row_version,
      });
      wire('emprendedor-pro-mensual');
      const r = outbox('ai_step')[0];
      const row: AiStepRow = { id: r.id, store_id: r.store_id, instance_id: r.instance_id, payload: r.payload };
      await kit.aiStep.execute(row);
      expect(kit.aiGateway.run).not.toHaveBeenCalled();
      const failed = kit.db
        .table('workflow_instance_events')
        .find((e) => e.instance_id === started.instance.id && e.type === 'ai_step_failed');
      expect(failed?.payload).toMatchObject({ reason_code: 'plan_locked' });
    });

    it('an unknown plan (null) neither blocks the start nor settles the AI step as plan_locked', async () => {
      wire(null);
      seedDefinition(kit.db, aiFlow());
      const started = await kit.engine.start({ definitionKey: 'pqr' });
      expect(started.instance.status).toBe('active');
      const task = kit.db.table('workflow_tasks').find((t) => t.instance_id === started.instance.id)!;
      await kit.engine.completeTask({
        taskId: task.id,
        outcome: 'submit',
        values: { asunto: 'Cobro doble' },
        expectedRowVersion: started.instance.row_version,
      });
      const r = outbox('ai_step')[0];
      const row: AiStepRow = { id: r.id, store_id: r.store_id, instance_id: r.instance_id, payload: r.payload };
      await kit.aiStep.execute(row).catch(() => undefined);
      const locked = kit.db
        .table('workflow_instance_events')
        .find((e) => e.instance_id === started.instance.id && (e.payload as any)?.reason_code === 'plan_locked');
      expect(locked).toBeUndefined();
    });
  });

  describe('definitions: publish, switch on and list', () => {
    let kit: ReturnType<typeof buildWorkflowKit>;
    const designer = () => kit.as({ user_id: 1, permissions: ['store:workflows:design', 'store:workflows:read'] } as any);

    beforeEach(() => {
      kit = buildWorkflowKit();
      seedPeople(kit.db);
      seedWorkGroup(kit.db, 'board', [4, 5]);
    });
    afterEach(() => jest.restoreAllMocks());

    it('without the switch: cannot publish nor switch on, reads as locked; switching off works; the flow is kept', async () => {
      designer();
      // Published while the store had IA Business.
      const rich = new WorkflowDefinitionsService(kit.prisma, planService('ia-business-mensual'));
      const d = await rich.create({ name: 'PQR', key: 'pqr', definition: aiFlow() as any });
      await rich.publish(d.id);
      expect((await rich.list()).data[0].ai_plan_locked).toBe(false);

      const svc = new WorkflowDefinitionsService(kit.prisma, planService('emprendedor-pro-mensual'));
      expect((await svc.list()).data[0]).toMatchObject({ id: d.id, ai_plan_locked: true });
      expect((await svc.get(d.id)).ai_plan_locked).toBe(true);
      expect((await svc.setEnabled(d.id, false)).is_enabled).toBe(false);
      expect((await failure(svc.setEnabled(d.id, true)))?.code).toBe('PLAN_MODULE_NOT_INCLUDED');
      await svc.saveDraft(d.id, { definition: aiFlow({ name: 'PQR 2' }) as any });
      expect((await failure(svc.publish(d.id)))?.code).toBe('PLAN_MODULE_NOT_INCLUDED');

      // Back on IA Business: it can be switched on again, nothing was lost.
      expect((await rich.setEnabled(d.id, true)).is_enabled).toBe(true);
      expect(kit.db.table('workflow_versions')[0].definition.stages.some((s: any) => s.type === 'ai')).toBe(true);
    });

    it('a flow without AI nodes is unaffected by the plan', async () => {
      designer();
      const svc = new WorkflowDefinitionsService(kit.prisma, planService('emprendedor-pro-mensual'));
      const d = await svc.create({ name: 'Compra', key: 'purchase', definition: purchaseDefinition() as any });
      await svc.publish(d.id);
      expect((await svc.setEnabled(d.id, true)).is_enabled).toBe(true);
      expect((await svc.list()).data[0].ai_plan_locked).toBe(false);
    });
  });
});

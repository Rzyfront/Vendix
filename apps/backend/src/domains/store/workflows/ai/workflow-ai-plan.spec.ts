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
import { PlanFeatureGateService } from '../../subscriptions/services/plan-feature-gate.service';
import { WorkflowAiPlanService } from './workflow-ai-plan.service';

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

const IA_BUSINESS = { code: 'ia-business-mensual', name: 'IA Business', price: 499, currency: 'COP', cycle: 'monthly' };

/**
 * Real QUI-1092 resolver (`PlanFeatureGateService`) over a mocked plan in
 * force: `ai_workflow_nodes_enabled` is true, false or null (trial, exclusive
 * access), or the plan lookup fails (`'error'`).
 */
function planGate(value: boolean | null | 'error') {
  const current = { code: 'emprendedor-pro-mensual', name: 'Emprendedor', cycle: 'monthly' };
  const planAccess = {
    switchesForStore:
      value === 'error'
        ? jest.fn().mockRejectedValue(new Error('db down'))
        : jest.fn().mockResolvedValue({
            current,
            switches: {
              electronic_emission_enabled: null,
              ai_workflow_nodes_enabled: value,
              vex_editor_enabled: null,
              auto_accounting_enabled: null,
            },
          }),
    featureDenial: jest.fn().mockResolvedValue({
      module: 'ai_workflow_nodes',
      module_name: 'Flujos con IA',
      current_plan: current,
      required_plans: [IA_BUSINESS],
      upgrade_url: '/admin/subscription/plans?plan=ia-business-mensual&from=ai_workflow_nodes',
    }),
  };
  return new PlanFeatureGateService(planAccess as any);
}

const planService = (value: boolean | null | 'error') => new WorkflowAiPlanService(planGate(value));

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
  describe('flow gate over PlanFeatureGateService', () => {
    it('only false locks a flow with AI nodes; true and null (trial, exclusive access) allow', async () => {
      expect(await planService(true).isLocked(1, aiFlow())).toBe(false);
      expect(await planService(false).isLocked(1, aiFlow())).toBe(true);
      expect(await planService(null).isLocked(1, aiFlow())).toBe(false);
      expect(await planService(null).aiNodesAllowed(1)).toBe(true);
    });

    it('a flow without AI nodes is never locked, whatever the switch', async () => {
      expect(await planService(false).isLocked(1, purchaseDefinition())).toBe(false);
      await expect(planService(false).assertDefinitionAllowed(1, purchaseDefinition())).resolves.toBeUndefined();
    });

    it('false answers the QUI-1092 paywall 403; null and true pass', async () => {
      const r = await failure(planService(false).assertDefinitionAllowed(1, aiFlow()));
      expect(r?.code).toBe('PLAN_MODULE_NOT_INCLUDED');
      expect(r?.details).toMatchObject({ reason: 'ai_workflow_nodes', required_plans: [IA_BUSINESS] });
      await expect(planService(null).assertDefinitionAllowed(1, aiFlow())).resolves.toBeUndefined();
      await expect(planService(true).assertDefinitionAllowed(1, aiFlow())).resolves.toBeUndefined();
    });

    it('a plan lookup error never locks (fail-open)', async () => {
      expect(await planService('error').isLocked(1, aiFlow())).toBe(false);
    });

    it('without the QUI-1092 resolver wired nothing is locked', async () => {
      const svc = new WorkflowAiPlanService(undefined);
      expect(await svc.isLocked(1, aiFlow())).toBe(false);
    });
  });

  describe('engine', () => {
    let kit: ReturnType<typeof buildWorkflowKit>;
    const outbox = (kind: string) => kit.db.table('workflow_outbox').filter((r) => r.kind === kind);
    const instances = () => kit.db.table('workflow_instances');

    function wire(value: boolean | null) {
      const gate = planGate(value);
      (kit.engine as any).starter.aiPlan = new WorkflowAiPlanService(gate);
      (kit.aiStep as any).planFeatures = gate;
    }

    beforeEach(() => {
      kit = buildWorkflowKit();
      seedPeople(kit.db);
    });
    afterEach(() => jest.restoreAllMocks());

    it('without the switch a flow with AI nodes does not start: 403 paywall, no request created', async () => {
      wire(false);
      seedDefinition(kit.db, aiFlow());
      const r = await failure(kit.engine.start({ definitionKey: 'pqr' }));
      expect(r?.code).toBe('PLAN_MODULE_NOT_INCLUDED');
      expect(r?.details).toMatchObject({ module: 'ai_workflow_nodes', reason: 'ai_workflow_nodes' });
      expect(instances()).toHaveLength(0);
    });

    it('without the switch a flow WITHOUT AI nodes starts as always', async () => {
      wire(false);
      seedDefinition(kit.db, purchaseDefinition());
      const r = await kit.engine.start({ definitionKey: 'purchase' });
      expect(r.instance.status).toBe('active');
    });

    it('with the switch the flow with AI nodes starts', async () => {
      wire(true);
      seedDefinition(kit.db, aiFlow());
      const r = await kit.engine.start({ definitionKey: 'pqr' });
      expect(r.instance.status).toBe('active');
    });

    it('the scheduler does not fire a locked flow', async () => {
      wire(false);
      const def = aiFlow({ triggers: [{ kind: 'schedule', cron: '0 8 * * *' }] });
      def.stages[0].assignee = { kind: 'role', role_key: 'manager' } as any;
      const { definitionId } = seedDefinition(kit.db, def);
      kit.as({ user_id: undefined });
      const r = await kit.engine.startScheduled({ definitionId, cron: '0 8 * * *', fireAt: '2026-12-02T13:00:00Z' });
      expect(r).toBeNull();
      expect(instances()).toHaveLength(0);
    });

    it('a live request reaching an AI step after the downgrade never calls the AI: it pauses (QUI-1092)', async () => {
      wire(true);
      seedDefinition(kit.db, aiFlow());
      const started = await kit.engine.start({ definitionKey: 'pqr' });
      const task = kit.db.table('workflow_tasks').find((t) => t.instance_id === started.instance.id)!;
      await kit.engine.completeTask({
        taskId: task.id,
        outcome: 'submit',
        values: { asunto: 'Cobro doble' },
        expectedRowVersion: started.instance.row_version,
      });
      wire(false);
      const r = outbox('ai_step')[0];
      const row: AiStepRow = { id: r.id, store_id: r.store_id, instance_id: r.instance_id, payload: r.payload };
      await kit.aiStep.execute(row);
      expect(kit.aiGateway.run).not.toHaveBeenCalled();
      const paused = kit.db
        .table('workflow_instance_events')
        .find((e) => e.instance_id === started.instance.id && e.type === 'ai_step_paused');
      expect(paused?.payload).toMatchObject({ feature: 'ai_workflow_nodes' });
    });

    it('an unknown switch (null: trial, exclusive access) neither blocks the start nor pauses the AI step', async () => {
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
      const paused = kit.db
        .table('workflow_instance_events')
        .find((e) => e.instance_id === started.instance.id && e.type === 'ai_step_paused');
      expect(paused).toBeUndefined();
      expect(kit.aiGateway.run).toHaveBeenCalled();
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
      const rich = new WorkflowDefinitionsService(kit.prisma, planGate(true));
      const d = await rich.create({ name: 'PQR', key: 'pqr', definition: aiFlow() as any });
      await rich.publish(d.id);
      expect((await rich.list()).data[0].ai_plan_locked).toBe(false);

      const svc = new WorkflowDefinitionsService(kit.prisma, planGate(false));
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

    it('null (trial, exclusive access): a flow with AI nodes publishes, switches on and is not locked', async () => {
      designer();
      const svc = new WorkflowDefinitionsService(kit.prisma, planGate(null));
      const d = await svc.create({ name: 'PQR', key: 'pqr', definition: aiFlow() as any });
      await svc.publish(d.id);
      expect((await svc.setEnabled(d.id, true)).is_enabled).toBe(true);
      expect((await svc.list()).data[0].ai_plan_locked).toBe(false);
    });

    it('a flow without AI nodes is unaffected by the plan', async () => {
      designer();
      const svc = new WorkflowDefinitionsService(kit.prisma, planGate(false));
      const d = await svc.create({ name: 'Compra', key: 'purchase', definition: purchaseDefinition() as any });
      await svc.publish(d.id);
      expect((await svc.setEnabled(d.id, true)).is_enabled).toBe(true);
      expect((await svc.list()).data[0].ai_plan_locked).toBe(false);
    });
  });
});

import { WorkflowDefinitionV1, WORKFLOW_SCHEMA_V1 } from '@common/workflows/contract';
import { agentResolutionKey } from './workflow-agent-step.logic';
import { WorkflowTickService } from './workflow-tick.service';

/**
 * QUI-1215 B · the tick moves an `ai_agent` stage once its turn resolved:
 * the branch of the recorded outcome, or the main path `replied`.
 */
const definition: WorkflowDefinitionV1 = {
  schema: WORKFLOW_SCHEMA_V1,
  key: 'wa',
  name: 'WA',
  fields: [],
  triggers: [{ kind: 'event', event: 'whatsapp.message_received' }],
  stages: [
    {
      key: 'responder',
      name: 'Responder con IA',
      type: 'ai_agent',
      start: true,
      agent: { rules: 'x', replies_cap: 3 },
      transitions: [
        { to: 'humano', on: 'handoff' },
        { to: 'fin', on: 'replied' },
      ],
    },
    { key: 'humano', name: 'Humano', type: 'automatic', transitions: [{ to: 'fin', on: 'auto' }] },
    { key: 'fin', name: 'Fin', type: 'end', outcome: 'completed' },
  ],
};

function setup(resolved: Record<string, unknown> | null) {
  const instance = {
    id: 8,
    store_id: 5,
    status: 'active',
    version_id: 1,
    stage_entry_seq: 2,
    current_stage_key: 'responder',
    row_version: 4,
    data: {},
  };
  const tx: any = {
    workflow_instances: { findFirst: jest.fn().mockResolvedValue(instance) },
    workflow_instance_events: {
      findFirst: jest.fn().mockResolvedValue(resolved ? { payload: resolved } : null),
    },
  };
  const prisma: any = { $transaction: (fn: (t: unknown) => unknown) => fn(tx) };
  const loader: any = {
    context: () => ({ store_id: 5 }),
    loadDefinition: jest.fn().mockResolvedValue(definition),
    currentStage: () => definition.stages[0],
  };
  const advancer: any = { advance: jest.fn().mockResolvedValue(undefined) };
  const service = new WorkflowTickService(prisma, loader, {} as any, advancer, {} as any, {} as any);
  jest.spyOn(service as any, 'exceededAutomaticHops').mockResolvedValue(false);
  return { service, tx, advancer, instance };
}

describe('QUI-1215 B · tick of «Responder con IA»', () => {
  it('waits while the turn has not resolved', async () => {
    const t = setup(null);
    expect(await t.service.tick(8)).toEqual(expect.objectContaining({ action: 'noop' }));
    expect(t.tx.workflow_instance_events.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { store_id: 5, idempotency_key: agentResolutionKey(t.instance) } }),
    );
    expect(t.advancer.advance).not.toHaveBeenCalled();
  });

  it('takes the branch of the outcome', async () => {
    const t = setup({ outcome: 'handoff', reason: 'tool_handoff' });
    expect((await t.service.tick(8)).action).toBe('advanced');
    expect(t.advancer.advance).toHaveBeenCalledWith(expect.objectContaining({ toStageKey: 'humano' }));
  });

  it('an outcome without its own branch follows the main path', async () => {
    const t = setup({ outcome: 'limit', reason: 'replies_cap' });
    await t.service.tick(8);
    expect(t.advancer.advance).toHaveBeenCalledWith(
      expect.objectContaining({
        toStageKey: 'fin',
        event: expect.objectContaining({ payload: expect.objectContaining({ outcome: 'limit' }) }),
      }),
    );
  });
});

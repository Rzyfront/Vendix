import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { FakeWorkflowDb } from '../../../../testing/workflows/fake-workflow-prisma';
import { seedPeople } from '../../../../testing/workflows/workflow-test-kit';
import { WorkflowBusyError, WorkflowDeferredError, WorkflowNonRetryableError } from './workflow-engine.types';
import { OUTBOX_BUSY_MAX_RETRIES } from './workflow-outbox.dispatcher.constants';
import { WorkflowOutboxDispatcher } from './workflow-outbox.dispatcher';

describe('WorkflowOutboxDispatcher · webhook / start_instance / action', () => {
  let db: FakeWorkflowDb;
  let dispatcher: WorkflowOutboxDispatcher;
  const engine = { tick: jest.fn(), startSystem: jest.fn() };
  const webhooks = { deliver: jest.fn() };
  const actions = { execute: jest.fn(), recordFailure: jest.fn() };
  const aiStep = { execute: jest.fn(), onDead: jest.fn() };
  const fanout = { fanOut: jest.fn() };
  const MIN = 60_000;
  const row = () => db.table('workflow_outbox')[0];
  const enqueue = (
    kind: string,
    payload: Record<string, unknown>,
    extra: Record<string, unknown> = {},
  ) =>
    db.insert('workflow_outbox', {
      store_id: 1,
      instance_id: 1,
      kind,
      payload,
      available_at: new Date(Date.now() - MIN),
      created_at: new Date(),
      ...extra,
    });

  beforeEach(() => {
    db = new FakeWorkflowDb();
    seedPeople(db);
    engine.startSystem.mockReset().mockResolvedValue({});
    webhooks.deliver.mockReset().mockResolvedValue(undefined);
    actions.execute.mockReset().mockResolvedValue(undefined);
    aiStep.execute.mockReset().mockResolvedValue(undefined);
    aiStep.onDead.mockReset().mockResolvedValue(undefined);
    actions.recordFailure.mockReset().mockResolvedValue(undefined);
    dispatcher = new WorkflowOutboxDispatcher(
      db.asStorePrisma(),
      engine as any,
      {} as any,
      {} as any,
      {} as any,
      webhooks as any,
      actions as any,
      fanout as any,
      {} as any,
      aiStep as any,
    );
  });

  it('business_event: reparte el hecho bajo el contexto de la tienda de la fila', async () => {
    let seen: any;
    fanout.fanOut.mockImplementation(async () => {
      seen = RequestContextService.getContext();
      return 1;
    });
    const payload = { event: 'order.created', business_id: '9', context: { order_id: 9 } };
    enqueue('business_event', payload, { instance_id: null });
    expect(await dispatcher.dispatchBatch()).toMatchObject({ done: 1 });
    expect(fanout.fanOut).toHaveBeenCalledWith(1, payload);
    expect(seen).toMatchObject({ store_id: 1, organization_id: 1 });
  });

  it('business_event: un fallo reintenta por backoff, no pierde el evento', async () => {
    fanout.fanOut.mockRejectedValue(new Error('db down'));
    enqueue('business_event', { event: 'order.created' }, { instance_id: null });
    expect(await dispatcher.dispatchBatch()).toMatchObject({ retried: 1, done: 0 });
    fanout.fanOut.mockReset();
  });

  it('webhook: delega en el servicio de entregas bajo el contexto de la tienda de la fila', async () => {
    let seen: any;
    webhooks.deliver.mockImplementation(async () => {
      seen = RequestContextService.getContext();
    });
    enqueue('webhook', { delivery_id: 7 }, { instance_id: null });
    expect(await dispatcher.dispatchBatch()).toMatchObject({ done: 1 });
    expect(webhooks.deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: { delivery_id: 7 },
        attempts: 1,
        store_id: 1,
      }),
    );
    expect(seen).toMatchObject({
      store_id: 1,
      organization_id: 1,
      is_owner: false,
    });
  });

  it('webhook que falla: reintento con el backoff del outbox y dead al sexto intento', async () => {
    webhooks.deliver.mockRejectedValue(new Error('HTTP 500'));
    enqueue('webhook', { delivery_id: 7 }, { instance_id: null });
    for (let i = 1; i <= 5; i++) {
      expect(await dispatcher.dispatchBatch()).toMatchObject({ retried: 1 });
      row().available_at = new Date(Date.now() - MIN);
    }
    expect(await dispatcher.dispatchBatch()).toMatchObject({ dead: 1 });
    expect(row()).toMatchObject({
      status: 'dead',
      attempts: 6,
      last_error: 'HTTP 500',
    });
  });

  it('start_instance: llama engine.startSystem con la definición, el evento, el contexto y la clave', async () => {
    enqueue(
      'start_instance',
      {
        definition_id: 4,
        event: 'order.created',
        event_context: { order_id: 9 },
        idempotency_key: 'k',
      },
      { instance_id: null },
    );
    await dispatcher.dispatchBatch();
    expect(engine.startSystem).toHaveBeenCalledWith({
      definitionId: 4,
      event: 'order.created',
      eventContext: { order_id: 9 },
      idempotencyKey: 'k',
    });
    expect(row().status).toBe('done');
  });

  it('start_instance con definición desactivada o borrada: se omite sin reintentar', async () => {
    for (const entry of [
      ErrorCodes.WORKFLOW_NOT_ACTIVE,
      ErrorCodes.WORKFLOW_DEFINITION_NOT_FOUND,
    ]) {
      db.table('workflow_outbox').length = 0;
      engine.startSystem.mockRejectedValue(new VendixHttpException(entry));
      enqueue(
        'start_instance',
        { definition_id: 4, event: 'order.created', idempotency_key: 'k' },
        { instance_id: null },
      );
      expect(await dispatcher.dispatchBatch()).toMatchObject({
        done: 1,
        retried: 0,
      });
    }
  });

  it('start_instance con el tope mensual del plan alcanzado (P7.1): se omite sin reintentar ni alertar', async () => {
    engine.startSystem.mockRejectedValue(new VendixHttpException(ErrorCodes.WORKFLOW_PLAN_LIMIT_REACHED));
    enqueue(
      'start_instance',
      { definition_id: 4, event: 'order.created', idempotency_key: 'k' },
      { instance_id: null },
    );
    expect(await dispatcher.dispatchBatch()).toMatchObject({ done: 1, retried: 0, dead: 0 });
    expect(db.table('workflow_outbox')[0].status).toBe('done');
  });

  it('start_instance con un error real se reintenta', async () => {
    engine.startSystem.mockRejectedValue(new Error('db down'));
    enqueue(
      'start_instance',
      { definition_id: 4, event: 'order.created', idempotency_key: 'k' },
      { instance_id: null },
    );
    expect(await dispatcher.dispatchBatch()).toMatchObject({ retried: 1 });
    expect(row().last_error).toBe('db down');
  });

  it('action: la ejecuta; si falla reintenta, y al agotarse deja action_failed una sola vez', async () => {
    actions.execute.mockRejectedValue(new Error('supplier not found'));
    enqueue('action', {
      action: 'vendix.purchase_order.create_draft',
      map_resolved: {},
    });
    for (let i = 1; i <= 5; i++) {
      expect(await dispatcher.dispatchBatch()).toMatchObject({ retried: 1 });
      expect(actions.recordFailure).not.toHaveBeenCalled();
      row().available_at = new Date(Date.now() - MIN);
    }
    expect(await dispatcher.dispatchBatch()).toMatchObject({ dead: 1 });
    expect(actions.recordFailure).toHaveBeenCalledTimes(1);
    expect(actions.recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({ id: row().id, instance_id: 1 }),
      'supplier not found',
    );
  });

  it('action que sale bien no registra fallo', async () => {
    enqueue('action', {
      action: 'vendix.crm_task.create',
      map_resolved: { title: 'x' },
    });
    expect(await dispatcher.dispatchBatch()).toMatchObject({ done: 1 });
    expect(actions.recordFailure).not.toHaveBeenCalled();
  });

  it('start_instance: si la tienda ya no tiene la industria administration se omite (fila done, sin reintento ni inicio)', async () => {
    db.table('stores').find((st) => st.id === 1)!.industries = ['retail'];
    enqueue('start_instance', {
      definition_id: 4,
      event: 'order.created',
      event_context: {},
      idempotency_key: 'k',
    });
    expect(await dispatcher.dispatchBatch()).toMatchObject({ done: 1, retried: 0 });
    expect(engine.startSystem).not.toHaveBeenCalled();
    expect(row().status).toBe('done');
  });

  it('action con error no reintentable (permiso del publicador) va directo a dead y deja action_failed', async () => {
    actions.execute.mockRejectedValue(new WorkflowNonRetryableError('sin permiso'));
    enqueue('action', { action: 'vendix.crm_task.create', map_resolved: { title: 'x' } });
    expect(await dispatcher.dispatchBatch()).toMatchObject({ dead: 1, retried: 0 });
    expect(row()).toMatchObject({ status: 'dead', attempts: 1 });
    expect(actions.recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({ id: row().id }),
      'sin permiso',
    );
  });

  it('QUI-1495: publicidad fuera del horario legal espera a la apertura sin gastar intentos y sale una vez', async () => {
    const opensAt = new Date(Date.now() + 60 * MIN);
    actions.execute.mockRejectedValueOnce(new WorkflowDeferredError(opensAt));
    enqueue('action', { action: 'vendix.email.send', map_resolved: {} });
    expect(await dispatcher.dispatchBatch()).toMatchObject({ dead: 0 });
    expect(row()).toMatchObject({ status: 'pending', attempts: 0, available_at: opensAt });
    expect(actions.recordFailure).not.toHaveBeenCalled();

    await dispatcher.dispatchBatch();
    expect(actions.execute).toHaveBeenCalledTimes(1);
    actions.execute.mockResolvedValue(undefined);
    // The hours open.
    row().available_at = new Date(Date.now() - MIN);
    expect(await dispatcher.dispatchBatch()).toMatchObject({ done: 1 });
    await dispatcher.dispatchBatch();
    expect(actions.execute).toHaveBeenCalledTimes(2);
  });

  it('un webhook muerto no pasa por action_failed', async () => {
    webhooks.deliver.mockRejectedValue(new Error('x'));
    enqueue('webhook', { delivery_id: 1 }, { attempts: 5, instance_id: null });
    expect(await dispatcher.dispatchBatch()).toMatchObject({ dead: 1 });
    expect(actions.recordFailure).not.toHaveBeenCalled();
  });
  it('ai_step (P6.1): delega en el paso de IA bajo el contexto de la tienda de la fila', async () => {
    let seen: any;
    aiStep.execute.mockImplementation(async () => {
      seen = RequestContextService.getContext();
    });
    enqueue('ai_step', { instance_id: 1, stage_key: 'clasificar', stage_entry_seq: 1, max_attempts: 2 });
    expect(await dispatcher.dispatchBatch()).toMatchObject({ done: 1 });
    expect(aiStep.execute).toHaveBeenCalledWith(expect.objectContaining({ kind: 'ai_step', store_id: 1 }));
    expect(seen).toMatchObject({ store_id: 1, organization_id: 1 });
  });

  it('ai_step: respeta max_attempts de la fila y al agotarlos degrada el paso (onDead), sin tocar las acciones', async () => {
    aiStep.execute.mockRejectedValue(new Error('proveedor caído'));
    enqueue('ai_step', { instance_id: 1, stage_key: 'clasificar', stage_entry_seq: 1, max_attempts: 2 });
    expect(await dispatcher.dispatchBatch()).toMatchObject({ retried: 1, dead: 0 });
    row().available_at = new Date(Date.now() - MIN);
    expect(await dispatcher.dispatchBatch()).toMatchObject({ retried: 0, dead: 1 });
    expect(row()).toMatchObject({ status: 'dead', attempts: 2 });
    expect(aiStep.onDead).toHaveBeenCalledTimes(1);
    expect(actions.recordFailure).not.toHaveBeenCalled();
  });

  it('ai_step (r4 H10): un chat ocupado reintenta en 1 minuto sin gastar intentos, con un límite', async () => {
    aiStep.execute.mockRejectedValue(new WorkflowBusyError('chat ocupado'));
    enqueue('ai_step', { instance_id: 1, stage_key: 'ia', stage_entry_seq: 1, max_attempts: 2 });
    for (let i = 1; i <= OUTBOX_BUSY_MAX_RETRIES; i++) {
      const now = new Date();
      expect(await dispatcher.dispatchBatch(20, now)).toMatchObject({ retried: 1, dead: 0 });
      expect(row()).toMatchObject({ status: 'pending', attempts: 0 });
      expect(row().payload.busy_retries).toBe(i);
      expect(row().available_at.getTime() - now.getTime()).toBe(MIN);
      row().available_at = new Date(Date.now() - MIN);
    }
    // Agotado el margen de ocupado, gasta intentos como cualquier falla.
    expect(await dispatcher.dispatchBatch()).toMatchObject({ retried: 1, dead: 0 });
    expect(row()).toMatchObject({ status: 'pending', attempts: 1 });
    row().available_at = new Date(Date.now() - MIN);
    expect(await dispatcher.dispatchBatch()).toMatchObject({ dead: 1 });
    expect(aiStep.onDead).toHaveBeenCalledTimes(1);
  });
});

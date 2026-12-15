import { VendixHttpException } from '@common/errors';
import { WorkflowDefinitionV1, WorkflowTriggerDef } from '@common/workflows/contract';
import {
  buildWorkflowKit,
  purchaseDefinition,
  seedDefinition,
  seedPeople,
} from '../../../../testing/workflows/workflow-test-kit';
import { WorkflowOutboxDispatcher } from './workflow-outbox.dispatcher';
import { WorkflowTriggerFanout } from './workflow-trigger.fanout';
import { recordTriggerEvent } from './workflow-trigger.outbox';

/**
 * QUI-1258 · Entrada de las solicitudes: varios disparadores por flujo, cada
 * uno por su paso, inicio manual como uno más, regla «no repetir en X horas»
 * y flujos guardados antes del cambio.
 */

const HOUR = 3_600_000;

function flow(
  triggers: WorkflowTriggerDef[],
  over: Partial<WorkflowDefinitionV1> = {},
): WorkflowDefinitionV1 {
  const def = purchaseDefinition({
    key: 'venta',
    name: 'Venta',
    triggers,
    entry: { no_repeat_hours: 24 },
    ...over,
  });
  def.stages[0].assignee = { kind: 'role', role_key: 'manager' };
  return def;
}

const paid: WorkflowTriggerDef = {
  id: 'venta_pagada',
  kind: 'event',
  event: 'order.paid',
  map: { amount: '{{event.grand_total}}' },
};
const chat: WorkflowTriggerDef = {
  id: 'whatsapp',
  kind: 'event',
  event: 'whatsapp.message_received',
  map: { reason: '{{event.text}}' },
};

const codeOf = async (p: Promise<unknown>) => {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof VendixHttpException ? e.errorCode : `OTHER:${(e as Error).message}`;
  }
};

describe('QUI-1258 · entrada de las solicitudes', () => {
  let kit: ReturnType<typeof buildWorkflowKit>;
  const instances = () => kit.db.table('workflow_instances');
  const claims = () => kit.db.table('workflow_entry_claims');
  let n = 0;
  const fire = (definitionId: number, event: string, eventContext: Record<string, unknown>) =>
    codeOf(
      kit.engine.startSystem({ definitionId, event, eventContext, idempotencyKey: `k-${++n}` }),
    );
  const message = (id: number, customer: number | null, conversation: number) => ({
    message_id: id,
    customer_id: customer,
    conversation_id: conversation,
    text: 'hola',
  });
  const later = (hours: number) => {
    for (const c of claims()) c.entered_at = new Date(new Date(c.entered_at).getTime() - hours * HOUR);
  };

  beforeEach(() => {
    kit = buildWorkflowKit();
    seedPeople(kit.db);
    kit.as({ user_id: undefined });
  });
  afterEach(() => jest.restoreAllMocks());

  describe('no repetir en X horas', () => {
    it('dos mensajes del mismo cliente dentro de la ventana: una sola solicitud; fuera de ella, dos', async () => {
      const { definitionId } = seedDefinition(kit.db, flow([chat]));
      expect(await fire(definitionId, 'whatsapp.message_received', message(1, 4, 8))).toBe('ok');
      expect(await fire(definitionId, 'whatsapp.message_received', message(2, 4, 8))).toBe('WORKFLOW_ENTRY_REPEATED');
      // El mismo cliente desde otro chat también es el mismo cliente.
      expect(await fire(definitionId, 'whatsapp.message_received', message(3, 4, 9))).toBe('WORKFLOW_ENTRY_REPEATED');
      later(23);
      expect(await fire(definitionId, 'whatsapp.message_received', message(4, 4, 8))).toBe('WORKFLOW_ENTRY_REPEATED');
      expect(instances()).toHaveLength(1);
      later(1.01);
      expect(await fire(definitionId, 'whatsapp.message_received', message(5, 4, 8))).toBe('ok');
      expect(instances()).toHaveLength(2);
    });

    it('dos eventos simultáneos del mismo cliente inician una sola solicitud, también al vencer la ventana', async () => {
      const { definitionId } = seedDefinition(kit.db, flow([chat]));
      const both = () =>
        Promise.all([
          fire(definitionId, 'whatsapp.message_received', message(++n, 4, 8)),
          fire(definitionId, 'whatsapp.message_received', message(++n, 4, 8)),
        ]);
      expect((await both()).filter((r) => r === 'ok')).toHaveLength(1);
      expect(instances()).toHaveLength(1);
      later(25);
      expect((await both()).filter((r) => r === 'ok')).toHaveLength(1);
      expect(instances()).toHaveLength(2);
    });

    it('la misma venta no entra por dos disparadores del flujo; otra venta, otro flujo y otra tienda sí', async () => {
      const both = flow([paid, { id: 'creada', kind: 'event', event: 'order.created' }]);
      const a = seedDefinition(kit.db, both);
      const b = seedDefinition(kit.db, { ...both, key: 'otro' });
      expect(await fire(a.definitionId, 'order.created', { order_id: 9 })).toBe('ok');
      expect(await fire(a.definitionId, 'order.paid', { order_id: 9, grand_total: 10 })).toBe('WORKFLOW_ENTRY_REPEATED');
      expect(await fire(a.definitionId, 'order.paid', { order_id: 10, grand_total: 10 })).toBe('ok');
      expect(await fire(b.definitionId, 'order.paid', { order_id: 9, grand_total: 10 })).toBe('ok');
      const foreign = seedDefinition(kit.db, both, 2);
      kit.as({ store_id: 2 });
      expect(await fire(foreign.definitionId, 'order.paid', { order_id: 9, grand_total: 10 })).toBe('ok');
      expect(claims().map((c) => c.store_id)).toEqual([1, 1, 1, 2]);
    });

    it('un inicio que falla después no gasta la entrada del cliente', async () => {
      const { definitionId } = seedDefinition(kit.db, flow([chat]));
      const boom = jest.spyOn(kit.dossiers, 'createForInstance').mockRejectedValueOnce(new Error('boom'));
      expect(await fire(definitionId, 'whatsapp.message_received', message(1, 4, 8))).toBe('OTHER:boom');
      expect(boom).toHaveBeenCalled();
      expect(claims()).toHaveLength(0);
      expect(await fire(definitionId, 'whatsapp.message_received', message(1, 4, 8))).toBe('ok');
    });

    it('apagada (0 horas) o en un flujo guardado antes, cada evento inicia su solicitud como siempre', async () => {
      const off = seedDefinition(kit.db, flow([chat], { entry: { no_repeat_hours: 0 } }));
      const legacy = flow([chat], { key: 'viejo' });
      delete legacy.entry;
      const old = seedDefinition(kit.db, legacy);
      for (const { definitionId } of [off, old]) {
        expect(await fire(definitionId, 'whatsapp.message_received', message(1, 4, 8))).toBe('ok');
        expect(await fire(definitionId, 'whatsapp.message_received', message(2, 4, 8))).toBe('ok');
      }
      expect(instances()).toHaveLength(4);
      expect(claims()).toHaveLength(0);
    });

    it('el correo repetido (mismo remitente y asunto) no entra dos veces', async () => {
      const { definitionId } = seedDefinition(kit.db, flow([{ kind: 'email', map: { reason: '{{email.subject}}' } }]));
      const mail = (key: string, subject: string) =>
        codeOf(
          kit.engine.startExternal({
            definitionId,
            kind: 'email',
            context: { from: 'Ana@x.co', subject },
            idempotencyKey: key,
          }),
        );
      expect(await mail('a', 'Factura 1')).toBe('ok');
      expect(await mail('b', 'factura 1 ')).toBe('WORKFLOW_ENTRY_REPEATED');
      expect(await mail('c', 'Factura 2')).toBe('ok');
    });

    it('en la cola, la entrada repetida se descarta sin reintentos', async () => {
      seedDefinition(kit.db, flow([paid, { id: 'creada', kind: 'event', event: 'order.created' }]));
      const prisma = kit.db.asStorePrisma();
      const none = {} as never;
      const worker = new WorkflowOutboxDispatcher(
        prisma, kit.engine, none, { sendToUsers: jest.fn() } as never,
        { send: jest.fn().mockResolvedValue('sent') } as never, none, none,
        new WorkflowTriggerFanout(prisma), none, none,
      );
      const emit = (event: 'order.created' | 'order.paid') =>
        recordTriggerEvent(kit.prisma.withoutScope() as never, event, {
          store_id: 1, order_id: 9, order_number: 'POS-9', grand_total: 2500, currency: 'COP',
        });
      await emit('order.created');
      await emit('order.paid');
      await worker.dispatchBatch();
      await worker.dispatchBatch();
      expect(instances()).toHaveLength(1);
      const rows = kit.db.table('workflow_outbox').filter((r) => r.kind === 'start_instance');
      expect(rows.map((r) => r.status)).toEqual(['done', 'done']);
    });
  });

  describe('varios disparadores', () => {
    it('cada evento inicia el flujo por su disparador: sus datos y el paso donde entra', async () => {
      const { definitionId } = seedDefinition(kit.db, flow([paid, { ...chat, to: 'manager' }]));
      expect(await fire(definitionId, 'order.paid', { order_id: 9, grand_total: 2500 })).toBe('ok');
      expect(await fire(definitionId, 'whatsapp.message_received', message(1, 4, 8))).toBe('ok');
      expect(instances().map((i) => [i.current_stage_key, i.data])).toEqual([
        ['request', { amount: 2500 }],
        ['manager', { reason: 'hola' }],
      ]);
      expect(kit.db.table('workflow_tasks').map((t) => t.stage_key)).toEqual(['request', 'manager']);
    });

    it('«Inicio manual» es un disparador más: sin él nadie lo inicia a mano, y entra por su paso', async () => {
      seedDefinition(kit.db, flow([paid]));
      seedDefinition(kit.db, flow([{ kind: 'manual', to: 'manager' }, paid], { key: 'con_manual' }));
      kit.as({ user_id: 1 });
      expect(await codeOf(kit.engine.start({ definitionKey: 'venta' }))).toBe('WORKFLOW_MANUAL_START_DISABLED');
      const r = await kit.engine.start({ definitionKey: 'con_manual' });
      expect(r.instance.current_stage_key).toBe('manager');
      // La regla «no repetir» no aplica a quien lo inicia a propósito.
      expect(await codeOf(kit.engine.start({ definitionKey: 'con_manual' }))).toBe('ok');
    });

    it('un flujo guardado antes (solo `order.created`, sin inicio manual escrito) dispara y se inicia a mano igual', async () => {
      const legacy = purchaseDefinition({
        key: 'demo_venta',
        triggers: [{ kind: 'event', event: 'order.created', map: { reason: 'Venta {{event.order_number}}' } }],
      });
      legacy.stages[0].assignee = { kind: 'role', role_key: 'manager' };
      const { definitionId } = seedDefinition(kit.db, legacy);
      expect(await fire(definitionId, 'order.created', { order_id: 9, order_number: 'POS-9' })).toBe('ok');
      expect(instances()[0]).toMatchObject({ current_stage_key: 'request', data: { reason: 'Venta POS-9' } });
      kit.as({ user_id: 1 });
      expect(await codeOf(kit.engine.start({ definitionKey: 'demo_venta' }))).toBe('ok');
    });
  });
});

import { WorkflowDefinitionV1, WorkflowTriggerDef } from '@common/workflows/contract';
import {
  buildWorkflowKit,
  purchaseDefinition,
  seedDefinition,
  seedPeople,
} from '../../../../testing/workflows/workflow-test-kit';
import { WorkflowWhatsappTriggerService } from '../inbound/workflow-whatsapp-trigger.service';
import { WorkflowOutboxDispatcher } from './workflow-outbox.dispatcher';
import { WorkflowTriggerFanout } from './workflow-trigger.fanout';
import { recordTriggerEvent } from './workflow-trigger.outbox';

/**
 * QUI-1252 · A published flow really starts: the business event is written by
 * the domain transaction (`recordTriggerEvent`), the dispatcher fans it out
 * and starts the request. Only the fake database stands in for Postgres; the
 * fan-out, the WhatsApp chat filters and the dispatcher are the real ones.
 */

/**
 * A flow that starts on `trigger`; its start stage goes to a role (events have
 * no initiator). A flow about orders (`subject`) links each request to the sale.
 */
function flowOn(
  key: string,
  trigger: WorkflowTriggerDef,
  over: Partial<WorkflowDefinitionV1> = {},
): WorkflowDefinitionV1 {
  const def = purchaseDefinition({ key, name: key, triggers: [{ kind: 'manual' }, trigger], ...over });
  def.stages[0].assignee = { kind: 'role', role_key: 'manager' };
  return def;
}

/** The `order.created` payload `PaymentsService.processPosPayment` writes for a POS sale. */
const posSale = (storeId: number, orderId: number) => ({
  store_id: storeId,
  order_id: orderId,
  order_number: `POS-${orderId}`,
  grand_total: 2500,
  currency: 'COP',
  channel: 'pos',
});

/** The `order.paid` payload of the same POS sale, paid in full. */
const posPaid = (storeId: number, orderId: number) => ({
  store_id: storeId,
  order_id: orderId,
  payment_id: 70 + orderId,
  grand_total: 2500,
  currency: 'COP',
});

/** The `whatsapp.message_received` payload `MetaWhatsappInboundService` writes with the message. */
const inbound = (storeId: number, messageId: number, conversationId: number, text: string) => ({
  store_id: storeId,
  message_id: messageId,
  conversation_id: conversationId,
  customer_id: null,
  text,
  contact_phone: '+573001112233',
  is_first_message: messageId === 1,
  is_opt_out: false,
  received_at: '2026-12-14T15:00:00.000Z',
});

describe('QUI-1252 · disparo real: evento → outbox → despachador → solicitud', () => {
  let kit: ReturnType<typeof buildWorkflowKit>;
  let agentState: { get: jest.Mock; pause: jest.Mock; recordTurn: jest.Mock };

  /** A fresh worker (as after a restart), wired like the Nest module. */
  const worker = () => {
    const prisma = kit.db.asStorePrisma();
    const whatsapp = new WorkflowWhatsappTriggerService(prisma, agentState as never);
    return new WorkflowOutboxDispatcher(
      prisma,
      kit.engine,
      {} as never,
      { sendToUsers: jest.fn() } as never,
      { send: jest.fn().mockResolvedValue('sent') } as never,
      {} as never,
      {} as never,
      new WorkflowTriggerFanout(prisma, whatsapp),
      {} as never,
      {} as never,
      undefined,
      whatsapp,
      agentState as never,
    );
  };
  /** business_event → start_instance → request. */
  const drain = async () => {
    const w = worker();
    await w.dispatchBatch();
    await w.dispatchBatch();
  };
  const emit = (event: Parameters<typeof recordTriggerEvent>[1], payload: unknown) =>
    recordTriggerEvent(kit.prisma.withoutScope() as never, event, payload);
  const started = (storeId?: number) =>
    kit.db
      .table('workflow_instances')
      .filter((i) => i.started_by_type === 'system' && (storeId === undefined || i.store_id === storeId));

  beforeEach(() => {
    kit = buildWorkflowKit();
    seedPeople(kit.db);
    agentState = {
      get: jest.fn(async (_storeId: number, conversationId: number) => ({
        conversation_id: conversationId,
        status: 'active',
        pause_reason: null,
        paused_by_user_id: null,
        paused_at: null,
        silenced_until: null,
        human_replied_at: null,
        resumed_at: null,
        replies_count: 0,
        replies_cap: null,
        definition_id: null,
        last_instance_id: null,
        handoff_summary: null,
        handoff_to_user_id: null,
        handed_off_at: null,
      })),
      pause: jest.fn().mockResolvedValue(undefined),
      recordTurn: jest.fn().mockResolvedValue(undefined),
    };
  });
  afterEach(() => jest.restoreAllMocks());

  describe('venta (POS)', () => {
    const onSale = () =>
      flowOn(
        'venta-creada',
        {
          kind: 'event',
          event: 'order.created',
          map: { reason: 'Venta {{event.order_number}} ({{event.channel}})', amount: '{{event.grand_total}}' },
        },
        { subject: { type: 'order' } },
      );

    it('una venta POS inicia el flujo publicado de su tienda con los campos llenos y sobre la venta', async () => {
      const { definitionId } = seedDefinition(kit.db, onSale());

      await expect(emit('order.created', posSale(1, 9))).resolves.toBe(true);
      expect(started()).toHaveLength(0); // nada arranca dentro de la venta
      await drain();

      expect(started()).toHaveLength(1);
      expect(started()[0]).toMatchObject({
        store_id: 1,
        definition_id: definitionId,
        status: 'active',
        current_stage_key: 'request',
        subject_type: 'order',
        subject_id: 9,
        data: { reason: 'Venta POS-9 (pos)', amount: 2500 },
      });
    });

    it('la misma venta emitida dos veces (reintento) crea una sola solicitud', async () => {
      seedDefinition(kit.db, onSale());
      await emit('order.created', posSale(1, 9));
      await drain();
      await emit('order.created', posSale(1, 9));
      await drain();
      expect(started()).toHaveLength(1);
    });

    it('«Venta pagada» inicia su flujo con el pago del POS; el flujo de «Venta creada» no arranca con el pago', async () => {
      const created = seedDefinition(kit.db, onSale());
      const paid = seedDefinition(
        kit.db,
        flowOn(
          'venta-pagada',
          {
            kind: 'event',
            event: 'order.paid',
            map: { reason: 'Pago {{event.payment_id}}', amount: '{{event.grand_total}}' },
          },
          { subject: { type: 'order' } },
        ),
      );

      await emit('order.paid', posPaid(1, 9));
      await drain();

      expect(started()).toHaveLength(1);
      expect(started()[0]).toMatchObject({
        definition_id: paid.definitionId,
        subject_type: 'order',
        subject_id: 9,
        data: { reason: 'Pago 79', amount: 2500 },
      });
      expect(started().some((i) => i.definition_id === created.definitionId)).toBe(false);
    });

    it('aislamiento: la venta de la tienda 1 no inicia el flujo de la tienda 2, y la de la 2 solo el de la 2', async () => {
      const own = seedDefinition(kit.db, onSale(), 1);
      const other = seedDefinition(kit.db, onSale(), 2);

      await emit('order.created', posSale(1, 9));
      await drain();
      expect(started(1).map((i) => i.definition_id)).toEqual([own.definitionId]);
      expect(started(2)).toHaveLength(0);

      await emit('order.created', posSale(2, 10));
      await drain();
      expect(started(2).map((i) => i.definition_id)).toEqual([other.definitionId]);
      expect(started(2)[0].subject_id).toBe(10);
      expect(started(1)).toHaveLength(1);
    });

    it('una tienda sin flujos publicados no escribe el evento ni inicia nada', async () => {
      seedDefinition(kit.db, onSale(), 1);
      await expect(emit('order.created', posSale(2, 10))).resolves.toBe(false);
      await drain();
      expect(started()).toHaveLength(0);
    });
  });

  describe('mensaje de WhatsApp recibido', () => {
    const onWhatsapp = (key = 'wa-precios') =>
      flowOn(key, {
        kind: 'event',
        event: 'whatsapp.message_received',
        whatsapp: { keywords: ['precio'] },
        map: { reason: '{{event.text}}' },
      });
    const conversation = (id: number, storeId: number) =>
      kit.db.insert('crm_conversations', { id, store_id: storeId, customer_id: null, assigned_user_id: null });

    it('un mensaje que cumple los filtros del chat inicia el flujo, con el texto en el campo, y anota el turno', async () => {
      const { definitionId } = seedDefinition(kit.db, onWhatsapp());
      conversation(5, 1);

      await expect(emit('whatsapp.message_received', inbound(1, 1, 5, '¿Cuál es el precio del envío?'))).resolves.toBe(true);
      await drain();

      expect(started()).toHaveLength(1);
      expect(started()[0]).toMatchObject({
        store_id: 1,
        definition_id: definitionId,
        data: { reason: '¿Cuál es el precio del envío?' },
      });
      expect(agentState.recordTurn).toHaveBeenCalledWith(1, 5, {
        definitionId,
        instanceId: started()[0].id,
      });
    });

    it('un mensaje que no cumple los filtros (sin la palabra clave) no inicia nada', async () => {
      seedDefinition(kit.db, onWhatsapp());
      conversation(5, 1);
      await emit('whatsapp.message_received', inbound(1, 1, 5, 'Hola, buenas tardes'));
      await drain();
      expect(started()).toHaveLength(0);
    });

    it('con la IA en pausa en el chat, el mensaje no inicia el flujo', async () => {
      seedDefinition(kit.db, onWhatsapp());
      conversation(5, 1);
      agentState.get.mockImplementation(async (_s: number, conversationId: number) => ({
        conversation_id: conversationId,
        status: 'paused',
        silenced_until: null,
        human_replied_at: null,
        resumed_at: null,
      }));
      await emit('whatsapp.message_received', inbound(1, 1, 5, 'precio'));
      await drain();
      expect(started()).toHaveLength(0);
    });

    it('aislamiento: el mensaje de la tienda 2 no inicia el flujo de WhatsApp de la tienda 1', async () => {
      const own = seedDefinition(kit.db, onWhatsapp(), 1);
      conversation(5, 1);
      conversation(6, 2);

      // La tienda 2 no tiene flujos: el mensaje ni siquiera deja evento.
      await expect(emit('whatsapp.message_received', inbound(2, 2, 6, 'precio'))).resolves.toBe(false);
      await drain();
      expect(started()).toHaveLength(0);

      // Con su propio flujo, el mensaje de la tienda 2 inicia solo el de la tienda 2.
      const other = seedDefinition(kit.db, onWhatsapp('wa-tienda-2'), 2);
      await emit('whatsapp.message_received', inbound(2, 3, 6, 'precio'));
      await drain();
      expect(started(2).map((i) => i.definition_id)).toEqual([other.definitionId]);
      expect(started(1)).toHaveLength(0);

      await emit('whatsapp.message_received', inbound(1, 4, 5, 'precio'));
      await drain();
      expect(started(1).map((i) => i.definition_id)).toEqual([own.definitionId]);
    });

    it('una conversación de otra tienda (id ajeno en el evento) no inicia nada', async () => {
      seedDefinition(kit.db, onWhatsapp(), 1);
      conversation(6, 2);
      await emit('whatsapp.message_received', inbound(1, 1, 6, 'precio'));
      await drain();
      expect(started()).toHaveLength(0);
    });
  });
});

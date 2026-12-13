import { Logger } from '@nestjs/common';
import {
  NOTIFICATION_FLOWS_ROUTE,
  NotificationFlowAttentionListener,
} from './notification-flow-attention.listener';

/**
 * QUI-1196 · S1.9: when WhatsApp of a customer flow stops working, the flow
 * goes to «Requiere atención» and the administrators get one notice. The
 * same flow and reason never announce twice; a flow the store switched off,
 * or whose WhatsApp it switched off, is left alone.
 */
const STORE = 7;

interface Row {
  flow_key: string;
  needs_attention: boolean;
  attention_reason: string | null;
  whatsapp_enabled: boolean | null;
  attention_since?: Date | null;
}

/** Approved template with one body variable bound to the customer name. */
const APPROVED = {
  status: 'APPROVED',
  components: [{ type: 'BODY', text: 'Hola {{1}}', example: { body_text: [['María']] } }],
  variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] },
};

/** The `where` shapes the listener uses, read as Prisma would (store_id is implied). */
function matches(row: Row & { attention_since?: Date | null }, where: any): boolean {
  return Object.entries(where ?? {}).every(([field, cond]: [string, any]) => {
    if (field === 'store_id') return true;
    if (field === 'AND') return (cond as any[]).every((part) => matches(row, part));
    if (field === 'OR') return (cond as any[]).some((part) => matches(row, part));
    const value = (row as any)[field] ?? null;
    if (cond !== null && typeof cond === 'object') {
      if ('in' in cond) return cond.in.includes(value);
      if ('not' in cond) return value !== cond.not;
    }
    return value === cond;
  });
}

function build(opts: {
  rows?: Row[];
  assignments?: Array<{ scope: string; scope_ref: string; template_id: number }>;
  disabledFlows?: string[];
  createError?: { code: string };
  connected?: boolean;
  /** Ids of the connected numbers (default `[1]`). */
  channelIds?: number[];
  templates?: Array<{
    id: number;
    status: string;
    components: unknown;
    variable_bindings: unknown;
    social_channel_id?: number;
  }>;
  /** What the assignments hold when the listener locks them (default: `assignments`). */
  lockedAssignments?: Array<{ scope: string; scope_ref: string; template_id: number }>;
} = {}) {
  const rows = new Map<string, Row>((opts.rows ?? []).map((row) => [row.flow_key, { ...row }]));
  const prisma: Record<string, any> = {
    // Locked read of the flow's enabled WhatsApp assignments in `markAttention`:
    // values are (store, scope, scope_ref) for a flow template, (store) for products.
    $queryRaw: jest.fn(async (_sql: TemplateStringsArray, ...values: unknown[]) =>
      (opts.lockedAssignments ?? opts.assignments ?? [])
        .filter((a) =>
          values.length === 3 ? a.scope === values[1] && a.scope_ref === values[2] : a.scope === 'product',
        )
        .map((a) => ({ template_id: a.template_id })),
    ),
    $transaction: jest.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
    social_channels: {
      findFirst: jest.fn(async () => (opts.connected === false ? null : { id: 1 })),
      findMany: jest.fn(async () => (opts.connected === false ? [] : (opts.channelIds ?? [1]).map((id) => ({ id })))),
    },
    crm_message_templates: {
      findMany: jest.fn(async ({ where }: { where: { id: { in: number[] } } }) =>
        (opts.templates ?? []).filter((t) => where.id.in.includes(t.id)),
      ),
    },
    template_assignments: {
      findMany: jest.fn(async ({ where }: { where: { template_id?: { in: number[] } } }) =>
        (opts.assignments ?? []).filter(
          (a) => !where.template_id || where.template_id.in.includes(a.template_id),
        ),
      ),
    },
    store_notification_flows: {
      findMany: jest.fn(async ({ where }: { where: any }) => [...rows.values()].filter((row) => matches(row, where))),
      updateMany: jest.fn(async ({ where, data }: { where: any; data: Partial<Row> }) => {
        const row = rows.get(where.flow_key);
        if (!row || !matches(row, where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
      findFirst: jest.fn(async ({ where }: { where: { flow_key: string } }) =>
        rows.has(where.flow_key) ? { id: 1 } : null,
      ),
      create: jest.fn(async ({ data }: { data: Omit<Row, 'whatsapp_enabled'> }) => {
        if (opts.createError) throw opts.createError;
        rows.set(data.flow_key, { whatsapp_enabled: null, ...data });
        return data;
      }),
    },
  };
  const policy = {
    resolveFlow: jest.fn(async (_store: number, key: string) => ({
      enabled: !(opts.disabledFlows ?? []).includes(key),
    })),
    invalidate: jest.fn(async () => undefined),
  };
  const notifications = {
    createForStoreAdmins: jest.fn(
      async (
        _store_id: number,
        _type: string,
        _title: string,
        _body: string,
        _data: { flow_keys: string[]; reason: string; route: string },
      ) => null,
    ),
  };
  const listener = new NotificationFlowAttentionListener(
    prisma as never,
    policy as never,
    notifications as never,
  );
  return { listener, prisma, policy, notifications, rows };
}

describe('NotificationFlowAttentionListener', () => {
  beforeEach(() => jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined));
  afterEach(() => jest.restoreAllMocks());

  it('si el flujo pasó a otra plantilla antes de marcarlo, no lo marca ni avisa (lectura vieja)', async () => {
    const { listener, notifications, rows, prisma } = build({
      assignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 21 }],
      templates: [{ id: 21, status: 'REJECTED', components: [], variable_bindings: {} }],
      // A person moved the flow to the approved template 22 meanwhile.
      lockedAssignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 22 }],
    });

    await listener.handle({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });

    expect(prisma.$queryRaw).toHaveBeenCalled();
    expect(String(prisma.$queryRaw.mock.calls[0][0].join('?'))).toContain('FOR UPDATE');
    expect(rows.get('order_created')?.needs_attention ?? false).toBe(false);
    expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
  });

  it('plantilla no aprobada: marca los flujos que la usan y avisa una vez a los administradores', async () => {
    const { listener, prisma, policy, notifications, rows } = build({
      assignments: [
        { scope: 'order_event', scope_ref: 'created', template_id: 21 },
        { scope: 'automatic_email', scope_ref: 'customer_updated', template_id: 21 },
        { scope: 'order_event', scope_ref: 'paid', template_id: 99 },
      ],
    });

    await listener.handle({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });

    expect(prisma.template_assignments.findMany).toHaveBeenCalledWith({
      where: { store_id: STORE, channel: 'whatsapp', enabled: true, template_id: { in: [21] } },
      select: { scope: true, scope_ref: true },
    });
    expect([...rows.keys()].sort()).toEqual(['customer_updated', 'order_created']);
    expect(rows.get('order_created')).toMatchObject({
      needs_attention: true,
      attention_reason: 'template_not_approved',
      attention_since: expect.any(Date),
    });
    expect(policy.invalidate).toHaveBeenCalledWith(STORE);
    expect(notifications.createForStoreAdmins).toHaveBeenCalledTimes(1);
    expect(notifications.createForStoreAdmins).toHaveBeenCalledWith(
      STORE,
      'notification_flow_attention',
      'Notificaciones que requieren atención',
      'Una plantilla de WhatsApp dejó de estar aprobada: «Confirmación del pedido», «Datos del cliente actualizados» dejaron de enviar por WhatsApp. El correo sigue saliendo. Revísalas en Configuración, Notificaciones.',
      {
        flow_keys: ['order_created', 'customer_updated'],
        reason: 'template_not_approved',
        route: NOTIFICATION_FLOWS_ROUTE,
      },
    );
  });

  it('r11 H8: una plantilla aprobada de un número que ya no está conectado marca el flujo como desconectado', async () => {
    const { listener, rows } = build({
      assignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 21 }],
      channelIds: [1],
      templates: [
        {
          id: 21,
          status: 'APPROVED',
          components: [{ type: 'BODY', text: 'Hola' }],
          variable_bindings: null,
          social_channel_id: 2,
        },
      ],
    });
    await listener.handle({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });
    expect(rows.get('order_created')).toMatchObject({
      needs_attention: true,
      attention_reason: 'whatsapp_disconnected',
    });
  });

  it('el mismo flujo y motivo no vuelve a avisar (deduplicado)', async () => {
    const { listener, notifications } = build({
      rows: [
        {
          flow_key: 'order_created',
          needs_attention: true,
          attention_reason: 'template_not_approved',
          whatsapp_enabled: null,
        },
      ],
    });
    await listener.handle({ store_id: STORE, reason: 'template_not_approved', flow_keys: ['order_created'] });
    await listener.handle({ store_id: STORE, reason: 'template_not_approved', flow_keys: ['order_created'] });
    expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
  });

  it('un motivo nuevo en un flujo ya marcado cambia el motivo, conserva desde cuándo y no avisa otra vez', async () => {
    const since = new Date('2026-12-01T10:00:00Z');
    const { listener, policy, notifications, rows } = build({
      rows: [
        {
          flow_key: 'order_created',
          needs_attention: true,
          attention_reason: 'template_not_approved',
          whatsapp_enabled: null,
          attention_since: since,
        },
      ],
      connected: false,
      assignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 1 }],
    });
    await listener.handle({ store_id: STORE, reason: 'whatsapp_disconnected', flow_keys: ['order_created'] });
    expect(rows.get('order_created')).toMatchObject({
      attention_reason: 'whatsapp_disconnected',
      attention_since: since,
    });
    expect(policy.invalidate).toHaveBeenCalledWith(STORE);
    expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
  });

  it('una plantilla todavía en revisión de Meta no marca el flujo ni avisa (D70)', async () => {
    for (const status of ['PENDING', 'IN_APPEAL']) {
      const { listener, notifications, rows } = build({
        assignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 21 }],
        templates: [{ id: 21, ...APPROVED, status }],
      });
      await listener.handle({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });
      expect(rows.get('order_created')).toBeUndefined();
      expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
    }
  });

  it('una plantilla que ESTABA aprobada y vuelve a revisión de Meta sí marca el flujo y avisa', async () => {
    for (const status of ['PENDING', 'IN_APPEAL']) {
      const { listener, notifications, rows } = build({
        assignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 21 }],
        templates: [{ id: 21, ...APPROVED, status }],
      });
      await listener.handle({ store_id: STORE, reason: 'template_not_approved', template_ids: [21], was_approved: true });
      expect(rows.get('order_created')).toMatchObject({ needs_attention: true, attention_reason: 'template_not_approved' });
      expect(notifications.createForStoreAdmins).toHaveBeenCalledTimes(1);
    }
  });

  it('avisos que la pantalla ya marcó al encenderlos: solo avisa a los administradores', async () => {
    const { listener, prisma, notifications } = build();
    await listener.announce({ store_id: STORE, reason: 'template_not_approved', flow_keys: ['order_created'] });
    expect(prisma.store_notification_flows.updateMany).not.toHaveBeenCalled();
    expect(notifications.createForStoreAdmins).toHaveBeenCalledTimes(1);
    expect(notifications.createForStoreAdmins.mock.calls[0][4]).toEqual({
      flow_keys: ['order_created'],
      reason: 'template_not_approved',
      route: NOTIFICATION_FLOWS_ROUTE,
    });
  });

  it('desconexión: marca todos los flujos con WhatsApp encendido de la tienda y resume la lista', async () => {
    const { listener, prisma, notifications } = build({
      assignments: [
        { scope: 'order_event', scope_ref: 'created', template_id: 1 },
        { scope: 'order_event', scope_ref: 'paid', template_id: 2 },
        { scope: 'order_event', scope_ref: 'shipped', template_id: 3 },
        { scope: 'order_event', scope_ref: 'delivered', template_id: 4 },
        { scope: 'product', scope_ref: '11', template_id: 5 },
      ],
    });
    await listener.handle({ store_id: STORE, reason: 'whatsapp_disconnected' });
    expect(prisma.template_assignments.findMany.mock.calls[0][0].where).toEqual({
      store_id: STORE,
      channel: 'whatsapp',
      enabled: true,
    });
    const [, , , body, data] = notifications.createForStoreAdmins.mock.calls[0];
    // The product templates belong to «Producto o servicio adquirido».
    expect(data.flow_keys).toEqual(['order_created', 'order_paid', 'order_shipped', 'order_delivered', 'product_acquired']);
    expect(body).toContain('y 2 más dejaron de enviar por WhatsApp');
  });

  // A flow switched off is marked too, so it does not come back on
  // silently without WhatsApp; one whose WhatsApp the store switched off is not.
  it('marca un flujo apagado por la tienda, pero no uno con su WhatsApp apagado', async () => {
    const { listener, notifications, rows } = build({
      disabledFlows: ['order_created'],
      rows: [
        { flow_key: 'order_paid', needs_attention: false, attention_reason: null, whatsapp_enabled: false },
      ],
      connected: false,
      assignments: [
        { scope: 'order_event', scope_ref: 'created', template_id: 1 },
        { scope: 'order_event', scope_ref: 'paid', template_id: 2 },
      ],
    });
    await listener.handle({
      store_id: STORE,
      reason: 'whatsapp_disconnected',
      flow_keys: ['order_created', 'order_paid'],
    });
    expect(rows.get('order_paid')?.needs_attention).toBe(false);
    expect(rows.get('order_created')).toMatchObject({
      needs_attention: true,
      attention_reason: 'whatsapp_disconnected',
    });
    expect(notifications.createForStoreAdmins).toHaveBeenCalledTimes(1);
    expect(notifications.createForStoreAdmins.mock.calls[0][4].flow_keys).toEqual(['order_created']);
  });

  it('variables sin datos: marca el flujo con su motivo', async () => {
    const { listener, notifications, rows } = build({
      rows: [{ flow_key: 'order_created', needs_attention: false, attention_reason: null, whatsapp_enabled: true }],
      assignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 1 }],
      templates: [{ id: 1, ...APPROVED, variable_bindings: { header: '', body: [''], buttons: [] } }],
    });
    await listener.handle({
      store_id: STORE,
      reason: 'template_variables_unassigned',
      flow_keys: ['order_created'],
    });
    expect(rows.get('order_created')?.attention_reason).toBe('template_variables_unassigned');
    expect(notifications.createForStoreAdmins.mock.calls[0][3]).toContain(
      'A una plantilla de WhatsApp le faltan datos en sus variables',
    );
  });

  it('ignora flujos sin WhatsApp o que no son a clientes', async () => {
    const { listener, notifications, policy } = build();
    await listener.handle({
      store_id: STORE,
      reason: 'whatsapp_disconnected',
      flow_keys: ['new_order', 'pqr_received', 'no_existe'],
    });
    expect(policy.resolveFlow).not.toHaveBeenCalled();
    expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
  });

  it('plantilla no aprobada sin ids: nada que hacer', async () => {
    const { listener, prisma } = build();
    await listener.handle({ store_id: STORE, reason: 'template_not_approved' });
    expect(prisma.template_assignments.findMany).not.toHaveBeenCalled();
  });

  it('dos avisos a la vez sobre un flujo nuevo: solo uno lo anuncia (índice único)', async () => {
    const { listener, notifications } = build({
      createError: { code: 'P2002' },
      connected: false,
      assignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 1 }],
    });
    await listener.handle({ store_id: STORE, reason: 'whatsapp_disconnected', flow_keys: ['order_created'] });
    expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
  });

  it('nunca lanza: un fallo de base queda en el log', async () => {
    const { listener, prisma } = build({
      connected: false,
      assignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 1 }],
    });
    prisma.store_notification_flows.updateMany.mockRejectedValueOnce(new Error('db down'));
    await expect(
      listener.handle({ store_id: STORE, reason: 'whatsapp_disconnected', flow_keys: ['order_created'] }),
    ).resolves.toBeUndefined();
    expect(prisma.store_notification_flows.updateMany).toHaveBeenCalled();
    expect(Logger.prototype.error).toHaveBeenCalled();
  });

  // Degraded and restored are async events: the restore may be handled first.
  it('orden invertido: si la plantilla ya volvió a estar aprobada no marca ni avisa', async () => {
    const { listener, policy, notifications, rows } = build({
      assignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 21 }],
      templates: [{ id: 21, ...APPROVED }],
    });
    await listener.restore({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });
    await listener.handle({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });
    expect(rows.get('order_created')).toBeUndefined();
    expect(policy.invalidate).not.toHaveBeenCalled();
    expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
  });

  it('orden invertido: si el número ya se reconectó no marca por desconexión', async () => {
    const { listener, notifications, rows } = build({
      assignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 21 }],
      templates: [{ id: 21, ...APPROVED }],
    });
    await listener.handle({ store_id: STORE, reason: 'whatsapp_disconnected', flow_keys: ['order_created'] });
    expect(rows.get('order_created')).toBeUndefined();
    expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
  });

  it('marca con la causa que hay ahora, no con la del evento', async () => {
    const { listener, notifications, rows } = build({
      connected: false,
      assignments: [{ scope: 'order_event', scope_ref: 'created', template_id: 21 }],
      templates: [{ id: 21, ...APPROVED, status: 'PAUSED' }],
    });
    await listener.handle({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });
    expect(rows.get('order_created')?.attention_reason).toBe('whatsapp_disconnected');
    expect(notifications.createForStoreAdmins.mock.calls[0][4].reason).toBe('whatsapp_disconnected');
  });

  // QUI-1196 (D70): the cause goes away → WhatsApp comes back on its
  // own. Only when no other cause is left.
  describe('restore', () => {
    const marked = (flow_key: string, reason: string, whatsapp_enabled: boolean | null = null): Row => ({
      flow_key,
      needs_attention: true,
      attention_reason: reason,
      whatsapp_enabled,
    });
    const ORDER = { scope: 'order_event', scope_ref: 'created', template_id: 21 };
    const PAID = { scope: 'order_event', scope_ref: 'paid', template_id: 99 };

    it('al reconectar el número limpia la atención por desconexión, y solo esa', async () => {
      const { listener, policy, notifications, rows } = build({
        rows: [
          marked('order_created', 'whatsapp_disconnected'),
          marked('order_paid', 'template_not_approved'),
        ],
        assignments: [ORDER, PAID],
        templates: [
          { id: 21, ...APPROVED },
          { id: 99, ...APPROVED, status: 'REJECTED' },
        ],
      });
      await listener.restore({ store_id: STORE, reason: 'whatsapp_disconnected' });
      expect(rows.get('order_created')).toMatchObject({
        needs_attention: false,
        attention_reason: null,
        attention_since: null,
      });
      expect(rows.get('order_paid')).toMatchObject({ needs_attention: true, attention_reason: 'template_not_approved' });
      expect(policy.invalidate).toHaveBeenCalledWith(STORE);
      expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
    });

    it('un envío que encontró el flujo listo limpia su marca, sea cual sea el motivo, y solo la de ese flujo', async () => {
      const { listener, policy, notifications, rows } = build({
        rows: [
          marked('order_created', 'template_not_approved'),
          marked('order_paid', 'template_not_approved'),
        ],
        assignments: [ORDER, PAID],
        templates: [{ id: 21, ...APPROVED }, { id: 99, ...APPROVED }],
      });
      await listener.restore({ store_id: STORE, reason: 'template_not_approved', flow_keys: ['order_created'] });
      expect(rows.get('order_created')).toMatchObject({ needs_attention: false, attention_reason: null });
      expect(rows.get('order_paid')).toMatchObject({ needs_attention: true });
      expect(policy.invalidate).toHaveBeenCalledWith(STORE);
      expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
    });

    it('«Producto o servicio adquirido» sigue en atención mientras otra plantilla de producto falle', async () => {
      const { listener, rows } = build({
        rows: [marked('product_acquired', 'template_not_approved')],
        assignments: [
          { scope: 'product', scope_ref: '11', template_id: 21 },
          { scope: 'product', scope_ref: '12', template_id: 99 },
        ],
        templates: [
          { id: 21, ...APPROVED },
          { id: 99, ...APPROVED, status: 'PAUSED' },
        ],
      });
      await listener.restore({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });
      expect(rows.get('product_acquired')).toMatchObject({ needs_attention: true, attention_reason: 'template_not_approved' });
    });

    it('reconexión con la plantilla todavía rechazada: sigue en atención con el motivo pendiente', async () => {
      const { listener, policy, notifications, rows } = build({
        rows: [marked('order_created', 'whatsapp_disconnected')],
        assignments: [ORDER],
        templates: [{ id: 21, ...APPROVED, status: 'REJECTED' }],
      });
      await listener.restore({ store_id: STORE, reason: 'whatsapp_disconnected' });
      expect(rows.get('order_created')).toMatchObject({
        needs_attention: true,
        attention_reason: 'template_not_approved',
      });
      expect(policy.invalidate).toHaveBeenCalledWith(STORE);
      // Same incident under another cause: nobody is told again.
      expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
    });

    it('r20 H5: la plantilla volvió a revisión mientras el número estaba desconectado: al reconectar pasa a plantilla no aprobada, no se borra', async () => {
      const { listener, policy, notifications, rows } = build({
        rows: [marked('order_created', 'whatsapp_disconnected')],
        assignments: [ORDER],
        templates: [{ id: 21, ...APPROVED, status: 'PENDING' }],
      });
      await listener.restore({ store_id: STORE, reason: 'whatsapp_disconnected' });
      expect(rows.get('order_created')).toMatchObject({
        needs_attention: true,
        attention_reason: 'template_not_approved',
      });
      expect(policy.invalidate).toHaveBeenCalledWith(STORE);
      expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();
    });

    it('un cambio en la plantilla revisa también los avisos que esperaban su archivo', async () => {
      const { listener, notifications, rows } = build({
        rows: [marked('order_created', 'template_not_sendable')],
        assignments: [ORDER],
        templates: [{ id: 21, ...APPROVED }],
      });
      await listener.restore({ store_id: STORE, reason: 'template_not_sendable', template_ids: [21] });
      expect(rows.get('order_created')).toMatchObject({ needs_attention: false, attention_reason: null });
      expect(notifications.createForStoreAdmins).not.toHaveBeenCalled();

      const approvedAgain = build({
        rows: [marked('order_created', 'template_not_sendable')],
        assignments: [ORDER],
        templates: [{ id: 21, ...APPROVED }],
      });
      await approvedAgain.listener.restore({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });
      expect(approvedAgain.rows.get('order_created')?.needs_attention).toBe(false);
    });

    it('plantilla reaprobada con el número aún desconectado: pasa al motivo de la desconexión', async () => {
      const { listener, rows } = build({
        connected: false,
        rows: [marked('order_created', 'template_not_approved')],
        assignments: [ORDER],
        templates: [{ id: 21, ...APPROVED }],
      });
      await listener.restore({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });
      expect(rows.get('order_created')?.attention_reason).toBe('whatsapp_disconnected');
    });

    it('al reaprobarse una plantilla limpia solo los flujos que la usan', async () => {
      const { listener, prisma, policy, rows } = build({
        rows: [
          marked('order_created', 'template_not_approved'),
          marked('order_paid', 'template_not_approved'),
        ],
        assignments: [ORDER, PAID],
        templates: [
          { id: 21, ...APPROVED },
          { id: 99, ...APPROVED, status: 'REJECTED' },
        ],
      });
      await listener.restore({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });
      expect(prisma.store_notification_flows.findMany).toHaveBeenCalledWith({
        where: {
          store_id: STORE,
          needs_attention: true,
          attention_reason: { in: ['template_not_approved', 'template_not_sendable'] },
          flow_key: { in: ['order_created'] },
        },
        select: { flow_key: true, whatsapp_enabled: true, attention_reason: true },
      });
      expect(rows.get('order_created')?.needs_attention).toBe(false);
      expect(rows.get('order_paid')?.needs_attention).toBe(true);
      expect(policy.invalidate).toHaveBeenCalledWith(STORE);
    });

    it('variables asignadas de nuevo: limpia solo si ya no falta ninguna', async () => {
      const incomplete = { ...APPROVED, variable_bindings: { header: '', body: [''], buttons: [] } };
      const done = build({
        rows: [marked('order_created', 'template_variables_unassigned', true)],
        assignments: [ORDER],
        templates: [{ id: 21, ...APPROVED }],
      });
      await done.listener.restore({ store_id: STORE, reason: 'template_variables_unassigned', template_ids: [21] });
      expect(done.rows.get('order_created')?.needs_attention).toBe(false);

      const pending = build({
        rows: [marked('order_created', 'template_variables_unassigned', true)],
        assignments: [ORDER],
        templates: [{ id: 21, ...incomplete }],
      });
      await pending.listener.restore({ store_id: STORE, reason: 'template_variables_unassigned', template_ids: [21] });
      expect(pending.rows.get('order_created')?.needs_attention).toBe(true);
      expect(pending.prisma.store_notification_flows.updateMany).not.toHaveBeenCalled();
      expect(pending.policy.invalidate).not.toHaveBeenCalled();
    });

    it('sin flujos marcados no invalida nada', async () => {
      const { listener, prisma, policy } = build();
      await listener.restore({ store_id: STORE, reason: 'whatsapp_disconnected' });
      expect(prisma.store_notification_flows.updateMany).not.toHaveBeenCalled();
      expect(policy.invalidate).not.toHaveBeenCalled();
    });

    it('plantilla reaprobada que ningún flujo usa: no toca nada', async () => {
      const { listener, prisma } = build({ assignments: [] });
      await listener.restore({ store_id: STORE, reason: 'template_not_approved', template_ids: [21] });
      expect(prisma.store_notification_flows.findMany).not.toHaveBeenCalled();
      expect(prisma.store_notification_flows.updateMany).not.toHaveBeenCalled();
    });
  });
});

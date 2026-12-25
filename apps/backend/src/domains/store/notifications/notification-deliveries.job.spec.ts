// El correo real no participa: se inyecta un doble. Evita cargar el
// proveedor SES (nodemailer) solo por importar el tipo.
jest.mock('./notification-email.service', () => ({ NotificationEmailService: class {} }));

import {
  DELIVERY_ABANDONED_ERROR,
  DELIVERY_BACKOFF_MINUTES,
  DELIVERY_MAX_ATTEMPTS,
  NotificationDeliveriesJob,
  ClaimedDelivery,
} from './notification-deliveries.job';
import { HELD_BY_SILENCE } from './silence/notice-silence.util';
import { NotificationRecipient } from './notification-recipients.service';

const NOW = new Date('2026-12-28T10:00:00Z');
const QUEUED_AT = new Date('2026-12-28T09:59:00Z');
const STORE_ID = 10;

function row(overrides: Partial<ClaimedDelivery> = {}): ClaimedDelivery {
  return {
    id: 1,
    store_id: STORE_ID,
    user_id: 5,
    type: 'crm_task_assigned' as ClaimedDelivery['type'],
    payload: {
      title: 'Tarea asignada',
      body: 'Llamar a Ana',
      url: '/admin/customers/tasks',
      flow_key: 'crm_task_assigned',
    },
    attempts: 1,
    created_at: QUEUED_AT,
    ...overrides,
  };
}

function build(opts: {
  rows?: ClaimedDelivery[];
  recipient?: NotificationRecipient | null;
  emailPref?: boolean;
  storeEmail?: boolean;
  send?: jest.Mock;
  buried?: number;
  /** Correo del flujo en la tienda (default: encendido, como hoy). */
  hubEmail?: boolean;
  emailEnabled?: boolean;
  templateId?: number | null;
  /** A quién llega el correo de Flujos que esperó (QUI-1395). */
  workflowEmail?: string | null;
  /** Fin del horario sin molestar o de la pausa (QUI-1395). */
  silentUntil?: Date;
  /** Cuántos siguen pendientes de lo que avisaba el correo que esperó. */
  pending?: number;
} = {}) {
  const updateMany = jest.fn().mockImplementation(({ where }) =>
    Promise.resolve({ count: where.attempts ? opts.buried ?? 0 : 1 }),
  );
  const queryRaw = jest.fn().mockResolvedValueOnce(opts.rows ?? [row()]).mockResolvedValue([]);
  const pending = jest.fn().mockResolvedValue(opts.pending ?? 1);
  const prisma = {
    notification_deliveries: { updateMany },
    user_reminders: { count: pending },
    workflow_tasks: { count: pending },
    user_roles: { findMany: jest.fn().mockResolvedValue([{ role_id: 4 }, { role_id: null }]) },
    $queryRaw: queryRaw,
  } as any;
  const recipient =
    opts.recipient === undefined
      ? ({ user_id: 5, kind: 'staff', email: 'ana@tienda.co', first_name: 'Ana' } as NotificationRecipient)
      : opts.recipient;
  const classify = jest
    .fn()
    .mockResolvedValue(new Map(recipient ? [[recipient.user_id, recipient]] : []));
  const workflowEmail = jest
    .fn()
    .mockResolvedValue(opts.workflowEmail === undefined ? 'ana@tienda.co' : opts.workflowEmail);
  const resolveForUsers = jest
    .fn()
    .mockResolvedValue(new Map([[5, { push: true, email: opts.emailPref ?? true }]]));
  const send = opts.send ?? jest.fn().mockResolvedValue({ success: true });
  const sendReady = jest.fn().mockResolvedValue({ success: true });
  const isStoreEmailEnabled = jest.fn().mockResolvedValue(opts.storeEmail ?? true);
  // Plantilla de correo asignada al flujo (default: ninguna, correo por defecto).
  const resolveFlowTemplateId = jest.fn().mockResolvedValue(opts.templateId ?? null);
  const flowFor = (flow_key: string | null) => ({
    flow_key,
    hub_email: opts.hubEmail ?? true,
    email_enabled: opts.emailEnabled ?? true,
  });
  const resolveFlow = jest.fn().mockImplementation((_s, key: string) => Promise.resolve(flowFor(key)));
  const resolveEmission = jest
    .fn()
    .mockImplementation((_s, type: string) => Promise.resolve(flowFor(type)));

  const silentPeople = jest
    .fn()
    .mockResolvedValue(new Map(opts.silentUntil ? [[5, opts.silentUntil]] : []));
  const job = new NotificationDeliveriesJob(
    prisma,
    { classify, workflowEmail } as any,
    { resolveForUsers } as any,
    { send, sendReady, isStoreEmailEnabled, resolveFlowTemplateId } as any,
    { resolveFlow, resolveEmission } as any,
    { silentPeople } as any,
  );
  return {
    job,
    updateMany,
    queryRaw,
    classify,
    workflowEmail,
    send,
    sendReady,
    resolveForUsers,
    resolveFlow,
    resolveEmission,
    isStoreEmailEnabled,
    resolveFlowTemplateId,
    silentPeople,
    pending,
  };
}

/** La escritura de cierre de la fila (excluye el entierro de abandonadas). */
function finishCall(updateMany: jest.Mock) {
  return updateMany.mock.calls.map((c) => c[0]).find((arg) => arg.where.id !== undefined);
}

describe('NotificationDeliveriesJob.dispatchBatch', () => {
  it('envía y marca sent', async () => {
    const { job, send, updateMany, classify } = build();
    const summary = await job.dispatchBatch(20, NOW);

    expect(classify).toHaveBeenCalledWith(STORE_ID, [5]);
    expect(send).toHaveBeenCalledWith({
      store_id: STORE_ID,
      to: 'ana@tienda.co',
      first_name: 'Ana',
      title: 'Tarea asignada',
      body: 'Llamar a Ana',
      url: '/admin/customers/tasks',
      flow_key: 'crm_task_assigned',
      created_at: QUEUED_AT,
      template_id: null,
    });
    expect(finishCall(updateMany)).toEqual({
      where: { id: 1, status: 'pending' },
      data: { status: 'sent', sent_at: expect.any(Date), error: null },
    });
    expect(summary).toMatchObject({ claimed: 1, sent: 1, retried: 0, failed: 0 });
  });

  it('en silencio espera hasta el final, sin gastar intento ni enviar', async () => {
    const until = new Date('2026-12-28T12:00:00Z');
    const { job, send, updateMany, silentPeople } = build({ silentUntil: until });
    const summary = await job.dispatchBatch(20, NOW);

    expect(silentPeople).toHaveBeenCalledWith(STORE_ID, [5], 'crm_task_assigned', 'email', NOW);
    expect(send).not.toHaveBeenCalled();
    expect(finishCall(updateMany)).toEqual({
      where: { id: 1, status: 'pending' },
      data: { next_attempt_at: until, error: HELD_BY_SILENCE, attempts: { decrement: 1 } },
    });
    expect(summary).toMatchObject({ claimed: 1, sent: 0, held: 1, skipped: 0 });
  });

  describe('correo ya armado de Flujos o de un recordatorio que esperó el silencio', () => {
    const email = { subject: 'FLU-1 · Aprobar', html: '<p>Hola</p>', text: 'Hola' };
    const ready = row({
      type: 'workflow_task' as ClaimedDelivery['type'],
      payload: { title: email.subject, body: '', url: null, flow_key: null, email },
    });

    it('sale tal cual, aunque el correo del flujo no sea de la cola', async () => {
      const { job, send, sendReady, resolveEmission } = build({ rows: [ready], hubEmail: false, storeEmail: false });
      expect(await job.dispatchBatch(20, NOW)).toMatchObject({ sent: 1 });
      expect(resolveEmission).toHaveBeenCalledWith(STORE_ID, 'workflow_task');
      expect(sendReady).toHaveBeenCalledWith('ana@tienda.co', email);
      expect(send).not.toHaveBeenCalled();
    });

    it('llega a una dueña sin vínculo con la tienda, que no la tiene en la campana', async () => {
      const { job, sendReady, workflowEmail } = build({
        rows: [ready],
        recipient: null,
        workflowEmail: 'duena@tienda.co',
      });
      expect(await job.dispatchBatch(20, NOW)).toMatchObject({ sent: 1, skipped: 0 });
      expect(workflowEmail).toHaveBeenCalledWith(STORE_ID, 5);
      expect(sendReady).toHaveBeenCalledWith('duena@tienda.co', email);
    });

    it('no sale si la persona ya no llega a la tienda', async () => {
      const { job, sendReady } = build({ rows: [ready], workflowEmail: null });
      expect(await job.dispatchBatch(20, NOW)).toMatchObject({ skipped: 1, sent: 0 });
      expect(sendReady).not.toHaveBeenCalled();
    });

    it('el de un recordatorio sigue exigiendo ser personal de la tienda', async () => {
      const reminder = { ...ready, type: 'reminder_due' as ClaimedDelivery['type'] };
      const { job, sendReady, workflowEmail } = build({ rows: [reminder], recipient: null });
      expect(await job.dispatchBatch(20, NOW)).toMatchObject({ skipped: 1, sent: 0 });
      expect(workflowEmail).not.toHaveBeenCalled();
      expect(sendReady).not.toHaveBeenCalled();
    });

    it('sigue esperando si la persona alargó su silencio', async () => {
      const { job, sendReady } = build({ rows: [ready], silentUntil: new Date('2026-12-28T12:00:00Z') });
      expect(await job.dispatchBatch(20, NOW)).toMatchObject({ held: 1, sent: 0 });
      expect(sendReady).not.toHaveBeenCalled();
    });

    it('no sale si la tienda apagó el correo del flujo mientras esperaba', async () => {
      const { job, sendReady } = build({ rows: [ready], emailEnabled: false });
      expect(await job.dispatchBatch(20, NOW)).toMatchObject({ skipped: 1 });
      expect(sendReady).not.toHaveBeenCalled();
    });

    const about = (type: string, subject: object) =>
      row({ type: type as ClaimedDelivery['type'], payload: { ...(ready.payload as object), subject } });
    const reminder = about('reminder_due', { kind: 'reminder', id: 7, notified_at: '2026-12-28T03:00:00.000Z' });
    const tasks = about('workflow_task', { kind: 'workflow_tasks', ids: [31, 32] });

    it('el de un recordatorio sale solo si sigue sin hacer y a la misma hora', async () => {
      const waiting = build({ rows: [reminder] });
      expect(await waiting.job.dispatchBatch(20, NOW)).toMatchObject({ sent: 1 });
      expect(waiting.pending).toHaveBeenCalledWith({
        where: {
          id: 7,
          store_id: STORE_ID,
          user_id: 5,
          status: 'pending',
          notified_at: new Date('2026-12-28T03:00:00.000Z'),
        },
      });
      const done = build({ rows: [reminder], pending: 0 });
      expect(await done.job.dispatchBatch(20, NOW)).toMatchObject({ skipped: 1, sent: 0 });
      expect(done.sendReady).not.toHaveBeenCalled();
    });

    it('el de un paso de Flujos sale solo si queda alguna de sus tareas abierta y nadie más la tomó', async () => {
      const waiting = build({ rows: [tasks] });
      expect(await waiting.job.dispatchBatch(20, NOW)).toMatchObject({ sent: 1 });
      expect(waiting.pending).toHaveBeenCalledWith({
        where: {
          id: { in: [31, 32] },
          store_id: STORE_ID,
          status: { in: ['open', 'claimed'] },
          OR: [
            { assignee_user_id: 5 },
            {
              assignee_user_id: null,
              OR: [
                { group: { members: { some: { user_id: 5 } } } },
                { assignee_role_id: { in: [4] } },
              ],
            },
          ],
        },
      });
      const closed = build({ rows: [tasks], pending: 0 });
      expect(await closed.job.dispatchBatch(20, NOW)).toMatchObject({ skipped: 1, sent: 0 });
      expect(closed.sendReady).not.toHaveBeenCalled();
    });

    it('el que solo informa (comentario o alerta) sale sin consultar nada', async () => {
      const { job, pending } = build({ rows: [ready], pending: 0 });
      expect(await job.dispatchBatch(20, NOW)).toMatchObject({ sent: 1 });
      expect(pending).not.toHaveBeenCalled();
    });

    it('un rechazo del proveedor reintenta', async () => {
      const { job, sendReady } = build({ rows: [ready] });
      sendReady.mockResolvedValue({ success: false, error: 'SES throttled' });
      expect(await job.dispatchBatch(20, NOW)).toMatchObject({ retried: 1, sent: 0 });
    });
  });

  it('lee el maestro de correo de la tienda una vez por lote, no por fila', async () => {
    const { job, send, isStoreEmailEnabled } = build({
      rows: [row({ id: 1 }), row({ id: 2 }), row({ id: 3, store_id: 11 })],
    });
    await job.dispatchBatch(20, NOW);
    expect(send).toHaveBeenCalledTimes(3);
    expect(isStoreEmailEnabled.mock.calls.map((c) => c[0])).toEqual([STORE_ID, 11]);
  });

  it('error del proveedor: reintenta con backoff', async () => {
    const { job, updateMany } = build({
      rows: [row({ attempts: 2 })],
      send: jest.fn().mockResolvedValue({ success: false, error: 'SES throttled' }),
    });
    const summary = await job.dispatchBatch(20, NOW);

    expect(finishCall(updateMany)).toEqual({
      where: { id: 1, status: 'pending' },
      data: {
        error: 'SES throttled',
        next_attempt_at: new Date(NOW.getTime() + DELIVERY_BACKOFF_MINUTES[1] * 60_000),
      },
    });
    expect(summary).toMatchObject({ retried: 1, failed: 0 });
  });

  it('último intento fallido: failed definitivo', async () => {
    const { job, updateMany } = build({
      rows: [row({ attempts: DELIVERY_MAX_ATTEMPTS })],
      send: jest.fn().mockRejectedValue(new Error('smtp down')),
    });
    const summary = await job.dispatchBatch(20, NOW);

    expect(finishCall(updateMany)).toEqual({
      where: { id: 1, status: 'pending' },
      data: { status: 'failed', error: 'smtp down' },
    });
    expect(summary).toMatchObject({ retried: 0, failed: 1 });
  });

  it.each([
    ['ya no es personal activo de la tienda', { recipient: null }, 'Recipient is no longer active staff of the store'],
    ['sin correo', { recipient: { user_id: 5, kind: 'staff', email: null, first_name: 'Ana' } }, 'Recipient has no e-mail'],
    ['apagó Correo', { emailPref: false }, 'E-mail preference is off'],
    // El maestro `notifications.email_enabled` sigue mandando sobre el flujo.
    ['maestro de tienda apagado', { storeEmail: false }, 'Store e-mail notifications are disabled'],
    ['la tienda apagó el correo del flujo', { hubEmail: false }, 'Flow e-mail is off in the store'],
  ] as const)('%s: skipped sin enviar', async (_label, opts, reason) => {
    const { job, send, updateMany } = build(opts as Parameters<typeof build>[0]);
    const summary = await job.dispatchBatch(20, NOW);

    expect(send).not.toHaveBeenCalled();
    expect(finishCall(updateMany)).toEqual({
      where: { id: 1, status: 'pending' },
      data: { status: 'skipped', error: reason },
    });
    expect(summary.skipped).toBe(1);
  });

  it('consulta el flujo guardado en la fila, no solo el tipo', async () => {
    const { job, resolveFlow, resolveEmission } = build();
    await job.dispatchBatch(20, NOW);
    expect(resolveFlow).toHaveBeenCalledWith(STORE_ID, 'crm_task_assigned');
    expect(resolveEmission).not.toHaveBeenCalled();
  });

  it('lee cada flujo una vez por tienda y lote, no por fila', async () => {
    const { job, resolveFlow, send } = build({
      rows: [row({ id: 1 }), row({ id: 2, user_id: 5 }), row({ id: 3 })],
    });
    await job.dispatchBatch(20, NOW);
    expect(send).toHaveBeenCalledTimes(3);
    expect(resolveFlow).toHaveBeenCalledTimes(1);
  });

  it('lee la plantilla de correo de cada flujo una vez por tienda y lote, y la pasa al envío', async () => {
    const { job, send, resolveFlowTemplateId } = build({
      templateId: 44,
      rows: [row({ id: 1 }), row({ id: 2 }), row({ id: 3, store_id: 11 })],
    });
    await job.dispatchBatch(20, NOW);
    expect(send).toHaveBeenCalledTimes(3);
    expect(resolveFlowTemplateId.mock.calls).toEqual([
      [STORE_ID, 'crm_task_assigned'],
      [11, 'crm_task_assigned'],
    ]);
    for (const [delivery] of send.mock.calls) expect(delivery.template_id).toBe(44);
  });

  it('si la plantilla no se puede leer, la fila reintenta y la siguiente vuelve a leerla', async () => {
    const { job, send, resolveFlowTemplateId, updateMany } = build({ rows: [row({ id: 1 }), row({ id: 2 })] });
    resolveFlowTemplateId.mockRejectedValueOnce(new Error('db down'));
    const summary = await job.dispatchBatch(20, NOW);
    expect(resolveFlowTemplateId).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({ sent: 1, retried: 1 });
    expect(updateMany).toHaveBeenCalled();
  });

  it.each([
    ['encolada antes del módulo de flujos', { title: 'Tarea', body: 'x', url: null }],
    ['flujo que ya no existe en el catálogo', { title: 'Tarea', body: 'x', url: null, flow_key: 'old_flow' }],
  ])('fila %s: resuelve el flujo por su tipo', async (_label, payload) => {
    const { job, resolveFlow, resolveEmission, send } = build({ rows: [row({ payload })] });
    await job.dispatchBatch(20, NOW);
    expect(resolveFlow).not.toHaveBeenCalled();
    expect(resolveEmission).toHaveBeenCalledWith(STORE_ID, 'crm_task_assigned');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ flow_key: 'crm_task_assigned' }));
  });

  it('aviso difundido (sin interruptor de Correo por persona): decide la tienda, no la preferencia', async () => {
    const { job, send, resolveForUsers } = build({
      emailPref: false,
      rows: [
        row({
          type: 'new_order' as ClaimedDelivery['type'],
          payload: { title: 'Nueva orden', body: '#ORD-1', url: '/admin/orders/sales', flow_key: 'new_order' },
        }),
      ],
    });
    const summary = await job.dispatchBatch(20, NOW);
    expect(resolveForUsers).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Nueva orden', flow_key: 'new_order' }),
    );
    expect(summary.sent).toBe(1);
  });

  it('entierra como failed las filas abandonadas en su último intento', async () => {
    const { job, updateMany } = build({ rows: [], buried: 2 });
    const summary = await job.dispatchBatch(20, NOW);

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        status: 'pending',
        channel: 'email',
        attempts: { gte: DELIVERY_MAX_ATTEMPTS },
        next_attempt_at: { lte: NOW },
      },
      data: { status: 'failed', error: DELIVERY_ABANDONED_ERROR },
    });
    expect(summary).toMatchObject({ claimed: 0, failed: 2 });
  });

  it('drain vacía la cola en lotes hasta que no queda nada', async () => {
    const { job, queryRaw } = build({ rows: [row(), row({ id: 2 })] });
    const processed = await job.drain();
    expect(processed).toBe(2);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });
});

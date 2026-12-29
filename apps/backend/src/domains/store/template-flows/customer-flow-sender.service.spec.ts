import { Logger } from '@nestjs/common';
import { CustomerFlowSenderService } from './customer-flow-sender.service';
import { NotificationFlowPolicyService } from '../notifications/flows/notification-flow-policy.service';
import { NOTIFICATION_FLOWS } from '../notifications/flows/notification-flow-catalog';

/**
 * QUI-1196 · Every customer message asks the flow first (S1.6), keeps its
 * template or default email, and only sends WhatsApp with the number
 * connected and the template approved; otherwise the flow goes to «Requiere
 * atención» and the email is untouched (S1.9). Locked flows always go out
 * (S1.13).
 */
const STORE = 7;
const OTHER_STORE = 8;

interface FlowRow {
  flow_key: string;
  enabled?: boolean | null;
  email_enabled?: boolean | null;
  whatsapp_enabled?: boolean | null;
  needs_attention?: boolean;
}

function build(opts: {
  flows?: FlowRow[];
  emailAssignment?: { template_id: number } | null;
  emailSent?: boolean;
  whatsappAssignment?: { store_id: number; template_id: number } | null;
  channelConnected?: boolean;
  /** Id of the connected number (default 1); a query for another id finds nothing. */
  connectedChannelId?: number;
  templateStatus?: string | null;
  /** Components and bindings of the WhatsApp template (default: none read). */
  templateShape?: { components: unknown; variable_bindings: unknown; social_channel_id?: number };
  settings?: Record<string, unknown>;
} = {}) {
  const prisma = {
    store_notification_flows: {
      findMany: jest.fn(async ({ where }: { where: { store_id: number } }) =>
        where.store_id !== STORE
          ? []
          : (opts.flows ?? []).map((row) => ({
              enabled: null,
              in_app: null,
              sound: null,
              email_enabled: null,
              whatsapp_enabled: null,
              recipients: null,
              needs_attention: false,
              ...row,
            })),
      ),
      findFirst: jest.fn(async ({ where }: { where: { store_id: number; flow_key: string } }) => {
        const row = where.store_id === STORE ? opts.flows?.find((f) => f.flow_key === where.flow_key) : undefined;
        return row ? { whatsapp_enabled: row.whatsapp_enabled ?? null } : null;
      }),
    },
    store_settings: {
      findFirst: jest.fn(async () => (opts.settings ? { settings: opts.settings } : null)),
    },
    template_assignments: {
      findFirst: jest.fn(async ({ where }: { where: { store_id: number } }) => {
        const row = opts.whatsappAssignment;
        return row && row.store_id === where.store_id ? { template_id: row.template_id } : null;
      }),
    },
    social_channels: {
      findFirst: jest.fn(async (args?: { where?: { id?: number } }) => {
        if (opts.channelConnected === false) return null;
        const id = opts.connectedChannelId ?? 1;
        return args?.where?.id === undefined || args.where.id === id ? { id } : null;
      }),
    },
    crm_message_templates: {
      findFirst: jest.fn(async () =>
        opts.templateStatus === null
          ? null
          : { status: opts.templateStatus ?? 'APPROVED', ...(opts.templateShape ?? {}) },
      ),
    },
  };
  const redis = { get: jest.fn(async () => null), set: jest.fn(async () => 'OK') };
  const policy = new NotificationFlowPolicyService(prisma as never, redis as never);
  const dispatch = {
    resolve: jest.fn(async () =>
      opts.emailAssignment === undefined ? null : opts.emailAssignment,
    ),
    dispatch: jest.fn(async (request: { channel: 'email' | 'whatsapp' }) => ({
      sent: request.channel === 'whatsapp' ? true : opts.emailSent !== false,
      channel: request.channel,
    })),
  };
  const events = { emit: jest.fn() };
  const sender = new CustomerFlowSenderService(policy, dispatch as never, prisma as never, events as never);
  return { sender, dispatch, prisma, events };
}

const send = (sender: CustomerFlowSenderService, flow_key: string, storeId = STORE) =>
  sender.send({
    storeId,
    flow_key,
    recipient: { customer_id: 3, email: 'ana@shop.co' },
    context: { customer_id: 3, order_id: 40 },
  });

describe('CustomerFlowSenderService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('configuración ilegible (resolveFlow falla)', () => {
    it('un flujo que Vendix ya enviaba conserva su correo de siempre', async () => {
      const { sender } = build();
      jest.spyOn(NotificationFlowPolicyService.prototype, 'resolveFlow').mockRejectedValue(new Error('redis down'));
      expect((await send(sender, 'customer_updated')).send_default_email).toBe(true);
    });

    it('un flujo nuevo, que nace apagado, no envía su correo por defecto', async () => {
      const { sender } = build();
      jest.spyOn(NotificationFlowPolicyService.prototype, 'resolveFlow').mockRejectedValue(new Error('redis down'));
      expect((await send(sender, 'booking_confirmed_customer')).send_default_email).toBe(false);
    });
  });

  describe('tienda sin configuración: sale lo mismo que hoy (S1.15)', () => {
    it('sin plantilla asignada sale el correo de siempre', async () => {
      const { sender, dispatch } = build();
      const result = await send(sender, 'customer_updated');
      expect(result).toEqual({ send_default_email: true, email: null, whatsapp: null });
      expect(dispatch.resolve).toHaveBeenCalledWith(STORE, 'automatic_email', 'customer_updated', 'email');
      expect(dispatch.dispatch).not.toHaveBeenCalled();
    });

    it('con plantilla de correo encendida sale la plantilla en lugar del correo de siempre', async () => {
      const { sender, dispatch } = build({ emailAssignment: { template_id: 9 } });
      const result = await send(sender, 'customer_scheduled_order_reminder');
      expect(result.send_default_email).toBe(false);
      expect(dispatch.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: STORE,
          channel: 'email',
          templateId: 9,
          source: 'automatic_email:scheduled_order_reminder',
        }),
      );
    });

    it('si la plantilla no pudo salir, sale el correo de siempre', async () => {
      const { sender } = build({ emailAssignment: { template_id: 9 }, emailSent: false });
      expect((await send(sender, 'customer_updated')).send_default_email).toBe(true);
    });

    it('QUI-1198: con correo de siempre de respaldo, la plantilla fallida no queda en la bandeja', async () => {
      const { sender, dispatch } = build({ emailAssignment: { template_id: 9 } });
      await sender.send({
        storeId: STORE,
        flow_key: 'customer_updated',
        recipient: { customer_id: 3, email: 'ana@shop.co' },
        outbound_log: { origin_key: 'customer_updated', customer_id: 3 },
      });
      expect(dispatch.dispatch.mock.calls[0][0]).toMatchObject({
        outbound_log: { record_failure: false, origin_key: 'customer_updated', customer_id: 3 },
      });
    });

    it('QUI-1198: un mensaje que solo sale con plantilla registra su fallo en la bandeja', async () => {
      const { sender, dispatch } = build({ emailAssignment: { template_id: 9 } });
      await send(sender, 'order_delivered');
      expect((dispatch.dispatch.mock.calls[0][0] as { outbound_log?: unknown }).outbound_log).toBeUndefined();
    });

    it('QUI-1198: `outbound_log: false` (correo interno) llega igual al envío', async () => {
      const { sender, dispatch } = build({ emailAssignment: { template_id: 9 } });
      await sender.send({
        storeId: STORE,
        flow_key: 'customer_updated',
        recipient: { email: 'ana@shop.co' },
        outbound_log: false,
      });
      expect(dispatch.dispatch.mock.calls[0][0]).toMatchObject({ outbound_log: false });
    });

    it('cada evento de orden usa su plantilla de siempre (order_event)', async () => {
      const { sender, dispatch } = build({ emailAssignment: { template_id: 9 } });
      await send(sender, 'order_delivered');
      expect(dispatch.resolve).toHaveBeenCalledWith(STORE, 'order_event', 'delivered', 'email');
    });

    it('un flujo sin plantilla previa la busca en notification_flow:<clave>', async () => {
      const { sender, dispatch } = build();
      await send(sender, 'account_welcome');
      expect(dispatch.resolve).toHaveBeenCalledWith(STORE, 'notification_flow', 'account_welcome', 'email');
    });

    it('WhatsApp con su plantilla aprobada y el número conectado sale como hoy', async () => {
      const { sender, dispatch } = build({
        whatsappAssignment: { store_id: STORE, template_id: 21 },
      });
      const result = await send(sender, 'order_created');
      expect(result.whatsapp).toEqual({ sent: true, channel: 'whatsapp' });
      expect(dispatch.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'whatsapp', templateId: 21, source: 'order_event:created' }),
      );
    });
  });

  it.each([
    ['order_shipped', 'order_shipped'],
    ['service_reminder', undefined],
  ])('QUI-1495: %s viaja marcado como aviso del servicio: %s', async (flow_key, notice) => {
    const { sender, dispatch } = build({ whatsappAssignment: { store_id: STORE, template_id: 21 } });
    await send(sender, flow_key);
    const whatsapp = dispatch.dispatch.mock.calls
      .map(([request]) => request as { channel: string; service_notice?: string })
      .find((request) => request.channel === 'whatsapp');
    expect(whatsapp).toBeDefined();
    expect(whatsapp?.service_notice).toBe(notice);
  });

  describe('S1.6: la tienda decide cada flujo', () => {
    it.each([['clave desconocida', 'no_such_flow'], ['flujo administrativo', 'new_order']])(
      '%s: falla cerrado, no sale nada y queda en el log de errores',
      async (_label, key) => {
        const { sender, dispatch } = build();
        const result = await send(sender, key);
        expect(result).toEqual({ send_default_email: false, email: null, whatsapp: null });
        expect(dispatch.dispatch).not.toHaveBeenCalled();
        expect(Logger.prototype.error).toHaveBeenCalledWith(expect.stringContaining(key));
      },
    );

    it('flujo apagado: ni plantilla, ni correo de siempre, ni WhatsApp', async () => {
      const { sender, dispatch, prisma } = build({
        flows: [{ flow_key: 'order_created', enabled: false }],
        emailAssignment: { template_id: 9 },
        whatsappAssignment: { store_id: STORE, template_id: 21 },
      });
      const result = await send(sender, 'order_created');
      expect(result).toEqual({ send_default_email: false, email: null, whatsapp: null });
      expect(dispatch.resolve).not.toHaveBeenCalled();
      expect(dispatch.dispatch).not.toHaveBeenCalled();
      expect(prisma.template_assignments.findFirst).not.toHaveBeenCalled();
    });

    describe('envío manual («Enviar pre-check-in»): sale el correo aunque el automático esté apagado', () => {
      const request = {
        storeId: STORE,
        flow_key: 'lodging_guest_pre_arrival',
        recipient: { customer_id: 3, email: 'ana@shop.co' },
        manual: true,
      };
      const reminderOff = { hospitality: { guest_email_pre_arrival: false } };

      it('recordatorio automático apagado y sin plantilla: sale el correo de siempre', async () => {
        const { sender, dispatch } = build({ settings: reminderOff });
        expect(await sender.send(request)).toEqual({ send_default_email: true, email: null, whatsapp: null });
        expect(dispatch.dispatch).not.toHaveBeenCalled();
      });

      it('recordatorio automático apagado con plantillas: sale la de correo y el WhatsApp asignado, como antes', async () => {
        const { sender, dispatch } = build({
          settings: reminderOff,
          emailAssignment: { template_id: 9 },
          whatsappAssignment: { store_id: STORE, template_id: 21 },
        });
        const result = await sender.send(request);
        expect(result).toMatchObject({ send_default_email: false, whatsapp: { sent: true, channel: 'whatsapp' } });
        expect(dispatch.dispatch.mock.calls.map((c) => c[0])).toEqual([
          expect.objectContaining({ channel: 'email', templateId: 9 }),
          expect.objectContaining({ channel: 'whatsapp', templateId: 21 }),
        ]);
      });

      it('recordatorio automático apagado y la tienda apagó el WhatsApp del flujo: sale el correo, sin WhatsApp', async () => {
        const { sender, dispatch } = build({
          settings: reminderOff,
          flows: [{ flow_key: 'lodging_guest_pre_arrival', whatsapp_enabled: false }],
          whatsappAssignment: { store_id: STORE, template_id: 21 },
        });
        expect(await sender.send(request)).toEqual({ send_default_email: true, email: null, whatsapp: null });
        expect(dispatch.dispatch).not.toHaveBeenCalled();
      });

      it('recordatorio automático apagado y el flujo requiere atención: revisa la causa; si sigue, sale solo el correo', async () => {
        const { sender, dispatch } = build({
          settings: reminderOff,
          flows: [{ flow_key: 'lodging_guest_pre_arrival', needs_attention: true }],
          whatsappAssignment: { store_id: STORE, template_id: 21 },
          templateStatus: 'REJECTED',
        });
        const result = await sender.send(request);
        expect(result).toMatchObject({ send_default_email: true, email: null, whatsapp: { sent: false, reason: 'template_not_approved' } });
        expect(dispatch.dispatch).not.toHaveBeenCalled();
      });

      it('correo del flujo apagado: el envío manual igual sale por correo', async () => {
        const { sender } = build({ flows: [{ flow_key: 'lodging_guest_pre_arrival', email_enabled: false }] });
        expect((await sender.send(request)).send_default_email).toBe(true);
      });

      it('sin `manual`, el mismo flujo apagado no envía nada (automático)', async () => {
        const { sender } = build({ settings: reminderOff });
        expect(await sender.send({ ...request, manual: undefined })).toEqual({
          send_default_email: false,
          email: null,
          whatsapp: null,
        });
      });
    });

    it('correo apagado y WhatsApp encendido: solo WhatsApp', async () => {
      const { sender, dispatch } = build({
        flows: [{ flow_key: 'order_paid', email_enabled: false }],
        emailAssignment: { template_id: 9 },
        whatsappAssignment: { store_id: STORE, template_id: 21 },
      });
      const result = await send(sender, 'order_paid');
      expect(result.send_default_email).toBe(false);
      expect(result.email).toBeNull();
      expect(dispatch.dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.dispatch.mock.calls[0][0]).toMatchObject({ channel: 'whatsapp' });
    });

    it('apagar un flujo en una tienda no afecta a otra (S1.16)', async () => {
      const { sender } = build({ flows: [{ flow_key: 'customer_updated', enabled: false }] });
      expect((await send(sender, 'customer_updated', STORE)).send_default_email).toBe(false);
      expect((await send(sender, 'customer_updated', OTHER_STORE)).send_default_email).toBe(true);
    });

    it('nunca usa la plantilla de WhatsApp de otra tienda', async () => {
      const { sender, dispatch } = build({
        whatsappAssignment: { store_id: OTHER_STORE, template_id: 21 },
      });
      await send(sender, 'order_created');
      expect(dispatch.dispatch).not.toHaveBeenCalled();
    });

    it('un correo cuyo contenido es un adjunto (factura) nunca busca plantilla', async () => {
      const { sender, dispatch, prisma } = build({ emailAssignment: { template_id: 9 } });
      const result = await send(sender, 'invoice_delivery');
      expect(result.send_default_email).toBe(true);
      expect(dispatch.resolve).not.toHaveBeenCalled();
      expect(prisma.template_assignments.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('S1.13: candados', () => {
    const locked = NOTIFICATION_FLOWS.filter((f) => f.audience === 'customer' && f.lock);

    it.each(locked.map((f) => [f.key]))(
      '%s sale siempre aunque exista una fila que lo apague',
      async (flow_key) => {
        const { sender } = build({
          flows: [{ flow_key, enabled: false, email_enabled: false }],
        });
        expect((await send(sender, flow_key)).send_default_email).toBe(true);
      },
    );

    it('sin tienda (error de programación) falla cerrado: un flujo que se puede apagar no sale y se registra el error', async () => {
      const { sender, dispatch } = build({});
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      const result = await send(sender, 'account_welcome', 0);
      expect(result).toEqual({ send_default_email: false, email: null, whatsapp: null });
      expect(dispatch.resolve).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('account_welcome'));
    });

    it('sin tienda, un correo obligatorio (con candado) sale con su correo por defecto y se registra el error', async () => {
      const { sender } = build({});
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      expect((await send(sender, 'account_password_reset', 0)).send_default_email).toBe(true);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('account_password_reset'));
    });

    it('los candados con adjunto o sin tienda (factura, membresía, verificación) nunca buscan plantilla', async () => {
      const { sender, dispatch } = build({ emailAssignment: { template_id: 9 } });
      for (const flow_key of ['invoice_delivery', 'membership_access_credentials', 'account_email_verification']) {
        expect((await send(sender, flow_key)).send_default_email).toBe(true);
      }
      expect(dispatch.resolve).not.toHaveBeenCalled();
    });

    it.each([
      ['account_password_reset', ['account.reset_url']],
      ['service_session_link', ['service_session.url']],
      ['pqr_received', ['pqr.ticket_number']],
      ['pqr_response', ['pqr.ticket_number', 'pqr.response']],
      // The form link is a required variable, so the store may pick a template.
      ['data_collection_form', ['data_collection.form_url']],
    ])('§4.5: %s acepta plantilla solo si usa %j', async (flow_key, tokens) => {
      const { sender, dispatch } = build({ emailAssignment: { template_id: 9 } });
      const result = await send(sender, flow_key);
      expect(result.send_default_email).toBe(false);
      expect(dispatch.resolve).toHaveBeenCalledWith(STORE, 'notification_flow', flow_key, 'email');
      expect(dispatch.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'email', templateId: 9, required_tokens: tokens }),
      );
    });

    it('§4.5: una plantilla sin el enlace no reemplaza el correo de acceso', async () => {
      const { sender, dispatch } = build({ emailAssignment: { template_id: 9 } });
      dispatch.dispatch.mockResolvedValueOnce({
        sent: false,
        channel: 'email',
        reason: 'missing_required_token',
      } as never);
      const result = await send(sender, 'account_password_reset');
      expect(result.email).toMatchObject({ sent: false, reason: 'missing_required_token' });
      expect(result.send_default_email).toBe(true);
    });

    it('los tokens del flujo se suman a los que pide el emisor', async () => {
      const { sender, dispatch } = build({ emailAssignment: { template_id: 9 } });
      await sender.send({
        storeId: STORE,
        flow_key: 'service_session_link',
        recipient: { email: 'ana@shop.co' },
        required_tokens: ['store.name'],
      });
      expect(dispatch.dispatch.mock.calls[0][0]).toMatchObject({
        required_tokens: ['service_session.url', 'store.name'],
      });
    });

    it('un flujo sin variables obligatorias no exige tokens (como hoy)', async () => {
      const { sender, dispatch } = build({ emailAssignment: { template_id: 9 } });
      await send(sender, 'customer_updated');
      expect(dispatch.dispatch.mock.calls[0][0]).toMatchObject({ required_tokens: undefined });
    });

    it('el recordatorio de servicio (envío manual) conserva su plantilla', async () => {
      const { sender } = build({ emailAssignment: { template_id: 9 } });
      expect((await send(sender, 'service_reminder')).send_default_email).toBe(false);
    });
  });

  describe('S1.9: WhatsApp que deja de servir', () => {
    // QUI-1196: a send that cannot go out asks for «Requiere atención»
    // (the webhook or the disconnection event may have been lost); only a
    // template still in review is skipped silently (D70).
    it('plantilla que dejó de estar aprobada: no sale WhatsApp, el correo sigue y pide atención', async () => {
      const { sender, dispatch, events } = build({
        whatsappAssignment: { store_id: STORE, template_id: 21 },
        templateStatus: 'PAUSED',
        emailAssignment: { template_id: 9 },
      });
      const result = await send(sender, 'order_shipped');
      expect(result.whatsapp).toEqual({ sent: false, channel: 'whatsapp', reason: 'template_not_approved' });
      expect(result.email).toEqual({ sent: true, channel: 'email' });
      expect(dispatch.dispatch).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith('notification_flows.whatsapp_degraded', {
        store_id: STORE,
        reason: 'template_not_approved',
        flow_keys: ['order_shipped'],
        template_ids: [21],
      });
    });

    it('`email_only` (reenvío de la bienvenida): sale el correo del flujo y nunca su WhatsApp', async () => {
      const { sender, dispatch } = build({
        flows: [{ flow_key: 'account_welcome', whatsapp_enabled: true }],
        emailAssignment: { template_id: 9 },
        whatsappAssignment: { store_id: STORE, template_id: 21 },
      });
      const result = await sender.send({
        storeId: STORE,
        flow_key: 'account_welcome',
        recipient: { customer_id: 3, email: 'ana@shop.co' },
        context: { customer_id: 3 },
        email_only: true,
      });
      expect(result).toEqual({ send_default_email: false, email: { sent: true, channel: 'email' }, whatsapp: null });
      expect(dispatch.dispatch).toHaveBeenCalledTimes(1);
      expect(dispatch.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ channel: 'whatsapp' }));

      // Without the option the same flow also sends its WhatsApp.
      const normal = build({
        flows: [{ flow_key: 'account_welcome', whatsapp_enabled: true }],
        emailAssignment: { template_id: 9 },
        whatsappAssignment: { store_id: STORE, template_id: 21 },
      });
      expect((await send(normal.sender, 'account_welcome')).whatsapp).toEqual({ sent: true, channel: 'whatsapp' });
    });

    it('§7.1: solo las plantillas de los flujos exigen el dato de un botón de enlace; las de pedido siguen como antes', async () => {
      const flowTemplate = build({
        flows: [{ flow_key: 'account_welcome', whatsapp_enabled: true }],
        whatsappAssignment: { store_id: STORE, template_id: 21 },
      });
      await send(flowTemplate.sender, 'account_welcome');
      expect(flowTemplate.dispatch.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'whatsapp', source: 'notification_flow:account_welcome', strict_links: true }),
      );

      const orderTemplate = build({ whatsappAssignment: { store_id: STORE, template_id: 21 } });
      await send(orderTemplate.sender, 'order_shipped');
      expect(orderTemplate.dispatch.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ channel: 'whatsapp', strict_links: false }),
      );
    });

    it('plantilla aún en revisión (PENDING): se salta en silencio y vuelve a salir cuando Meta la aprueba', async () => {
      const pending = build({
        whatsappAssignment: { store_id: STORE, template_id: 21 },
        templateStatus: 'PENDING',
      });
      expect((await send(pending.sender, 'order_shipped')).whatsapp).toMatchObject({ sent: false });
      expect(pending.dispatch.dispatch).not.toHaveBeenCalled();
      expect(pending.events.emit).not.toHaveBeenCalled();

      const approved = build({ whatsappAssignment: { store_id: STORE, template_id: 21 } });
      expect((await send(approved.sender, 'order_shipped')).whatsapp).toEqual({ sent: true, channel: 'whatsapp' });
    });

    // The variables live on the template; someone emptied one after
    // the store turned WhatsApp on from the screen.
    describe('variables sin datos del flujo', () => {
      const EMPTIED = {
        components: [{ type: 'BODY', text: 'Hola {{1}}', example: { body_text: [['María']] } }],
        variable_bindings: { header: '', body: [''], buttons: [] },
      };

      it('flujo encendido desde la pantalla: no envía el texto de ejemplo y pide atención', async () => {
        const { sender, dispatch, events } = build({
          flows: [{ flow_key: 'order_shipped', whatsapp_enabled: true }],
          whatsappAssignment: { store_id: STORE, template_id: 21 },
          templateShape: EMPTIED,
        });
        const result = await send(sender, 'order_shipped');
        expect(result.whatsapp).toEqual({ sent: false, channel: 'whatsapp', reason: 'template_variables_unassigned' });
        expect(dispatch.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ channel: 'whatsapp' }));
        // Order messages have no default email (D137): only the WhatsApp is held back.
        expect(result.send_default_email).toBe(false);
        expect(events.emit).toHaveBeenCalledWith('notification_flows.whatsapp_degraded', {
          store_id: STORE,
          reason: 'template_variables_unassigned',
          flow_keys: ['order_shipped'],
          template_ids: [21],
        });
      });

      it('asignación de antes de los flujos (nunca revisada): sale como hoy', async () => {
        const { sender, events } = build({
          whatsappAssignment: { store_id: STORE, template_id: 21 },
          templateShape: EMPTIED,
        });
        expect((await send(sender, 'order_shipped')).whatsapp).toEqual({ sent: true, channel: 'whatsapp' });
        expect(events.emit).not.toHaveBeenCalled();
      });

      it('variables completas: sale WhatsApp sin aviso', async () => {
        const { sender, events } = build({
          flows: [{ flow_key: 'order_shipped', whatsapp_enabled: true }],
          whatsappAssignment: { store_id: STORE, template_id: 21 },
          templateShape: { ...EMPTIED, variable_bindings: { header: '', body: ['customer.first_name'], buttons: [] } },
        });
        expect((await send(sender, 'order_shipped')).whatsapp).toEqual({ sent: true, channel: 'whatsapp' });
        expect(events.emit).not.toHaveBeenCalled();
      });
    });

    it('plantilla borrada: igual que no aprobada', async () => {
      const { sender, dispatch } = build({
        whatsappAssignment: { store_id: STORE, template_id: 21 },
        templateStatus: null,
      });
      const result = await send(sender, 'order_shipped');
      expect(result.whatsapp).toMatchObject({ sent: false, reason: 'template_not_approved' });
      expect(dispatch.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ channel: 'whatsapp' }));
    });

    it('número desconectado: no sale WhatsApp y sale el correo de siempre', async () => {
      const { sender, dispatch } = build({
        whatsappAssignment: { store_id: STORE, template_id: 21 },
        channelConnected: false,
      });
      const result = await send(sender, 'customer_updated');
      expect(result.send_default_email).toBe(true);
      expect(result.whatsapp).toMatchObject({ sent: false, reason: 'whatsapp_disconnected' });
      expect(dispatch.dispatch).not.toHaveBeenCalled();
    });

    it('r11 H8: plantilla de otro número (la tienda conectó uno distinto): no sale WhatsApp y el correo sigue', async () => {
      const { sender, dispatch, events } = build({
        whatsappAssignment: { store_id: STORE, template_id: 21 },
        connectedChannelId: 1,
        templateShape: { components: [], variable_bindings: null, social_channel_id: 2 },
      });
      const result = await send(sender, 'customer_updated');
      expect(result.send_default_email).toBe(true);
      expect(result.whatsapp).toMatchObject({ sent: false, reason: 'whatsapp_disconnected' });
      expect(dispatch.dispatch).not.toHaveBeenCalled();
      expect(events.emit).toHaveBeenCalledWith(
        'notification_flows.whatsapp_degraded',
        expect.objectContaining({ store_id: STORE, reason: 'whatsapp_disconnected' }),
      );
    });

    it('número desconectado sin que llegara el evento: pide atención sin plantillas', async () => {
      const { sender, events } = build({
        whatsappAssignment: { store_id: STORE, template_id: 21 },
        channelConnected: false,
      });
      await send(sender, 'customer_updated');
      expect(events.emit).toHaveBeenCalledWith('notification_flows.whatsapp_degraded', {
        store_id: STORE,
        reason: 'whatsapp_disconnected',
        flow_keys: ['customer_updated'],
      });
    });

    describe('«Producto o servicio adquirido»', () => {
      const product = (sender: CustomerFlowSenderService) =>
        sender.send({
          storeId: STORE,
          flow_key: 'product_acquired',
          product_id: 11,
          recipient: { customer_id: 3 },
          context: { product_id: 11, order_id: 40 },
        });

      it('envía las plantillas del producto, sin correo por defecto', async () => {
        const { sender, dispatch } = build({
          emailAssignment: { template_id: 9 },
          whatsappAssignment: { store_id: STORE, template_id: 21 },
        });
        const result = await product(sender);
        expect(dispatch.resolve).toHaveBeenCalledWith(STORE, 'product', '11', 'email');
        expect(dispatch.dispatch).toHaveBeenCalledWith(expect.objectContaining({ channel: 'email', source: 'product:11' }));
        expect(dispatch.dispatch).toHaveBeenCalledWith(expect.objectContaining({ channel: 'whatsapp', templateId: 21 }));
        expect(result.send_default_email).toBe(false);
      });

      it('apagado por la tienda: no sale nada', async () => {
        const { sender, dispatch } = build({
          flows: [{ flow_key: 'product_acquired', enabled: false }],
          emailAssignment: { template_id: 9 },
          whatsappAssignment: { store_id: STORE, template_id: 21 },
        });
        await product(sender);
        expect(dispatch.dispatch).not.toHaveBeenCalled();
      });

      it('su WhatsApp apagado: sale solo el correo; una plantilla pausada no sale y pide atención', async () => {
        const off = build({
          flows: [{ flow_key: 'product_acquired', whatsapp_enabled: false }],
          emailAssignment: { template_id: 9 },
          whatsappAssignment: { store_id: STORE, template_id: 21 },
        });
        await product(off.sender);
        expect(off.dispatch.dispatch).toHaveBeenCalledTimes(1);
        expect(off.dispatch.dispatch).toHaveBeenCalledWith(expect.objectContaining({ channel: 'email' }));

        const paused = build({ whatsappAssignment: { store_id: STORE, template_id: 21 }, templateStatus: 'PAUSED' });
        expect((await product(paused.sender)).whatsapp).toMatchObject({ sent: false, reason: 'template_not_approved' });
        expect(paused.events.emit).toHaveBeenCalledWith(
          'notification_flows.whatsapp_degraded',
          expect.objectContaining({ flow_keys: ['product_acquired'], template_ids: [21] }),
        );
      });

      it('ya en «Requiere atención», una plantilla rota avisa una vez y no en cada venta; sin la marca vuelve a avisar', async () => {
        const marked = build({
          flows: [{ flow_key: 'product_acquired', needs_attention: true }],
          whatsappAssignment: { store_id: STORE, template_id: 21 },
          templateStatus: 'PAUSED',
        });
        for (let sale = 0; sale < 3; sale++) {
          expect((await product(marked.sender)).whatsapp).toMatchObject({ sent: false, reason: 'template_not_approved' });
        }
        expect(marked.events.emit).toHaveBeenCalledTimes(1);

        const unmarked = build({ whatsappAssignment: { store_id: STORE, template_id: 21 }, templateStatus: 'PAUSED' });
        await product(unmarked.sender);
        await product(unmarked.sender);
        expect(unmarked.events.emit).toHaveBeenCalledTimes(2);
      });

      it('con «Requiere atención» los demás productos siguen enviando su WhatsApp', async () => {
        const { sender, dispatch } = build({
          flows: [{ flow_key: 'product_acquired', needs_attention: true }],
          whatsappAssignment: { store_id: STORE, template_id: 21 },
        });
        await product(sender);
        expect(dispatch.dispatch).toHaveBeenCalledWith(expect.objectContaining({ channel: 'whatsapp' }));
      });
    });

    it('flujo en «Requiere atención» con la causa todavía presente: no envía WhatsApp y no repite el aviso', async () => {
      const { sender, dispatch, events } = build({
        flows: [{ flow_key: 'order_created', needs_attention: true }],
        whatsappAssignment: { store_id: STORE, template_id: 21 },
        templateStatus: 'REJECTED',
      });
      const result = await send(sender, 'order_created');
      expect(result.whatsapp).toMatchObject({ sent: false, reason: 'template_not_approved' });
      // Order messages have no default email (D137): nothing else changes.
      expect(result.send_default_email).toBe(false);
      expect(dispatch.dispatch).not.toHaveBeenCalled();
      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith('notification_flows.whatsapp_degraded', expect.anything());
    });

    it('flujo en «Requiere atención» cuya causa ya no existe (webhook perdido): envía el WhatsApp y pide limpiar la marca', async () => {
      const { sender, dispatch, events } = build({
        flows: [{ flow_key: 'order_created', needs_attention: true }],
        whatsappAssignment: { store_id: STORE, template_id: 21 },
      });
      const result = await send(sender, 'order_created');
      expect(result.whatsapp).toEqual({ sent: true, channel: 'whatsapp' });
      expect(dispatch.dispatch).toHaveBeenCalledWith(expect.objectContaining({ channel: 'whatsapp', templateId: 21 }));
      expect(events.emit).toHaveBeenCalledWith('notification_flows.whatsapp_restored', {
        store_id: STORE,
        reason: 'template_not_approved',
        flow_keys: ['order_created'],
      });
    });

    it('flujo marcado cuya causa ya no existe: pide limpiar la marca una sola vez por ventana, no en cada envío', async () => {
      const { sender, dispatch, events } = build({
        flows: [{ flow_key: 'order_created', needs_attention: true }],
        whatsappAssignment: { store_id: STORE, template_id: 21 },
      });
      await send(sender, 'order_created');
      await send(sender, 'order_created');
      await send(sender, 'order_created');
      expect(dispatch.dispatch).toHaveBeenCalledTimes(3);
      const restored = (events.emit as jest.Mock).mock.calls.filter(
        ([name]) => name === 'notification_flows.whatsapp_restored',
      );
      expect(restored).toHaveLength(1);
    });

    it('flujo marcado con su WhatsApp apagado por la tienda: no revisa nada ni envía', async () => {
      const { sender, prisma, dispatch } = build({
        flows: [{ flow_key: 'order_created', needs_attention: true, whatsapp_enabled: false }],
        whatsappAssignment: { store_id: STORE, template_id: 21 },
      });
      expect((await send(sender, 'order_created')).whatsapp).toBeNull();
      expect(prisma.template_assignments.findFirst).not.toHaveBeenCalled();
      expect(dispatch.dispatch).not.toHaveBeenCalled();
    });

    it('un fallo leyendo WhatsApp no tumba el envío ni el correo', async () => {
      const { sender, prisma } = build({ emailAssignment: { template_id: 9 } });
      prisma.template_assignments.findFirst.mockRejectedValueOnce(new Error('db down'));
      const result = await send(sender, 'order_created');
      expect(result.email).toEqual({ sent: true, channel: 'email' });
      expect(result.whatsapp).toMatchObject({ sent: false, reason: 'db down' });
    });
  });
});

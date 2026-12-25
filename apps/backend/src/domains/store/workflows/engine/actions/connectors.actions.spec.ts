// The real modules pull in the AWS SDK and the whole invoicing graph; only the
// class tokens matter here (the handlers receive hand-made doubles).
jest.mock('../../../../../messaging/messaging.service', () => ({ MessagingService: class {} }));
jest.mock('../../../../../email/email.service', () => ({ EmailService: class {} }));
jest.mock('../../../template-flows/template-dispatch.service', () => ({ TemplateDispatchService: class {} }));
jest.mock('../../../invoicing/one-shot-emission.service', () => ({ OneShotEmissionService: class {} }));
jest.mock('../../../print-formats/services/fiscal-invoice-pdf-render.service', () => ({
  FiscalInvoicePdfRenderService: class {},
}));
jest.mock('../../../../../common/services/s3.service', () => ({ S3Service: class {} }));

import { RequestContextService } from '@common/context/request-context.service';
import { FiscalInvoicePdfRenderService } from '../../../print-formats/services/fiscal-invoice-pdf-render.service';
import { S3Service } from '../../../../../common/services/s3.service';
import { WorkflowConnectorsActions } from './connectors.actions';
import {
  WorkflowActionContext,
  WorkflowActionInputError,
} from './workflow-action.types';
import { WorkflowInstanceRow } from '../workflow-engine.types';

const STORE_ID = 5;
const ORG_ID = 2;

function build(
  overrides: { invoice?: unknown; channel?: unknown; order?: unknown; assignment?: unknown; dispatch?: unknown; staff?: unknown } = {},
) {
  const base = {
    stores: { findFirst: jest.fn().mockResolvedValue({ name: 'Tienda <Uno>' }) },
    social_channels: {
      findFirst: jest
        .fn()
        .mockResolvedValue('channel' in overrides ? overrides.channel : { id: 3 }),
    },
    workflow_definitions: { findFirst: jest.fn().mockResolvedValue({ name: 'Alta de clientes' }) },
    // Staff lookup of the recorder's `exclude_recipient` (r2 H3): exact, lower-cased address.
    users: {
      count: jest.fn(async ({ where }: { where: { email: string } }) =>
        (('staff' in overrides ? overrides.staff : []) as Array<{ email: string }>).filter(
          (row) => row.email === where.email,
        ).length,
      ),
    },
    // r7 H7: the organization mailbox (`info@`) is internal too.
    organizations: {
      count: jest.fn(async ({ where }: { where: { email: { equals: string } } }) =>
        where.email.equals === 'info@tienda.co' ? 1 : 0,
      ),
    },
  };
  const prisma = {
    withoutScope: () => base,
    orders: {
      findFirst: jest
        .fn()
        .mockResolvedValue('order' in overrides ? overrides.order : { id: 40 }),
    },
    invoices: {
      findFirst: jest.fn().mockResolvedValue(
        'invoice' in overrides
          ? overrides.invoice
          : { id: 88, invoice_number: 'SETT1', pdf_url: 'invoices/88.pdf' },
      ),
    },
  };
  const email = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
  const messaging = {
    sendTemplate: jest.fn().mockResolvedValue({ status: 'sent', provider: 'meta_cloud', retryable: false }),
  };
  const oneShot = {
    emitOrder: jest.fn().mockResolvedValue({
      state: 'issued',
      invoice_id: 88,
      invoice_number: 'SETT1',
      dian_status: 'accepted',
      message: null,
    }),
  };
  const pdfRender = { renderBuffer: jest.fn().mockResolvedValue(Buffer.from('%PDF-fresh')) };
  const s3 = { downloadFile: jest.fn().mockResolvedValue(Buffer.from('%PDF-stored')) };
  const moduleRef = {
    get: jest.fn((token: unknown) =>
      token === FiscalInvoicePdfRenderService ? pdfRender : token === S3Service ? s3 : oneShot,
    ),
  };
  const templates = {
    resolve: jest
      .fn()
      .mockResolvedValue('assignment' in overrides ? overrides.assignment : { template_id: 12, enabled: true }),
    dispatch: jest
      .fn()
      .mockResolvedValue('dispatch' in overrides ? overrides.dispatch : { sent: true, channel: 'email' }),
  };
  const actions = new WorkflowConnectorsActions(
    prisma as never,
    email as never,
    messaging as never,
    moduleRef as never,
    templates as never,
  );
  return { actions, prisma, base, email, messaging, oneShot, moduleRef, templates, pdfRender, s3 };
}

function ctx(map: Record<string, unknown>, permissions: string[] = []): WorkflowActionContext {
  return {
    instance: {
      id: 70,
      store_id: STORE_ID,
      organization_id: ORG_ID,
      definition_id: 31,
      title: 'Solicitud 70',
    } as WorkflowInstanceRow,
    map,
    actingUserId: 9,
    permissions,
    asPublisher: (fn) =>
      RequestContextService.runIsolated(
        { store_id: STORE_ID, organization_id: ORG_ID, user_id: 9, is_super_admin: false, is_owner: false, permissions: [] },
        fn,
      ),
  };
}

describe('WorkflowConnectorsActions', () => {
  describe('vendix.email.send_template', () => {
    const run = (
      k: ReturnType<typeof build>,
      map: Record<string, unknown>,
      permissions: string[] = ['invoicing:read'],
    ) => k.actions.handlers['vendix.email.send_template']!(ctx(map, permissions));

    it('dispatches every copy with the «Flujo» inbox context, the customer resolved by address (QUI-1198, r2 H2)', async () => {
      const k = build({ staff: [{ email: 'equipo@tienda.co' }] });
      await run(k, { node_key: 'n_ab12', to: 'cliente@b.co, contador@b.co, equipo@tienda.co', customer_id: '4' });
      const calls = k.templates.dispatch.mock.calls.map(([request]) => request);
      expect(calls).toHaveLength(3);
      for (const call of calls) {
        expect(call.outbound_log).toEqual({
          origin: 'flow',
          origin_key: 'workflow_email',
          origin_name: 'Solicitud 70',
          business_ref: { type: 'workflow_instance', id: 70 },
          // The node's customer never owns the accountant's copy: the recorder
          // links each copy to the customer of its own address.
          customer_id: null,
          resolve_origin_name: expect.any(Function),
          exclude_recipient: expect.any(Function),
        });
        // The template still renders with the node's customer data.
        expect(call.context.customer_id).toBe(4);
      }
      // Nothing of the inbox is read before the send (r2 H3).
      expect(k.base.users.count).not.toHaveBeenCalled();
      expect(k.base.workflow_definitions.findFirst).not.toHaveBeenCalled();
      // The recorder's deferred checks: staff copy excluded, the flow name read.
      const log = calls[0].outbound_log;
      await expect(log.exclude_recipient('equipo@tienda.co')).resolves.toBe(true);
      await expect(log.exclude_recipient('Contador@B.co')).resolves.toBe(false);
      await expect(log.resolve_origin_name()).resolves.toBe('Alta de clientes');
    });

    it('resolves the workflow_node assignment of the node and dispatches its template', async () => {
      const k = build();
      const res = await run(k, { node_key: 'n_ab12', to: 'a@b.co', customer_id: '4' });
      expect(res).toEqual({ record_id: null });
      expect(k.templates.resolve).toHaveBeenCalledWith(STORE_ID, 'workflow_node', '31:n_ab12', 'email');
      expect(k.templates.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: STORE_ID,
          channel: 'email',
          templateId: 12,
          recipient: { email: 'a@b.co', customer_id: 4 },
        }),
      );
      expect(k.email.sendEmail).not.toHaveBeenCalled();
    });

    it('passes the booking and the order of the trigger so booking.* and order.* get real data', async () => {
      const k = build();
      await run(k, { node_key: 'n_ab12', to: 'a@b.co', customer_id: '4', order_id: '40', booking_id: '77' });
      expect(k.templates.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: STORE_ID,
          context: { customer_id: 4, order_id: 40, booking_id: 77 },
        }),
      );
    });

    it('attaches the PDF of attach_invoice_id, read scoped as the publisher', async () => {
      const k = build();
      await run(k, { node_key: 'n_ab12', to: 'a@b.co', attach_invoice_id: '88' });
      expect(k.prisma.invoices.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 88 } }),
      );
      expect(k.pdfRender.renderBuffer).toHaveBeenCalledWith(STORE_ID, 88);
      expect(k.templates.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          attachments: [
            {
              filename: 'Factura-SETT1.pdf',
              content: Buffer.from('%PDF-fresh'),
              contentType: 'application/pdf',
            },
          ],
        }),
      );
    });

    it('falls back to the PDF stored in S3 when the fresh render fails', async () => {
      const k = build();
      k.pdfRender.renderBuffer.mockRejectedValue(new Error('render down'));
      await run(k, { node_key: 'n_ab12', to: 'a@b.co', attach_invoice_id: '88' });
      expect(k.s3.downloadFile).toHaveBeenCalledWith('invoices/88.pdf');
      expect(k.templates.dispatch.mock.calls[0][0].attachments[0].content).toEqual(
        Buffer.from('%PDF-stored'),
      );
    });

    it('sends no attachment when attach_invoice_id is absent', async () => {
      const k = build();
      await run(k, { node_key: 'n_ab12', to: 'a@b.co' });
      expect(k.prisma.invoices.findFirst).not.toHaveBeenCalled();
      expect(k.templates.dispatch.mock.calls[0][0]).not.toHaveProperty('attachments');
    });

    it('review r1 H1: a publisher without invoicing:read cannot attach the invoice and nothing is sent', async () => {
      const k = build();
      const done = run(k, { node_key: 'n_ab12', to: 'a@b.co', attach_invoice_id: '88' }, ['store:workflows:manage']);
      await expect(done).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(done).rejects.toThrow('invoicing:read');
      expect(k.prisma.invoices.findFirst).not.toHaveBeenCalled();
      expect(k.pdfRender.renderBuffer).not.toHaveBeenCalled();
      expect(k.templates.dispatch).not.toHaveBeenCalled();
    });

    it('review r1 H1: without invoicing:read the email without attachment still goes out', async () => {
      const k = build();
      await run(k, { node_key: 'n_ab12', to: 'a@b.co' }, ['store:workflows:manage']);
      expect(k.templates.dispatch).toHaveBeenCalledTimes(1);
    });

    it('rejects an invoice that is not of the store and sends nothing', async () => {
      const k = build({ invoice: null });
      await expect(
        run(k, { node_key: 'n_ab12', to: 'a@b.co', attach_invoice_id: '999' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(k.templates.dispatch).not.toHaveBeenCalled();
    });

    it('switch off (no active assignment) sends nothing and succeeds', async () => {
      const k = build();
      k.templates.resolve.mockResolvedValue(null);
      await expect(run(k, { node_key: 'n_ab12', to: 'a@b.co' })).resolves.toEqual({ record_id: null });
      expect(k.templates.dispatch).not.toHaveBeenCalled();
      expect(k.email.sendEmail).not.toHaveBeenCalled();
    });

    it('a node without node_key is a permanent input error', async () => {
      const k = build();
      await expect(run(k, { to: 'a@b.co' })).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(k.templates.dispatch).not.toHaveBeenCalled();
    });

    it('a missing or inactive template is a permanent input error', async () => {
      for (const reason of ['template_not_found', 'template_inactive']) {
        const k = build();
        k.templates.dispatch.mockResolvedValue({ sent: false, channel: 'email', reason });
        await expect(run(k, { node_key: 'n_ab12', to: 'a@b.co' })).rejects.toBeInstanceOf(
          WorkflowActionInputError,
        );
      }
    });

    it('a provider failure is a plain error so the engine retries', async () => {
      const k = build();
      k.templates.dispatch.mockResolvedValue({ sent: false, channel: 'email', reason: 'SES down' });
      const err = await run(k, { node_key: 'n_ab12', to: 'a@b.co' }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(WorkflowActionInputError);
    });
  });

  describe('vendix.email.send', () => {
    const run = (k: ReturnType<typeof build>, map: Record<string, unknown>) =>
      k.actions.handlers['vendix.email.send']!(ctx(map));

    it('sends the branded, HTML-escaped message to every recipient and returns no record id', async () => {
      const k = build();
      const res = await run(k, {
        to: 'a@b.co, c@d.co',
        subject: 'Hola\nmundo',
        body: 'Línea 1\nLínea 2 <script>alert(1)</script>\n\nOtro "párrafo" & más',
      });
      expect(res).toEqual({ record_id: null });
      expect(k.email.sendEmail).toHaveBeenCalledTimes(2);
      const [to, subject, html, text] = k.email.sendEmail.mock.calls[0];
      expect(to).toBe('a@b.co');
      expect(subject).toBe('Hola mundo');
      expect(html).toContain('Tienda &lt;Uno&gt;');
      expect(html).toContain('Línea 1<br>Línea 2 &lt;script&gt;alert(1)&lt;/script&gt;');
      expect(html).toContain('Otro &quot;párrafo&quot; &amp; más');
      expect(html).not.toContain('<script>');
      expect(text).toContain('<script>'); // plain text part stays literal
    });

    const FLOW_LOG = {
      store_id: STORE_ID,
      origin: 'flow',
      origin_key: 'workflow_email',
      origin_name: 'Solicitud 70',
      business_ref: { type: 'workflow_instance', id: 70 },
      customer_id: null,
      resolve_origin_name: expect.any(Function),
      exclude_recipient: expect.any(Function),
    };

    it('sends every copy with the «Flujo» context; the store staff is left out by the recorder after the send (QUI-1198, r2 H3)', async () => {
      const k = build({ staff: [{ email: 'equipo@tienda.co' }] });
      await run(k, { to: 'cliente@b.co, Equipo@Tienda.co', subject: 's', body: 'b' });
      // Nothing of the inbox is read before the send.
      expect(k.base.users.count).not.toHaveBeenCalled();
      expect(k.base.workflow_definitions.findFirst).not.toHaveBeenCalled();
      const [customerCall, staffCall] = k.email.sendEmail.mock.calls;
      expect(customerCall[0]).toBe('cliente@b.co');
      expect(customerCall[5]).toEqual({ outbound_log: FLOW_LOG });
      expect(staffCall[5]).toEqual({ outbound_log: FLOW_LOG });
      // The send itself is the same as before: same subject, html and text.
      expect(staffCall.slice(1, 4)).toEqual(customerCall.slice(1, 4));
      const log = customerCall[5].outbound_log;
      await expect(log.exclude_recipient('equipo@tienda.co')).resolves.toBe(true);
      await expect(log.exclude_recipient('cliente@b.co')).resolves.toBe(false);
      expect(k.base.users.count).toHaveBeenCalledWith({
        where: expect.objectContaining({ organization_id: ORG_ID, email: 'cliente@b.co' }),
      });
      // r7 H7: the organization mailbox and a Vendix reception mailbox are internal too.
      await expect(log.exclude_recipient('INFO@tienda.co')).resolves.toBe(true);
      await expect(
        log.exclude_recipient('flujos-0123456789abcdef0123456789abcdef@recepcion.vendix.online'),
      ).resolves.toBe(true);
      // r3 H10: a suspended or inactive employee is still staff, never a customer.
      expect(k.base.users.count.mock.calls[0][0].where).not.toHaveProperty('state');
    });

    it('a failed staff lookup or flow name read never touches the send; the recorder handles them (QUI-1198)', async () => {
      const k = build();
      k.base.users.count.mockRejectedValue(new Error('db down'));
      k.base.workflow_definitions.findFirst.mockRejectedValue(new Error('db down'));
      await expect(run(k, { to: 'cliente@b.co', subject: 's', body: 'b' })).resolves.toEqual({
        record_id: null,
      });
      expect(k.email.sendEmail).toHaveBeenCalledTimes(1);
      const log = k.email.sendEmail.mock.calls[0][5].outbound_log;
      // The recorder treats a rejected check as internal and keeps the title.
      await expect(log.exclude_recipient('cliente@b.co')).rejects.toThrow('db down');
      await expect(log.resolve_origin_name()).rejects.toThrow('db down');
      expect(log.origin_name).toBe('Solicitud 70');
    });

    it.each([
      ['no valid email', { to: 'not-an-email', subject: 's', body: 'b' }],
      ['more than 10 recipients', { to: Array.from({ length: 11 }, (_, n) => `u${n}@x.co`).join(','), subject: 's', body: 'b' }],
      ['subject over 200 chars', { to: 'a@b.co', subject: 'x'.repeat(201), body: 'b' }],
      ['empty body', { to: 'a@b.co', subject: 's', body: '' }],
    ])('rejects %s without sending (permanent)', async (_name, map) => {
      const k = build();
      await expect(run(k, map)).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(k.email.sendEmail).not.toHaveBeenCalled();
    });

    it('throws a retryable error when the provider fails for the only recipient', async () => {
      const k = build();
      k.email.sendEmail.mockResolvedValue({ success: false, error: 'provider down' });
      const err = await run(k, { to: 'a@b.co', subject: 's', body: 'b' }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(WorkflowActionInputError);
      expect(err.message).toContain('provider down');
    });

    it('does not retry (would duplicate) when only some recipients failed', async () => {
      const k = build();
      k.email.sendEmail
        .mockResolvedValueOnce({ success: true })
        .mockResolvedValueOnce({ success: false, error: 'bounce' });
      const err = await run(k, { to: 'a@b.co,c@d.co', subject: 's', body: 'b' }).catch((e) => e);
      expect(err).toBeInstanceOf(WorkflowActionInputError);
      expect(err.message).toContain('c@d.co');
    });
  });

  describe('vendix.whatsapp.send_template', () => {
    const run = (k: ReturnType<typeof build>, map: Record<string, unknown>) =>
      k.actions.handlers['vendix.whatsapp.send_template']!(ctx(map));

    it('is a successful no-op when the node has no enabled assignment', async () => {
      const k = build({ assignment: null });
      expect(await run(k, { node_key: 'n_ab12', customer_id: '4' })).toEqual({ record_id: null });
      // Same identity as the QUI-1131 email node: `<definition_id>:<node_key>`.
      expect(k.templates.resolve).toHaveBeenCalledWith(STORE_ID, 'workflow_node', '31:n_ab12', 'whatsapp');
      expect(k.templates.dispatch).not.toHaveBeenCalled();
    });

    it('dispatches the assigned template with the store and integer ids', async () => {
      const k = build();
      expect(
        await run(k, { node_key: 'n_ab12', to: '+57 300 123 4567', customer_id: '4', order_id: '40' }),
      ).toEqual({ record_id: null });
      expect(k.templates.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          storeId: STORE_ID,
          channel: 'whatsapp',
          templateId: 12,
          recipient: { customer_id: 4, phone: '+573001234567' },
          context: { customer_id: 4, order_id: 40, booking_id: null, lodging_reservation_id: null, product_id: null },
          source: 'workflow:70:n_ab12',
        }),
      );
    });

    it('QUI-1132 · passes the booking and hotel stay of the trigger, like the email node, so booking.* and stay.* fill', async () => {
      const k = build();
      await run(k, { node_key: 'n_ab12', customer_id: '4', booking_id: '9', lodging_reservation_id: '3', product_id: '15' });
      expect(k.templates.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          recipient: { customer_id: 4, phone: null },
          context: { customer_id: 4, order_id: null, booking_id: 9, lodging_reservation_id: 3, product_id: 15 },
        }),
      );
    });

    it('fails permanently, without sending, when the node has no node_key', async () => {
      const k = build();
      const err = await run(k, { customer_id: '4' }).catch((e) => e);
      expect(err).toBeInstanceOf(WorkflowActionInputError);
      expect(k.templates.resolve).not.toHaveBeenCalled();
      expect(k.templates.dispatch).not.toHaveBeenCalled();
    });

    it('fails the action, retryable, when the send fails for a transient reason', async () => {
      const k = build({ dispatch: { sent: false, channel: 'whatsapp', reason: 'media_unavailable' } });
      const err = await run(k, { node_key: 'n_ab12', customer_id: '4' }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(WorkflowActionInputError);
      expect(err.message).toContain('media_unavailable');
    });

    it('fails permanently when retrying cannot help (no phone, template not sendable)', async () => {
      for (const reason of ['no_address', 'template_not_sendable', 'template_not_found']) {
        const k = build({ dispatch: { sent: false, channel: 'whatsapp', reason } });
        const err = await run(k, { node_key: 'n_ab12', customer_id: '4' }).catch((e) => e);
        expect(err).toBeInstanceOf(WorkflowActionInputError);
      }
    });

    it('goes on without sending when the customer opted out or it was already sent', async () => {
      for (const reason of ['opted_out', 'no_marketing_consent', 'duplicate']) {
        const k = build({ dispatch: { sent: false, channel: 'whatsapp', reason } });
        expect(await run(k, { node_key: 'n_ab12', customer_id: '4' })).toEqual({ record_id: null });
      }
    });

    it('rejects a non numeric id permanently', async () => {
      const k = build();
      const err = await run(k, { node_key: 'n_ab12', order_id: 'abc' }).catch((e) => e);
      expect(err).toBeInstanceOf(WorkflowActionInputError);
      expect(k.templates.dispatch).not.toHaveBeenCalled();
    });
  });

  describe('vendix.whatsapp.send', () => {
    const run = (k: ReturnType<typeof build>, map: Record<string, unknown>) =>
      k.actions.handlers['vendix.whatsapp.send']!(ctx(map));
    const good = { to: '+57 300 123 4567', template: 'pedido_listo', params: 'Ana | Pedido 12' };

    it('sends the template through the store channel with parsed params and default language', async () => {
      const k = build();
      expect(await run(k, good)).toEqual({ record_id: null });
      const input = k.messaging.sendTemplate.mock.calls[0][0];
      expect(input).toMatchObject({
        store_id: STORE_ID,
        to: '+573001234567',
        template: { name: 'pedido_listo', language: 'es', variables: ['Ana', 'Pedido 12'] },
      });
      expect(input.idempotency_key).toMatch(/^wf-70-[0-9a-f]{16}$/);
    });

    it('fails permanently when the store has no connected WhatsApp channel', async () => {
      const k = build({ channel: null });
      const err = await run(k, good).catch((e) => e);
      expect(err).toBeInstanceOf(WorkflowActionInputError);
      expect(err.message).toBe('La tienda no tiene un canal de WhatsApp conectado.');
      expect(k.messaging.sendTemplate).not.toHaveBeenCalled();
    });

    it.each(['AUTH', 'OPTED_OUT'])('provider code %s is permanent', async (code) => {
      const k = build();
      k.messaging.sendTemplate.mockResolvedValue({ status: 'failed', error_code: code, error_message: 'x', retryable: true });
      await expect(run(k, good)).rejects.toBeInstanceOf(WorkflowActionInputError);
    });

    it.each(['RATE_LIMITED', 'TIMEOUT', 'PROVIDER_ERROR'])('provider code %s is retryable', async (code) => {
      const k = build();
      k.messaging.sendTemplate.mockResolvedValue({ status: 'failed', error_code: code, error_message: 'x', retryable: true });
      const err = await run(k, good).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(WorkflowActionInputError);
    });

    it.each([
      ['bad phone', { ...good, to: '123' }],
      ['bad template name', { ...good, template: 'Pedido Listo!' }],
      ['empty param', { ...good, params: 'a||b' }],
    ])('rejects %s before touching the channel', async (_n, map) => {
      const k = build();
      await expect(run(k, map)).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(k.messaging.sendTemplate).not.toHaveBeenCalled();
    });
  });

  describe('vendix.invoice.emit_order', () => {
    const run = (k: ReturnType<typeof build>, map: Record<string, unknown>) =>
      k.actions.handlers['vendix.invoice.emit_order']!(ctx(map));

    it('emits through the Vendix service as the publisher and returns the invoice id', async () => {
      const k = build();
      let seenStore: number | undefined;
      k.oneShot.emitOrder.mockImplementation(async () => {
        seenStore = RequestContextService.getContext()?.store_id;
        return { state: 'issued', invoice_id: 88, message: null };
      });
      expect(await run(k, { order_id: '40' })).toEqual({ record_id: 88 });
      expect(k.oneShot.emitOrder).toHaveBeenCalledWith(40);
      expect(seenStore).toBe(STORE_ID);
    });

    it('a foreign order is permanent "not found" and nothing is emitted', async () => {
      const k = build({ order: null });
      const err = await run(k, { order_id: '999' }).catch((e) => e);
      expect(err).toBeInstanceOf(WorkflowActionInputError);
      expect(err.message).toBe('La venta no existe en esta tienda.');
      expect(k.oneShot.emitOrder).not.toHaveBeenCalled();
    });

    it('a failed emission is permanent and carries the reason', async () => {
      const k = build();
      k.oneShot.emitOrder.mockResolvedValue({ state: 'failed', invoice_id: null, message: 'Falta el NIT del cliente' });
      const err = await run(k, { order_id: '40' }).catch((e) => e);
      expect(err).toBeInstanceOf(WorkflowActionInputError);
      expect(err.message).toBe('Falta el NIT del cliente');
    });

    it('a pending emission still returns the invoice id', async () => {
      const k = build();
      k.oneShot.emitOrder.mockResolvedValue({ state: 'pending', invoice_id: 91, message: null });
      expect(await run(k, { order_id: '40' })).toEqual({ record_id: 91 });
    });

    it('a service error (e.g. 5xx) propagates so the dispatcher can retry', async () => {
      const k = build();
      k.oneShot.emitOrder.mockRejectedValue(new Error('db down'));
      await expect(run(k, { order_id: '40' })).rejects.toThrow('db down');
    });
  });
});

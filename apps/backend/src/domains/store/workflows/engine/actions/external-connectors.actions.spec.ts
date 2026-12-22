jest.mock('../../../payment-links/payment-links.service', () => ({ PaymentLinksService: class {} }));

import { BadRequestException } from '@nestjs/common';
import { WorkflowInstanceRow, WorkflowUnconfirmedEffectError } from '../workflow-engine.types';
import { HttpCallError } from './http.actions';
import { WorkflowExternalConnectorActions } from './external-connectors.actions';
import { WorkflowActionContext, WorkflowActionInputError } from './workflow-action.types';

const instance = {
  id: 42,
  store_id: 3,
  organization_id: 2,
  definition_id: 8,
  title: 'Pedido de Ana',
  reference: 'SOL-0042',
  data: {},
} as unknown as WorkflowInstanceRow;

function build() {
  const client = {
    telegramSend: jest.fn().mockResolvedValue({ message_id: 5 }),
    sheetsAppendRow: jest.fn().mockResolvedValue({ row: 8 }),
    emailApiSend: jest.fn().mockResolvedValue({ id: 'em_1' }),
    smtpSend: jest.fn().mockResolvedValue({ message_id: '<m@x>' }),
  };
  const paymentLinks = {
    linkStatus: jest.fn().mockResolvedValue({ status: 'paid', paid: true, amount: 1200, transaction_id: 'tx-7' }),
    transactionStatus: jest.fn().mockResolvedValue({ status: 'pending', paid: false, amount: 50, transaction_id: 'tx-1' }),
  };
  const prisma = {
    withoutScope: () => ({ stores: { findFirst: jest.fn().mockResolvedValue({ name: 'Mi Tienda' }) } }),
  };
  const asPublisher = jest.fn((fn: () => Promise<unknown>) => fn());
  const actions = new WorkflowExternalConnectorActions(prisma as never, client as never, paymentLinks as never);
  const run = (action: string, map: Record<string, unknown>, extra: Partial<WorkflowActionContext> = {}) =>
    actions.handlers[action as keyof typeof actions.handlers]!({
      instance,
      map,
      actingUserId: 1,
      permissions: [],
      asPublisher,
      ...extra,
    } as WorkflowActionContext);
  return { client, paymentLinks, run, asPublisher };
}

/** QUI-1279: the inbox context every email of a flow carries. */
const FLOW_LOG = {
  outbound_log: expect.objectContaining({
    store_id: 3,
    origin: 'flow',
    origin_key: 'workflow_email',
    business_ref: { type: 'workflow_instance', id: 42 },
  }),
};

describe('External connector actions (QUI-1225 F6)', () => {
  describe('vendix.wompi.payment_status', () => {
    it('reads a link as the publisher and saves status, paid, amount and transaction into fields', async () => {
      const k = build();
      const res = await k.run(
        'vendix.wompi.payment_status',
        { payment_link_id: '9' },
        { output: { estado: 'status', pagado: 'paid', valor: 'amount', tx: 'transaction_id' } },
      );
      expect(k.asPublisher).toHaveBeenCalled();
      expect(k.paymentLinks.linkStatus).toHaveBeenCalledWith(9);
      expect(res).toEqual({
        record_id: 9,
        fields: { estado: 'paid', pagado: true, valor: 1200, tx: 'tx-7' },
        data: { status: 'paid', paid: true, amount: 1200, transaction_id: 'tx-7' },
      });
    });

    it('reads a Wompi transaction by id', async () => {
      const k = build();
      await k.run('vendix.wompi.payment_status', { transaction_id: ' tx-1 ' });
      expect(k.paymentLinks.transactionStatus).toHaveBeenCalledWith('tx-1');
    });

    it('needs exactly one of link or transaction, and a clean transaction id', async () => {
      const k = build();
      await expect(k.run('vendix.wompi.payment_status', {})).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(
        k.run('vendix.wompi.payment_status', { payment_link_id: '9', transaction_id: 'tx-1' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      await expect(
        k.run('vendix.wompi.payment_status', { transaction_id: '../x' }),
      ).rejects.toBeInstanceOf(WorkflowActionInputError);
      expect(k.paymentLinks.transactionStatus).not.toHaveBeenCalled();
    });

    it('not configured or not found is a permanent error with its message', async () => {
      const k = build();
      k.paymentLinks.linkStatus.mockRejectedValue(new BadRequestException('Link de pago no encontrado'));
      await expect(k.run('vendix.wompi.payment_status', { payment_link_id: '9' })).rejects.toEqual(
        new WorkflowActionInputError('Link de pago no encontrado'),
      );
    });
  });

  it('Telegram: passes chat, text and credential; a temporary failure is retried, a refusal is not', async () => {
    const k = build();
    expect(
      await k.run('vendix.telegram.send_message', { chat_id: '-100', text: 'Venta nueva', credential: 'TELEGRAM_BOT' }),
    ).toEqual({ record_id: null, data: { message_id: 5 } });
    expect(k.client.telegramSend).toHaveBeenCalledWith(3, 'TELEGRAM_BOT', '-100', 'Venta nueva');

    k.client.telegramSend.mockRejectedValueOnce(new HttpCallError('network', 'Telegram respondió con error 502.', true));
    const retry = await k.run('vendix.telegram.send_message', { chat_id: '-100', text: 'x' }).catch((e) => e);
    expect(retry).toBeInstanceOf(Error);
    expect(retry).not.toBeInstanceOf(WorkflowActionInputError);

    k.client.telegramSend.mockRejectedValueOnce(new HttpCallError('invalid', 'chat not found', false));
    await expect(k.run('vendix.telegram.send_message', { chat_id: '-100', text: 'x' })).rejects.toBeInstanceOf(
      WorkflowActionInputError,
    );
  });

  it('an effect the service could not confirm is never retried (release review P1-3)', async () => {
    const k = build();
    k.client.telegramSend.mockRejectedValueOnce(new HttpCallError('timeout', 'no se pudo confirmar', false, true));
    await expect(k.run('vendix.telegram.send_message', { chat_id: '-100', text: 'x' })).rejects.toBeInstanceOf(
      WorkflowUnconfirmedEffectError,
    );
  });

  it('Google Sheets: one line per cell, a trailing line break is not an empty cell', async () => {
    const k = build();
    await k.run('vendix.google_sheets.append_row', { values: '2026-12-14\r\nV-100\n\n50000\n', sheet: ' Ventas ' });
    expect(k.client.sheetsAppendRow).toHaveBeenCalledWith(3, undefined, ['2026-12-14', 'V-100', '', '50000'], 'Ventas');
  });

  it('Resend/SendGrid: builds the store layout HTML and uses the outbox id as idempotency key', async () => {
    const k = build();
    await k.run(
      'vendix.email_api.send',
      { provider: 'resend', from: 'ventas@tienda.co', to: 'ana@correo.co', subject: 'Hola', body: 'Tu pedido salió' },
      { outboxId: 77 },
    );
    const [store, provider, credential, email, key, options] = k.client.emailApiSend.mock.calls[0];
    expect([store, provider, credential, key]).toEqual([3, 'resend', undefined, 'wf-77']);
    expect(email).toMatchObject({ from: 'ventas@tienda.co', to: 'ana@correo.co', subject: 'Hola', text: 'Tu pedido salió' });
    expect(email.html).toContain('Mi Tienda');
    expect(options).toEqual(FLOW_LOG);
    await expect(
      k.run('vendix.email_api.send', { provider: 'mailchimp', from: 'a@b.co', to: 'c@d.co', subject: 's', body: 'b' }),
    ).rejects.toBeInstanceOf(WorkflowActionInputError);
    await expect(
      k.run('vendix.email_api.send', { provider: 'resend', from: 'a@b.co', to: 'c@d.co', subject: 'a\nBcc: x', body: 'b' }),
    ).rejects.toBeInstanceOf(WorkflowActionInputError);
  });

  it('SMTP: credential and user are required; the port is passed on', async () => {
    const k = build();
    await k.run('vendix.smtp.send', {
      credential: 'SMTP_PASS',
      smtp_user: 'ventas@tienda.co',
      smtp_port: '465',
      to: 'ana@correo.co',
      subject: 'Hola',
      body: 'Texto',
    });
    expect(k.client.smtpSend).toHaveBeenCalledWith(
      3,
      'SMTP_PASS',
      'ventas@tienda.co',
      465,
      expect.objectContaining({ from: '', to: 'ana@correo.co' }),
      FLOW_LOG,
    );
    await expect(
      k.run('vendix.smtp.send', { smtp_user: 'u', to: 'a@b.co', subject: 's', body: 'b' }),
    ).rejects.toBeInstanceOf(WorkflowActionInputError);
  });
});

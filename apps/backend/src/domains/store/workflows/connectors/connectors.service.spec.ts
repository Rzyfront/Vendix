jest.mock('../../../../messaging/messaging.service', () => ({ MessagingService: class {} }));
jest.mock('../../../../email/email.service', () => ({ EmailService: class {} }));
jest.mock('../../payment-links/payment-links.service', () => ({ PaymentLinksService: class {} }));

import { RequestContextService } from '@common/context/request-context.service';
import { WORKFLOW_CONNECTOR_CATALOG } from '@common/workflows/contract';
import { VendixHttpException } from '@common/errors';
import { WorkflowConnectorsService } from './connectors.service';
import { HttpCallError } from '../engine/actions/http.actions';

const SENDER = ['store:workflows:manage', 'store:crm_campaigns:send'];
const inStore = <T>(store_id: number, fn: () => Promise<T>, permissions: string[] = SENDER) =>
  RequestContextService.runIsolated(
    { store_id, organization_id: 1, user_id: 7, is_super_admin: false, is_owner: false, permissions },
    fn,
  );

interface World {
  secrets?: number;
  hooks?: number;
  mailboxes?: number;
  channel?: { id: number; display_phone_number: string | null } | null;
  dian?: Record<string, unknown> | null;
  resolution?: Record<string, unknown> | null;
  fiscalScope?: string;
  userEmail?: string | null;
  /** QUI-1225 (F6): API key names per allowed host. */
  apiKeys?: Record<string, string[]>;
  wompi?: boolean;
  /** The environment receives email (default yes). */
  reception?: boolean;
}

function build(world: World = {}) {
  const wheres: Record<string, unknown[]> = { channel: [], dian: [] };
  const scoped = {
    workflow_secrets: { count: jest.fn().mockResolvedValue(world.secrets ?? 0) },
    workflow_inbound_hooks: { count: jest.fn().mockResolvedValue(world.hooks ?? 0) },
    workflow_mailboxes: {
      count: jest.fn().mockResolvedValue(world.mailboxes ?? 0),
      findFirst: jest.fn().mockResolvedValue(world.mailboxes ? { domain: 'in.vendix.test' } : null),
    },
  };
  const global = {
    social_channels: {
      findFirst: jest.fn(async (args: unknown) => {
        wheres.channel.push(args);
        return world.channel ?? null;
      }),
    },
    organizations: {
      findUnique: jest.fn().mockResolvedValue({ fiscal_scope: world.fiscalScope ?? 'STORE' }),
    },
    dian_configurations: {
      findFirst: jest.fn(async (args: unknown) => {
        wheres.dian.push(args);
        return world.dian ?? null;
      }),
    },
    invoice_resolutions: { findFirst: jest.fn().mockResolvedValue(world.resolution ?? null) },
    users: { findFirst: jest.fn().mockResolvedValue(world.userEmail === null ? null : { email: world.userEmail ?? 'admin@tienda.co' }) },
    stores: { findFirst: jest.fn().mockResolvedValue({ name: 'Mi Tienda' }) },
  };
  const prisma = { ...scoped, withoutScope: () => global };
  const email = {
    isConfigured: jest.fn().mockReturnValue(true),
    getProviderName: jest.fn().mockReturnValue('ses'),
    sendEmail: jest.fn().mockResolvedValue({ success: true }),
  };
  const messaging = {
    isDryRun: jest.fn().mockReturnValue(false),
    sendTemplate: jest.fn().mockResolvedValue({ status: 'sent', provider: 'meta_cloud', retryable: false }),
  };
  const secrets = {
    apiKeyNamesForHost: jest.fn(async (_store: number, host: string) => world.apiKeys?.[host] ?? []),
  };
  const external = {
    telegramCheck: jest.fn().mockResolvedValue('@tienda_bot'),
    sheetsCheck: jest.fn().mockResolvedValue('Ventas 2026'),
    emailApiCheck: jest.fn().mockResolvedValue('Resend aceptó la credencial "RESEND" (solo envío).'),
    smtpCheck: jest.fn().mockResolvedValue('El servidor SMTP smtp.tienda.co aceptó el usuario ventas@tienda.co.'),
    alegraCheck: jest.fn().mockResolvedValue('Alegra aceptó la credencial "ALEGRA" de la empresa «Mi Tienda».'),
    enviaCheck: jest.fn().mockResolvedValue('Envía aceptó la credencial "ENVIA".'),
    mercadoPagoCheck: jest.fn().mockResolvedValue('Mercado Pago aceptó la credencial "MP".'),
  };
  const paymentLinks = {
    isConfigured: jest.fn().mockResolvedValue(world.wompi ?? false),
    checkConnection: jest.fn().mockResolvedValue({
      environment: 'sandbox',
      checks: [
        { key: 'public_key', ok: true, message: 'Wompi reconoce la llave pública.' },
        { key: 'private_key', ok: true, message: 'Wompi acepta la llave privada.' },
      ],
    }),
  };
  const env: Record<string, string> =
    world.reception === false
      ? {}
      : {
          EMAIL_RECEPTION_SNS_TOPIC_ARN: 'arn:aws:sns:us-east-1:123456789012:email-reception',
          EMAIL_RECEPTION_RAW_BUCKET: 'vendix-email-raw',
          EMAIL_RECEPTION_SQS_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123456789012/email-reception',
        };
  const config = { get: (key: string, fallback?: string) => env[key] ?? fallback };
  const service = new WorkflowConnectorsService(
    prisma as never,
    email as never,
    messaging as never,
    secrets as never,
    external as never,
    paymentLinks as never,
    config as never,
  );
  return { service, prisma, global, email, messaging, wheres, secrets, external, paymentLinks };
}

const futureDate = new Date(Date.now() + 90 * 86_400_000);
const readyDian = {
  accounting_entity_id: 4,
  enablement_status: 'enabled',
  environment: 'production',
  certificate_s3_key: 'certs/x.p12',
  certificate_kms_key_id: null,
  certificate_expiry: futureDate,
};
const goodResolution = { id: 1, current_number: 10, range_to: 1000 };

describe('WorkflowConnectorsService.list', () => {
  it('returns one card per catalog connector with its action schema and triggers', async () => {
    const { service } = build();
    const list = await inStore(1, () => service.list());
    expect(list.map((c) => c.key)).toEqual(Object.keys(WORKFLOW_CONNECTOR_CATALOG));
    const email = list.find((c) => c.key === 'email_out')!;
    expect(email.actions[0]).toMatchObject({
      name: 'vendix.email.send',
      permission: 'store:workflows:manage',
    });
    expect(email.actions[0].inputs.map((i) => i.key)).toEqual(['to', 'subject', 'body', 'advertising']);
    // QUI-1495: only «¿Es publicidad?» may stay empty.
    expect(email.actions[0].inputs.filter((i) => !i.required).map((i) => i.key)).toEqual(['advertising']);
    expect(list.find((c) => c.key === 'email_in')!.triggers).toEqual(['email']);
    expect(list.filter((c) => c.testable).map((c) => c.key).sort()).toEqual([
      'alegra',
      'dian',
      'email_api',
      'email_out',
      'envia',
      'google_sheets',
      'mercadopago',
      'smtp',
      'telegram',
      'whatsapp',
      'wompi',
    ]);
  });

  it('reports a connected store from its own rows', async () => {
    const { service } = build({
      secrets: 2,
      hooks: 3,
      mailboxes: 1,
      channel: { id: 1, display_phone_number: '+57 300 111 2222' },
      dian: readyDian,
      resolution: goodResolution,
    });
    const status = Object.fromEntries(
      (await inStore(1, () => service.list())).map((c) => [c.key, c.status]),
    );
    expect(status.http).toMatchObject({ state: 'connected', details: { secrets: 2 } });
    expect(status.inbound_webhook).toMatchObject({ state: 'connected', details: { flows: 3 } });
    expect(status.email_out.state).toBe('available');
    expect(status.email_in).toMatchObject({ state: 'connected', details: { mailboxes: 1, domain: 'in.vendix.test' } });
    expect(status.whatsapp).toMatchObject({ state: 'connected', details: { phone: '+57 300 111 2222' } });
    expect(status.dian).toMatchObject({ state: 'connected', missing: null });
  });

  it('incoming email is not connected without reception, even with saved mailboxes', async () => {
    const { service } = build({ mailboxes: 1, reception: false });
    const list = await inStore(1, () => service.list());
    expect(list.find((c) => c.key === 'email_in')!.status).toMatchObject({
      state: 'not_connected',
      details: { mailboxes: 0, domain: null },
    });
  });

  it('reports what is missing for an empty store', async () => {
    const { service } = build();
    const status = Object.fromEntries(
      (await inStore(1, () => service.list())).map((c) => [c.key, c.status]),
    );
    expect(status.http.state).toBe('available');
    expect(status.inbound_webhook.state).toBe('not_connected');
    expect(status.email_in.state).toBe('not_connected');
    expect(status.whatsapp).toMatchObject({ state: 'not_connected', missing: expect.any(String) });
    expect(status.dian.missing).toContain('configuración de facturación electrónica');
  });

  it('reads WhatsApp and DIAN of the requesting store only (isolation)', async () => {
    const a = build({ channel: { id: 1, display_phone_number: null }, dian: readyDian, resolution: goodResolution });
    await inStore(11, () => a.service.list());
    expect(a.wheres.channel[0]).toMatchObject({ where: { store_id: 11, channel_type: 'whatsapp', provider: 'meta_cloud', status: 'connected' } });
    expect(a.wheres.dian[0]).toMatchObject({ where: { store_id: 11, configuration_type: 'invoicing' } });
    const b = build();
    await inStore(22, () => b.service.list());
    expect(b.wheres.channel[0]).toMatchObject({ where: { store_id: 22 } });
    expect(b.wheres.dian[0]).toMatchObject({ where: { store_id: 22 } });
  });

  it('uses the organization configuration when the fiscal scope is ORGANIZATION', async () => {
    const k = build({ fiscalScope: 'ORGANIZATION', dian: readyDian, resolution: goodResolution });
    await inStore(11, () => k.service.list());
    expect(k.wheres.dian[0]).toMatchObject({ where: { organization_id: 1, store_id: null } });
  });

  it('DIAN is not connected with an expired certificate or no resolution', async () => {
    const expired = build({
      dian: { ...readyDian, certificate_expiry: new Date(Date.now() - 86_400_000) },
      resolution: goodResolution,
    });
    const s1 = (await inStore(1, () => expired.service.list())).find((c) => c.key === 'dian')!.status;
    expect(s1.state).toBe('not_connected');
    expect(s1.missing).toContain('vencido');
    const noRes = build({ dian: readyDian, resolution: null });
    const s2 = (await inStore(1, () => noRes.service.list())).find((c) => c.key === 'dian')!.status;
    expect(s2.missing).toContain('resolución');
  });

  it('email_out is not connected when the platform has no provider', async () => {
    const k = build();
    k.email.isConfigured.mockReturnValue(false);
    const s = (await inStore(1, () => k.service.list())).find((c) => c.key === 'email_out')!.status;
    expect(s.state).toBe('not_connected');
  });
});

describe('WorkflowConnectorsService.test', () => {
  it('email_out sends a real email to the requesting user and reports the outcome', async () => {
    const k = build({ userEmail: 'admin@tienda.co' });
    const res = await inStore(1, () => k.service.test('email_out'));
    expect(k.email.sendEmail).toHaveBeenCalledTimes(1);
    expect(k.email.sendEmail.mock.calls[0][0]).toBe('admin@tienda.co');
    expect(res).toMatchObject({ ok: true, simulated: false });
    expect(res.message).toContain('admin@tienda.co');
  });

  it('email_out returns the provider error instead of a fake success', async () => {
    const k = build();
    k.email.sendEmail.mockResolvedValue({ success: false, error: 'domain not verified' });
    const res = await inStore(1, () => k.service.test('email_out'));
    expect(res.ok).toBe(false);
    expect(res.message).toContain('domain not verified');
  });

  it('email_out says so when the server only simulates email', async () => {
    const k = build();
    k.email.getProviderName.mockReturnValue('console');
    const res = await inStore(1, () => k.service.test('email_out'));
    expect(res).toMatchObject({ ok: true, simulated: true });
  });

  it('whatsapp sends a real template through the store channel', async () => {
    const k = build({ channel: { id: 1, display_phone_number: '+57 1' } });
    const res = await inStore(9, () =>
      k.service.test('whatsapp', { to: '+57 300 123 4567', template: 'hola', params: 'Ana|12' }),
    );
    expect(k.messaging.sendTemplate.mock.calls[0][0]).toMatchObject({
      store_id: 9,
      to: '+573001234567',
      template: { name: 'hola', language: 'es', variables: ['Ana', '12'] },
    });
    expect(res).toMatchObject({ ok: true, simulated: false });
  });

  it('whatsapp without channel does not send and says why', async () => {
    const k = build({ channel: null });
    const res = await inStore(9, () => k.service.test('whatsapp', { to: '+573001234567', template: 'hola' }));
    expect(k.messaging.sendTemplate).not.toHaveBeenCalled();
    expect(res).toMatchObject({ ok: false, message: 'La tienda no tiene un canal de WhatsApp conectado.' });
  });

  it('whatsapp returns the provider error', async () => {
    const k = build({ channel: { id: 1, display_phone_number: null } });
    k.messaging.sendTemplate.mockResolvedValue({ status: 'failed', error_code: 'TEMPLATE_INVALID', error_message: 'not approved', retryable: false });
    const res = await inStore(9, () => k.service.test('whatsapp', { to: '+573001234567', template: 'hola' }));
    expect(res.ok).toBe(false);
    expect(res.message).toContain('TEMPLATE_INVALID');
  });

  it('whatsapp rejects a missing or malformed body with 422 and sends nothing', async () => {
    const k = build({ channel: { id: 1, display_phone_number: null } });
    await expect(inStore(9, () => k.service.test('whatsapp'))).rejects.toMatchObject({ status: 422 });
    await expect(inStore(9, () => k.service.test('whatsapp', { to: '12', template: 'hola' }))).rejects.toBeInstanceOf(VendixHttpException);
    expect(k.messaging.sendTemplate).not.toHaveBeenCalled();
  });

  it('whatsapp is 403 without the permission of the action and sends nothing', async () => {
    const k = build({ channel: { id: 1, display_phone_number: null } });
    await expect(
      inStore(
        9,
        () => k.service.test('whatsapp', { to: '+573001234567', template: 'hola' }),
        ['store:workflows:manage'],
      ),
    ).rejects.toMatchObject({ status: 403, errorCode: 'AUTH_PERM_001' });
    expect(k.messaging.sendTemplate).not.toHaveBeenCalled();
  });

  it('email_out is 403 without the permission of the action and sends nothing', async () => {
    const k = build();
    await expect(
      inStore(1, () => k.service.test('email_out'), ['store:workflows:design']),
    ).rejects.toMatchObject({ status: 403, errorCode: 'AUTH_PERM_001' });
    expect(k.email.sendEmail).not.toHaveBeenCalled();
  });

  it('dian checks the configuration without emitting anything', async () => {
    const k = build({ dian: { ...readyDian, enablement_status: 'testing' }, resolution: goodResolution });
    const res = await inStore(1, () => k.service.test('dian'));
    expect(res.ok).toBe(false);
    expect(res.checks!.find((c) => c.key === 'enablement')!.ok).toBe(false);
    expect(res.message).toContain('Falta:');
    const ok = build({ dian: readyDian, resolution: goodResolution });
    expect(await inStore(1, () => ok.service.test('dian'))).toMatchObject({ ok: true });
  });

  it.each(['http', 'outbound_webhook', 'inbound_webhook', 'email_in'])('%s is tested from its flow (422)', async (key) => {
    const k = build();
    await expect(inStore(1, () => k.service.test(key))).rejects.toMatchObject({
      status: 422,
      response: { message: 'Este conector se prueba desde su flujo.' },
    });
  });

  it('an unknown key is 404 (also prototype names)', async () => {
    const k = build();
    await expect(inStore(1, () => k.service.test('nope'))).rejects.toMatchObject({ status: 404 });
    await expect(inStore(1, () => k.service.test('constructor'))).rejects.toMatchObject({ status: 404 });
  });
});

describe('QUI-1225 (F6): external connectors of the first batch', () => {
  const ALL = [
    'store:workflows:manage',
    'store:payments:view',
  ];

  it('lists Wompi, Telegram, Google Sheets, Resend/SendGrid and SMTP with their actions', async () => {
    const { service } = build();
    const list = await inStore(1, () => service.list(), ALL);
    const actions = Object.fromEntries(list.map((c) => [c.key, c.actions.map((a) => a.name)]));
    expect(actions.wompi).toEqual(['vendix.payment_link.create', 'vendix.wompi.payment_status']);
    expect(actions.telegram).toEqual(['vendix.telegram.send_message']);
    expect(actions.google_sheets).toEqual(['vendix.google_sheets.append_row']);
    expect(actions.email_api).toEqual(['vendix.email_api.send']);
    expect(actions.smtp).toEqual(['vendix.smtp.send']);
  });

  it('is connected when the store has an API key for the service domain, and says what is missing otherwise', async () => {
    const connected = build({
      wompi: true,
      apiKeys: { 'api.telegram.org': ['TELEGRAM_BOT'], 'api.sendgrid.com': ['SENDGRID'] },
    });
    const on = Object.fromEntries((await inStore(1, () => connected.service.list(), ALL)).map((c) => [c.key, c.status]));
    expect(on.wompi.state).toBe('connected');
    expect(on.telegram).toMatchObject({ state: 'connected', summary: 'Credencial: TELEGRAM_BOT' });
    expect(on.email_api).toMatchObject({ state: 'connected', summary: 'Credencial: SENDGRID' });
    expect(on.google_sheets).toMatchObject({ state: 'not_connected' });
    expect(on.google_sheets.missing).toContain('script.google.com');
    expect(connected.secrets.apiKeyNamesForHost).toHaveBeenCalledWith(1, 'api.telegram.org');

    const empty = build();
    const off = Object.fromEntries((await inStore(1, () => empty.service.list(), ALL)).map((c) => [c.key, c.status]));
    expect(off.wompi).toMatchObject({ state: 'not_connected', missing: expect.stringContaining('Conectores → Pagos') });
    expect(off.telegram.missing).toContain('api.telegram.org');
    expect(off.smtp.state).toBe('available');
  });

  it('Probar checks each credential without sending anything real', async () => {
    const k = build({ wompi: true });
    expect(await inStore(1, () => k.service.test('telegram', { credential: 'TELEGRAM_BOT' }), ALL)).toMatchObject({
      ok: true,
      message: expect.stringContaining('@tienda_bot'),
    });
    expect(k.external.telegramCheck).toHaveBeenCalledWith(1, 'TELEGRAM_BOT');
    expect(await inStore(1, () => k.service.test('google_sheets'), ALL)).toMatchObject({
      ok: true,
      message: 'El Apps Script respondió desde la hoja «Ventas 2026».',
    });
    expect(k.external.sheetsCheck).toHaveBeenCalledWith(1, undefined);
    await inStore(1, () => k.service.test('email_api', { provider: 'sendgrid', credential: 'SENDGRID' }), ALL);
    expect(k.external.emailApiCheck).toHaveBeenCalledWith(1, 'sendgrid', 'SENDGRID');
    await inStore(
      1,
      () => k.service.test('smtp', { credential: 'SMTP_PASS', smtp_user: 'ventas@tienda.co', smtp_port: 465 }),
      ALL,
    );
    expect(k.external.smtpCheck).toHaveBeenCalledWith(1, 'SMTP_PASS', 'ventas@tienda.co', 465);
    expect(await inStore(1, () => k.service.test('wompi'), ALL)).toMatchObject({
      ok: true,
      message: expect.stringContaining('sandbox'),
    });
  });

  it('a refused credential is a failed test with the service reason, not an error', async () => {
    const k = build();
    k.external.telegramCheck.mockRejectedValue(
      new HttpCallError('invalid', 'Telegram rechazó la credencial "TELEGRAM_BOT" (401): Unauthorized.', false),
    );
    expect(await inStore(1, () => k.service.test('telegram'), ALL)).toEqual({
      ok: false,
      simulated: false,
      message: 'Telegram rechazó la credencial "TELEGRAM_BOT" (401): Unauthorized.',
    });
  });

  it('Wompi without configuration fails the test and never calls Wompi', async () => {
    const k = build({ wompi: false });
    expect(await inStore(1, () => k.service.test('wompi'), ALL)).toMatchObject({ ok: false });
    expect(k.paymentLinks.checkConnection).not.toHaveBeenCalled();
  });

  it('SMTP needs the credential and the user (422)', async () => {
    const k = build();
    await expect(inStore(1, () => k.service.test('smtp', { credential: 'SMTP_PASS' }), ALL)).rejects.toMatchObject({
      status: 422,
    });
    expect(k.external.smtpCheck).not.toHaveBeenCalled();
  });

  it('each test is 403 without the permission of its action', async () => {
    const k = build({ wompi: true });
    await expect(inStore(1, () => k.service.test('telegram'), ['store:workflows:design'])).rejects.toMatchObject({
      status: 403,
    });
    await expect(inStore(1, () => k.service.test('wompi'), ['store:workflows:manage'])).rejects.toMatchObject({
      status: 403,
    });
    expect(k.external.telegramCheck).not.toHaveBeenCalled();
    expect(k.paymentLinks.checkConnection).not.toHaveBeenCalled();
  });
});

describe('QUI-1225 (F6): external connectors of the second batch (Alegra, Envía, Mercado Pago)', () => {
  const ALL = ['store:workflows:manage'];

  it('lists them with their actions and their API key status', async () => {
    const k = build({ apiKeys: { 'api.alegra.com': ['ALEGRA'], 'envia.com': ['ENVIA'] } });
    const list = await inStore(1, () => k.service.list(), ALL);
    const by = Object.fromEntries(list.map((c) => [c.key, c]));
    expect(by.alegra.actions.map((a) => a.name)).toEqual([
      'vendix.alegra.create_contact',
      'vendix.alegra.create_invoice',
    ]);
    expect(by.envia.actions.map((a) => a.name)).toEqual(['vendix.envia.quote', 'vendix.envia.create_guide']);
    expect(by.mercadopago.actions.map((a) => a.name)).toEqual([
      'vendix.mercadopago.payment_link',
      'vendix.mercadopago.payment_status',
    ]);
    expect(by.alegra.status).toMatchObject({ state: 'connected', summary: 'Credencial: ALEGRA' });
    expect(by.envia.status).toMatchObject({ state: 'connected', summary: 'Credencial: ENVIA' });
    expect(by.mercadopago.status).toMatchObject({ state: 'not_connected' });
    expect(by.mercadopago.status.missing).toContain('api.mercadopago.com');
    expect([by.alegra.testable, by.envia.testable, by.mercadopago.testable]).toEqual([true, true, true]);
  });

  it('Probar checks the credential (Envía in the chosen environment)', async () => {
    const k = build();
    expect(await inStore(1, () => k.service.test('alegra', { credential: 'ALEGRA' }), ALL)).toMatchObject({
      ok: true,
      message: expect.stringContaining('Mi Tienda'),
    });
    expect(k.external.alegraCheck).toHaveBeenCalledWith(1, 'ALEGRA');
    await inStore(1, () => k.service.test('envia', { environment: 'sandbox' }), ALL);
    expect(k.external.enviaCheck).toHaveBeenCalledWith(1, undefined, 'sandbox');
    await inStore(1, () => k.service.test('envia'), ALL);
    expect(k.external.enviaCheck).toHaveBeenLastCalledWith(1, undefined, 'production');
    await inStore(1, () => k.service.test('mercadopago', { credential: 'MP' }), ALL);
    expect(k.external.mercadoPagoCheck).toHaveBeenCalledWith(1, 'MP');
  });

  it('a refused credential is a failed test; without permission it is 403 and nothing is called', async () => {
    const k = build();
    k.external.mercadoPagoCheck.mockRejectedValue(
      new HttpCallError('invalid', 'Mercado Pago rechazó la credencial "MP" (401).', false),
    );
    expect(await inStore(1, () => k.service.test('mercadopago'), ALL)).toMatchObject({ ok: false });
    await expect(inStore(1, () => k.service.test('alegra'), ['store:workflows:design'])).rejects.toMatchObject({
      status: 403,
    });
    expect(k.external.alegraCheck).not.toHaveBeenCalled();
  });
});

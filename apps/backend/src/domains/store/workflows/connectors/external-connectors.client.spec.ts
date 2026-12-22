import { ResolvedCredential } from '../secrets/workflow-secrets.service';
import {
  OutboundHttpRequest,
  OutboundHttpResponse,
  OutboundTimeoutError,
  markRequestNotSent,
} from '../webhooks/webhook-transport';
import { HttpCallError } from '../engine/actions/http.actions';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { ExternalConnectorsClient } from './external-connectors.client';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
const SCRIPT_URL = 'https://script.google.com/macros/s/AKfycbx1234567890abcdef/exec';
const ECHO_URL = 'https://script.googleusercontent.com/macros/echo?user_content_key=abc';

function key(name: string, value: string, allowed_host: string): ResolvedCredential {
  return { name, kind: 'api_key', meta: { placement: 'bearer', allowed_host }, value };
}

const res = (status: number, body: unknown = {}, headers: Record<string, string> = {}): OutboundHttpResponse => ({
  status,
  headers,
  body: typeof body === 'string' ? body : JSON.stringify(body),
  truncated: false,
});

function build(stored: ResolvedCredential[], replies: OutboundHttpResponse[] = []) {
  const secrets = {
    resolveCredential: jest.fn(async (_s: number, name: string) => stored.find((c) => c.name === name) ?? null),
    apiKeyNamesForHost: jest.fn(async (_s: number, host: string) =>
      stored.filter((c) => c.kind === 'api_key' && c.meta?.allowed_host === host).map((c) => c.name),
    ),
  };
  const limits = { consume: jest.fn().mockResolvedValue({ allowed: true }), refusal: jest.fn() };
  const audit = { recordNow: jest.fn().mockResolvedValue({}) };
  const recorder = { capture: jest.fn().mockResolvedValue(undefined) };
  const client = new ExternalConnectorsClient(secrets as never, limits as never, audit as never, recorder as never);
  const sent: OutboundHttpRequest[] = [];
  const queue = [...replies];
  client.transport = jest.fn(async (req: OutboundHttpRequest) => {
    sent.push(req);
    return queue.shift() ?? res(200, { ok: true });
  });
  client.resolver = jest.fn(async () => [{ address: '149.154.167.220', family: 4 }]);
  const smtp = {
    sendMail: jest.fn().mockResolvedValue({ messageId: '<m1@tienda.co>' }),
    verify: jest.fn().mockResolvedValue(true),
    close: jest.fn(),
  };
  const smtpOptions: Record<string, unknown>[] = [];
  client.smtpTransportFactory = (options) => {
    smtpOptions.push(options);
    return smtp as never;
  };
  return { client, secrets, limits, audit, recorder, sent, smtp, smtpOptions };
}

const UNCONFIRMED = {
  retryable: false,
  unconfirmed: true,
  message: expect.stringContaining('no se pudo confirmar; revisa antes de repetir'),
};

const email = {
  from: 'Mi Tienda <ventas@tienda.co>',
  to: 'cliente@correo.co',
  subject: 'Tu pedido',
  text: 'Hola',
  html: '<p>Hola</p>',
};

describe('ExternalConnectorsClient (QUI-1225 F6)', () => {
  describe('credential of a fixed-domain service', () => {
    it('uses the only API key of the store for the service domain when the flow names none', async () => {
      const k = build([key('TELEGRAM_BOT', TOKEN, 'api.telegram.org')], [res(200, { ok: true, result: { message_id: 42 } })]);
      expect(await k.client.telegramSend(1, undefined, '-100123', 'Venta nueva')).toEqual({ message_id: 42 });
      expect(k.secrets.apiKeyNamesForHost).toHaveBeenCalledWith(1, 'api.telegram.org');
    });

    it('asks to create or choose one when there are none or several', async () => {
      const none = build([]);
      await expect(none.client.telegramSend(1, undefined, '123', 'x')).rejects.toMatchObject({
        kind: 'secret',
        message: expect.stringContaining('dominio permitido api.telegram.org'),
      });
      const two = build([key('BOT_A', TOKEN, 'api.telegram.org'), key('BOT_B', TOKEN, 'api.telegram.org')]);
      await expect(two.client.telegramSend(1, undefined, '123', 'x')).rejects.toMatchObject({
        message: 'Hay varias API keys de Telegram (BOT_A, BOT_B): elige una en el nodo.',
      });
      expect(none.sent).toHaveLength(0);
      expect(two.sent).toHaveLength(0);
    });

    it('never sends a key to a service outside its allowed host, nor a plain secret', async () => {
      const k = build([
        key('OPENAI', 'sk-0123456789abcdef', 'api.openai.com'),
        { name: 'PLAIN', kind: 'secret', meta: null, value: 'abcdefgh123' },
      ]);
      await expect(k.client.telegramSend(1, 'OPENAI', '123', 'x')).rejects.toMatchObject({
        kind: 'blocked',
        message: expect.stringContaining('solo se puede enviar a api.openai.com'),
      });
      await expect(k.client.telegramSend(1, 'PLAIN', '123', 'x')).rejects.toMatchObject({
        kind: 'secret',
        message: expect.stringContaining('no es una API key'),
      });
      await expect(k.client.telegramSend(1, 'MISSING', '123', 'x')).rejects.toMatchObject({
        message: expect.stringContaining('no existe en la tienda'),
      });
      expect(k.sent).toHaveLength(0);
      expect(k.limits.consume).not.toHaveBeenCalled();
    });

    it('accepts a key whose allowed host is a parent domain of the service', async () => {
      const k = build([key('TG', TOKEN, 'telegram.org')], [res(200, { ok: true, result: { message_id: 1 } })]);
      await k.client.telegramSend(1, 'TG', '123', 'x');
      expect(k.sent[0].url).toContain('https://api.telegram.org/bot');
    });
  });

  describe('Telegram', () => {
    it('POSTs sendMessage with the bot token in the path, counts the call and audits the name only', async () => {
      const k = build([key('TELEGRAM_BOT', TOKEN, 'api.telegram.org')], [res(200, { ok: true, result: { message_id: 7 } })]);
      await k.client.telegramSend(3, 'TELEGRAM_BOT', '@mitienda_avisos', 'Stock bajo');
      expect(k.sent[0]).toMatchObject({
        method: 'POST',
        url: `https://api.telegram.org/bot${TOKEN}/sendMessage`,
        body: JSON.stringify({ chat_id: '@mitienda_avisos', text: 'Stock bajo' }),
      });
      expect(k.limits.consume).toHaveBeenCalledWith(3, 'monthly_http_calls');
      expect(JSON.stringify(k.audit.recordNow.mock.calls)).not.toContain(TOKEN);
      expect(k.audit.recordNow.mock.calls[0][0]).toMatchObject({ action: 'secret.used', target_id: 'TELEGRAM_BOT' });
    });

    it('rejects a value that is not a bot token (it would change the URL path)', async () => {
      const k = build([key('TG', '../../evil?x=12345678', 'api.telegram.org')]);
      await expect(k.client.telegramSend(1, 'TG', '123', 'x')).rejects.toMatchObject({
        kind: 'invalid',
        message: expect.stringContaining('token de bot de Telegram'),
      });
      expect(k.sent).toHaveLength(0);
    });

    it('rejects an invalid chat, an empty or too long text before calling', async () => {
      const k = build([key('TG', TOKEN, 'api.telegram.org')]);
      await expect(k.client.telegramSend(1, 'TG', 'hola mundo', 'x')).rejects.toBeInstanceOf(HttpCallError);
      await expect(k.client.telegramSend(1, 'TG', '123', '  ')).rejects.toMatchObject({ message: 'El mensaje de Telegram está vacío.' });
      await expect(k.client.telegramSend(1, 'TG', '123', 'a'.repeat(4097))).rejects.toMatchObject({ kind: 'invalid' });
      expect(k.sent).toHaveLength(0);
    });

    it('a refusal is permanent with the reason, masked; 429 is retryable', async () => {
      const k = build(
        [key('TG', TOKEN, 'api.telegram.org')],
        [
          res(400, { ok: false, description: `Bad Request: chat not found for ${TOKEN}` }),
          res(429, { ok: false, description: 'Too Many Requests' }),
        ],
      );
      const refused = await k.client.telegramSend(1, 'TG', '123', 'x').catch((e) => e);
      expect(refused).toMatchObject({ retryable: false });
      expect(refused.message).toContain('chat not found');
      expect(refused.message).not.toContain(TOKEN);
      await expect(k.client.telegramSend(1, 'TG', '123', 'x')).rejects.toMatchObject({ retryable: true });
    });

    it('network errors never echo the token', async () => {
      const k = build([key('TG', TOKEN, 'api.telegram.org')]);
      k.client.transport = jest.fn().mockRejectedValue(Object.assign(new Error(`connect ${TOKEN}`), { code: 'ECONNRESET' }));
      const e = await k.client.telegramSend(1, 'TG', '123', 'x').catch((x) => x);
      expect(e).toMatchObject({ kind: 'network', retryable: false, unconfirmed: true });
      expect(e.message).not.toContain(TOKEN);
    });

    it('Probar reads the bot with getMe and sends nothing', async () => {
      const k = build([key('TG', TOKEN, 'api.telegram.org')], [res(200, { ok: true, result: { username: 'tienda_bot' } })]);
      expect(await k.client.telegramCheck(1, 'TG')).toBe('@tienda_bot');
      expect(k.sent[0]).toMatchObject({ method: 'GET', url: `https://api.telegram.org/bot${TOKEN}/getMe` });
    });
  });

  describe('Google Sheets (Apps Script)', () => {
    it('POSTs the row and reads the script output after its redirect to googleusercontent', async () => {
      const k = build(
        [key('SHEET_VENTAS', SCRIPT_URL, 'script.google.com')],
        [res(302, '', { location: ECHO_URL }), res(200, { ok: true, row: 12 })],
      );
      expect(await k.client.sheetsAppendRow(1, undefined, ['2026-12-14', 'V-100', '50000'], 'Ventas')).toEqual({ row: 12 });
      expect(k.sent[0]).toMatchObject({
        method: 'POST',
        url: SCRIPT_URL,
        body: JSON.stringify({ action: 'append_row', sheet: 'Ventas', values: ['2026-12-14', 'V-100', '50000'] }),
      });
      expect(k.sent[1]).toMatchObject({ method: 'GET', url: ECHO_URL });
      expect(k.limits.consume).toHaveBeenCalledTimes(1);
    });

    it('never follows a redirect to another site', async () => {
      const k = build(
        [key('SHEET', SCRIPT_URL, 'script.google.com')],
        [res(302, '', { location: 'https://accounts.google.com/login' })],
      );
      await expect(k.client.sheetsAppendRow(1, 'SHEET', ['a'])).rejects.toMatchObject({
        kind: 'invalid',
        message: expect.stringContaining('Cualquier persona'),
      });
      expect(k.sent).toHaveLength(1);
    });

    it('requires the credential value to be an Apps Script web app URL', async () => {
      const k = build([key('SHEET', 'https://script.google.com/home/projects/x', 'script.google.com')]);
      await expect(k.client.sheetsAppendRow(1, 'SHEET', ['a'])).rejects.toMatchObject({
        message: expect.stringContaining('/macros/s/.../exec'),
      });
      expect(k.sent).toHaveLength(0);
    });

    it('fails with the script error or a non-JSON answer, masking the URL', async () => {
      const k = build(
        [key('SHEET', SCRIPT_URL, 'script.google.com')],
        [res(200, { ok: false, error: `No existe la pestaña en ${SCRIPT_URL}` }), res(200, '<html>Inicia sesión</html>')],
      );
      const e = await k.client.sheetsAppendRow(1, 'SHEET', ['a'], 'Nope').catch((x) => x);
      expect(e.message).toContain('No existe la pestaña');
      expect(e.message).not.toContain(SCRIPT_URL);
      await expect(k.client.sheetsAppendRow(1, 'SHEET', ['a'])).rejects.toMatchObject({
        message: expect.stringContaining('no respondió JSON'),
      });
    });

    it('limits the row size', async () => {
      const k = build([key('SHEET', SCRIPT_URL, 'script.google.com')]);
      await expect(k.client.sheetsAppendRow(1, 'SHEET', [])).rejects.toMatchObject({ kind: 'invalid' });
      await expect(k.client.sheetsAppendRow(1, 'SHEET', Array(51).fill('x'))).rejects.toMatchObject({ kind: 'invalid' });
      expect(k.sent).toHaveLength(0);
    });

    it('Probar pings the script without writing', async () => {
      const k = build([key('SHEET', SCRIPT_URL, 'script.google.com')], [res(200, { ok: true, spreadsheet: 'Ventas 2026' })]);
      expect(await k.client.sheetsCheck(1, 'SHEET')).toBe('Ventas 2026');
      expect(JSON.parse(k.sent[0].body as string)).toEqual({ action: 'ping' });
    });
  });

  describe('Resend / SendGrid', () => {
    it('Resend: POST /emails with Bearer and the idempotency key of the delivery', async () => {
      const k = build([key('RESEND', 're_0123456789abcdef', 'api.resend.com')], [res(200, { id: 'em_1' })]);
      expect(await k.client.emailApiSend(1, 'resend', undefined, email, 'wf-55')).toEqual({ id: 'em_1' });
      expect(k.sent[0]).toMatchObject({
        method: 'POST',
        url: 'https://api.resend.com/emails',
        headers: expect.objectContaining({ Authorization: 'Bearer re_0123456789abcdef', 'Idempotency-Key': 'wf-55' }),
      });
      expect(JSON.parse(k.sent[0].body as string)).toEqual({
        from: 'Mi Tienda <ventas@tienda.co>',
        to: ['cliente@correo.co'],
        subject: 'Tu pedido',
        html: '<p>Hola</p>',
        text: 'Hola',
      });
    });

    it('SendGrid: POST /v3/mail/send with the named sender; the id comes from x-message-id', async () => {
      const k = build([key('SENDGRID', 'SG.0123456789abcdef', 'api.sendgrid.com')], [res(202, '', { 'x-message-id': 'sg-9' })]);
      expect(await k.client.emailApiSend(1, 'sendgrid', 'SENDGRID', email)).toEqual({ id: 'sg-9' });
      expect(k.sent[0].url).toBe('https://api.sendgrid.com/v3/mail/send');
      expect(JSON.parse(k.sent[0].body as string)).toMatchObject({
        personalizations: [{ to: [{ email: 'cliente@correo.co' }] }],
        from: { email: 'ventas@tienda.co', name: 'Mi Tienda' },
      });
    });

    it('a Resend key is never sent to SendGrid', async () => {
      const k = build([key('RESEND', 're_0123456789abcdef', 'api.resend.com')]);
      await expect(k.client.emailApiSend(1, 'sendgrid', 'RESEND', email)).rejects.toMatchObject({ kind: 'blocked' });
      expect(k.sent).toHaveLength(0);
    });

    it('rejects invalid addresses before calling and maps provider refusals', async () => {
      const k = build(
        [key('RESEND', 're_0123456789abcdef', 'api.resend.com')],
        [res(422, { message: 'The ventas@tienda.co domain is not verified' }), res(500, {}), res(500, {})],
      );
      await expect(k.client.emailApiSend(1, 'resend', 'RESEND', { ...email, to: 'no es correo' })).rejects.toMatchObject({
        kind: 'invalid',
      });
      expect(k.sent).toHaveLength(0);
      await expect(k.client.emailApiSend(1, 'resend', 'RESEND', email)).rejects.toMatchObject({
        retryable: false,
        message: expect.stringContaining('domain is not verified'),
      });
      // A node sends its key and Resend drops the repeat; an AI tool has no key.
      await expect(k.client.emailApiSend(1, 'resend', 'RESEND', email, 'wf-1')).rejects.toMatchObject({ retryable: true });
      await expect(k.client.emailApiSend(1, 'resend', 'RESEND', email)).rejects.toMatchObject(UNCONFIRMED);
    });

    it('Probar: a send-only Resend key is valid; SendGrid needs the mail.send scope', async () => {
      const k = build(
        [key('RESEND', 're_0123456789abcdef', 'api.resend.com'), key('SG', 'SG.0123456789abcdef', 'api.sendgrid.com')],
        [
          res(401, { name: 'restricted_api_key', message: 'This API key is restricted to only send emails' }),
          res(200, { scopes: ['alerts.read'] }),
          res(200, { scopes: ['mail.send'] }),
        ],
      );
      expect(await k.client.emailApiCheck(1, 'resend', 'RESEND')).toContain('solo envío');
      await expect(k.client.emailApiCheck(1, 'sendgrid', 'SG')).rejects.toMatchObject({
        message: expect.stringContaining('Mail Send'),
      });
      expect(await k.client.emailApiCheck(1, 'sendgrid', 'SG')).toContain('permiso de envío');
    });
  });

  describe('SMTP', () => {
    it('connects to a vetted address of the key host with STARTTLS required and the key as password', async () => {
      const k = build([key('SMTP_PASS', 'clave-super-secreta', 'smtp.tienda.co')]);
      expect(await k.client.smtpSend(1, 'SMTP_PASS', 'ventas@tienda.co', undefined, { ...email, from: '' })).toEqual({
        message_id: '<m1@tienda.co>',
      });
      expect(k.smtpOptions[0]).toMatchObject({
        host: '149.154.167.220',
        port: 587,
        secure: false,
        requireTLS: true,
        auth: { user: 'ventas@tienda.co', pass: 'clave-super-secreta' },
        tls: { servername: 'smtp.tienda.co' },
      });
      expect(k.smtp.sendMail).toHaveBeenCalledWith(expect.objectContaining({ from: 'ventas@tienda.co', to: 'cliente@correo.co' }));
      expect(k.smtp.close).toHaveBeenCalled();
    });

    it('uses implicit TLS on 465 and rejects other ports', async () => {
      const k = build([key('SMTP_PASS', 'clave-super-secreta', 'smtp.tienda.co')]);
      await k.client.smtpCheck(1, 'SMTP_PASS', 'ventas@tienda.co', 465);
      expect(k.smtpOptions[0]).toMatchObject({ port: 465, secure: true });
      await expect(k.client.smtpCheck(1, 'SMTP_PASS', 'ventas@tienda.co', 22)).rejects.toMatchObject({ kind: 'invalid' });
    });

    it('refuses a server that resolves to a private address', async () => {
      const k = build([key('SMTP_PASS', 'clave-super-secreta', 'smtp.tienda.co')]);
      k.client.resolver = jest.fn(async () => [{ address: '10.0.0.5', family: 4 }]);
      await expect(k.client.smtpSend(1, 'SMTP_PASS', 'u', 587, email)).rejects.toMatchObject({ kind: 'blocked' });
      expect(k.smtpOptions).toHaveLength(0);
    });

    it('a wrong password is permanent and masked; a failure before the message is retryable, one during it is not', async () => {
      const k = build([key('SMTP_PASS', 'clave-super-secreta', 'smtp.tienda.co')]);
      k.smtp.sendMail.mockRejectedValueOnce(Object.assign(new Error('Invalid login'), { code: 'EAUTH', responseCode: 535 }));
      const e = await k.client.smtpSend(1, 'SMTP_PASS', 'ventas@tienda.co', 587, email).catch((x) => x);
      expect(e).toMatchObject({ retryable: false, message: expect.stringContaining('rechazó el usuario o la contraseña') });
      expect(e.message).not.toContain('clave-super-secreta');
      const fail = (props: Record<string, unknown>) => {
        k.smtp.sendMail.mockRejectedValueOnce(Object.assign(new Error('x'), props));
        return expect(k.client.smtpSend(1, 'SMTP_PASS', 'ventas@tienda.co', 587, email)).rejects;
      };
      // The shapes nodemailer 10 gives each failure.
      await fail({ code: 'ESOCKET', originalCode: 'ECONNREFUSED', command: 'CONN' }).toMatchObject({ retryable: true });
      await fail({ code: 'ETIMEDOUT', timeoutType: 'CONNECT_TIMEOUT', command: 'CONN' }).toMatchObject({ retryable: true });
      await fail({ code: 'EENVELOPE', responseCode: 450, command: 'RCPT TO' }).toMatchObject({ retryable: true });
      await fail({ code: 'EMESSAGE', responseCode: 451, command: 'DATA' }).toMatchObject({ retryable: true });
      await fail({ code: 'ETIMEDOUT', timeoutType: 'SOCKET_TIMEOUT', command: 'CONN' }).toMatchObject(UNCONFIRMED);
      await fail({ code: 'ECONNECTION', command: 'CONN' }).toMatchObject(UNCONFIRMED);
    });
  });

  describe('QUI-1279 · «Correos enviados»', () => {
    const log = { outbound_log: { store_id: 1, origin: 'flow' as const, origin_key: 'workflow_email' } };
    const keys = () => [
      key('SMTP_PASS', 'clave-super-secreta', 'smtp.tienda.co'),
      key('RESEND', 're_0123456789abcdef', 'api.resend.com'),
      key('SENDGRID', 'SG.0123456789abcdef', 'api.sendgrid.com'),
    ];
    type Kit = ReturnType<typeof build>;
    const smtpSend = (k: Kit) => k.client.smtpSend(1, 'SMTP_PASS', 'ventas@tienda.co', 587, email, log);
    const resend = (k: Kit) => k.client.emailApiSend(1, 'resend', 'RESEND', email, 'wf-1', log);
    const sendgrid = (k: Kit) => k.client.emailApiSend(1, 'sendgrid', 'SENDGRID', email, 'wf-1', log);

    it.each<[string, (k: Kit) => Promise<unknown>, OutboundHttpResponse, string, Record<string, unknown>]>([
      ['SMTP', smtpSend, res(200), 'smtp_email', { success: true, messageId: '<m1@tienda.co>' }],
      ['Resend', resend, res(200, { id: 'em_1' }), 'resend_email', { success: true, messageId: 'em_1', providerMessageId: 'em_1' }],
      ['SendGrid', sendgrid, res(202, '', { 'x-message-id': 'sg-9' }), 'sendgrid_email', { success: true, messageId: 'sg-9', providerMessageId: 'sg-9' }],
    ])('%s: a sent email is recorded once with its recipient, subject, content and provider', async (_n, run, reply, provider, result) => {
      const k = build(keys(), [reply]);
      await run(k);
      expect(k.recorder.capture).toHaveBeenCalledTimes(1);
      expect(k.recorder.capture).toHaveBeenCalledWith(
        { context: log.outbound_log, provider, to: email.to, subject: email.subject, html: email.html, text: email.text, attachments: [] },
        result,
      );
    });

    const reasonOf = (k: Kit) => k.recorder.capture.mock.calls.at(-1)![1];

    it.each<[string, (k: Kit) => Promise<unknown>]>([
      ['Resend', resend],
      ['SendGrid', sendgrid],
    ])('%s: a failure is recorded with its reason and reaches the flow unchanged', async (_n, run) => {
      const k = build(keys(), [res(401, {}), res(429, {}), res(422, {})]);
      await expect(run(k)).rejects.toMatchObject({ kind: 'invalid', retryable: false });
      expect(reasonOf(k)).toMatchObject({ success: false, failureReason: 'store_account_error' });
      await expect(run(k)).rejects.toMatchObject({ retryable: true });
      expect(reasonOf(k)).toMatchObject({ success: false, failureReason: 'store_account_unavailable' });
      await expect(run(k)).rejects.toMatchObject({ retryable: false });
      expect(reasonOf(k)).toMatchObject({ success: false, failureReason: 'provider_error' });
      expect(k.recorder.capture).toHaveBeenCalledTimes(3);
    });

    it('SMTP: wrong password, server down and a cut during the send have their own reason, without the password', async () => {
      const k = build(keys());
      for (const [props, reason] of [
        [{ code: 'EAUTH', responseCode: 535 }, 'store_account_error'],
        [{ code: 'ESOCKET', originalCode: 'ECONNREFUSED', command: 'CONN' }, 'store_account_unavailable'],
        [{ code: 'ECONNECTION', command: 'CONN' }, 'send_unconfirmed'],
      ] as const) {
        k.smtp.sendMail.mockRejectedValueOnce(Object.assign(new Error('clave-super-secreta'), props));
        await expect(smtpSend(k)).rejects.toBeInstanceOf(HttpCallError);
        expect(reasonOf(k)).toMatchObject({ success: false, failureReason: reason });
        expect(JSON.stringify(reasonOf(k))).not.toContain('clave-super-secreta');
      }
    });

    it('a missing credential and the plan limit are recorded too: the customer got nothing', async () => {
      const k = build([]);
      await expect(resend(k)).rejects.toMatchObject({ kind: 'secret' });
      expect(reasonOf(k)).toMatchObject({ failureReason: 'store_account_error' });
      const full = build(keys());
      full.limits.consume.mockResolvedValue({ allowed: false });
      full.limits.refusal.mockReturnValue(new VendixHttpException(ErrorCodes.WORKFLOW_PLAN_LIMIT_REACHED));
      await expect(smtpSend(full)).rejects.toBeInstanceOf(VendixHttpException);
      expect(reasonOf(full)).toMatchObject({ failureReason: 'plan_limit' });
      expect(full.smtp.sendMail).not.toHaveBeenCalled();
    });

    it('a recorder that rejects, throws or never ends does not change nor repeat the send', async () => {
      const k = build(keys());
      k.recorder.capture.mockRejectedValueOnce(new Error('db down'));
      await expect(smtpSend(k)).resolves.toEqual({ message_id: '<m1@tienda.co>' });
      k.recorder.capture.mockImplementationOnce(() => {
        throw new Error('boom');
      });
      await expect(smtpSend(k)).resolves.toEqual({ message_id: '<m1@tienda.co>' });
      k.recorder.capture.mockReturnValueOnce(new Promise(() => undefined));
      await expect(smtpSend(k)).resolves.toEqual({ message_id: '<m1@tienda.co>' });
      expect(k.smtp.sendMail).toHaveBeenCalledTimes(3);
    });

    it('without an inbox context, and in «Probar», nothing is recorded', async () => {
      const k = build(keys(), [res(200, { data: [] })]);
      await k.client.smtpSend(1, 'SMTP_PASS', 'ventas@tienda.co', 587, email);
      await k.client.smtpCheck(1, 'SMTP_PASS', 'ventas@tienda.co', 587);
      await k.client.emailApiCheck(1, 'resend', 'RESEND');
      expect(k.recorder.capture).not.toHaveBeenCalled();
    });
  });

  describe('a service that cannot drop a repeat (release review P1-3)', () => {
    const stored = () => [
      key('TG', TOKEN, 'api.telegram.org'),
      key('HOJA', SCRIPT_URL, 'script.google.com'),
      key('SENDGRID', 'SG.0123456789abcdef', 'api.sendgrid.com'),
    ];
    type Kit = ReturnType<typeof build>;
    const calls: [string, (k: Kit) => Promise<unknown>][] = [
      ['Telegram', (k) => k.client.telegramSend(1, 'TG', '123', 'x')],
      ['Google Sheets', (k) => k.client.sheetsAppendRow(1, 'HOJA', ['a'])],
      ['SendGrid', (k) => k.client.emailApiSend(1, 'sendgrid', 'SENDGRID', email, 'wf-1')],
    ];

    it.each(calls)('%s: a timeout, a cut or a 5xx after sending is definitive', async (_name, run) => {
      const k = build(stored(), [res(503, {}), res(408, {})]);
      await expect(run(k)).rejects.toMatchObject(UNCONFIRMED);
      await expect(run(k)).rejects.toMatchObject(UNCONFIRMED);
      k.client.transport = jest.fn().mockRejectedValueOnce(new OutboundTimeoutError(10));
      await expect(run(k)).rejects.toMatchObject({ ...UNCONFIRMED, kind: 'timeout' });
      k.client.transport = jest.fn().mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'ECONNRESET' }));
      await expect(run(k)).rejects.toMatchObject(UNCONFIRMED);
    });

    it.each(calls)('%s: a failure before sending and a 429 are retried', async (_name, run) => {
      const k = build(stored(), [res(429, {})]);
      await expect(run(k)).rejects.toMatchObject({ retryable: true, unconfirmed: false });
      for (const error of [Object.assign(new Error('x'), { code: 'ECONNREFUSED' }), new OutboundTimeoutError(10)]) {
        k.client.transport = jest.fn().mockRejectedValueOnce(markRequestNotSent(error));
        await expect(run(k)).rejects.toMatchObject({ retryable: true, unconfirmed: false });
      }
      k.client.resolver = jest.fn().mockRejectedValue(Object.assign(new Error('x'), { code: 'EAI_AGAIN' }));
      await expect(run(k)).rejects.toMatchObject({ retryable: expect.any(Boolean), unconfirmed: false });
    });

    it('Sheets: once the script ran, failing to read its output never repeats the row', async () => {
      const k = build(stored(), [res(302, '', { location: ECHO_URL }), res(429, {})]);
      await expect(k.client.sheetsAppendRow(1, 'HOJA', ['a'])).rejects.toMatchObject(UNCONFIRMED);
      k.client.transport = jest
        .fn()
        .mockResolvedValueOnce(res(302, '', { location: ECHO_URL }))
        .mockRejectedValueOnce(markRequestNotSent(new Error('refused')));
      await expect(k.client.sheetsAppendRow(1, 'HOJA', ['a'])).rejects.toMatchObject(UNCONFIRMED);
    });

    it('«Probar» creates nothing, so its failures stay temporary', async () => {
      const k = build(stored(), [res(503, {}), res(503, {})]);
      await expect(k.client.telegramCheck(1, 'TG')).rejects.toMatchObject({ retryable: true });
      await expect(k.client.sheetsCheck(1, 'HOJA')).rejects.toMatchObject({ retryable: true });
    });
  });
});

import { Injectable, Optional } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { WorkflowApiKeyMeta } from '@common/workflows/contract';
import {
  DnsResolver,
  WebhookUrlError,
  assertWebhookUrl,
  resolveAndVet,
} from '../webhooks/webhook-url-policy';
import {
  OutboundHttpResponse,
  OutboundHttpTransport,
  OutboundTimeoutError,
  outboundHttpTransport,
} from '../webhooks/webhook-transport';
import {
  ResolvedCredential,
  WorkflowSecretsService,
} from '../secrets/workflow-secrets.service';
import { WorkflowAuditService } from '../audit/workflow-audit.service';
import { WorkflowLimitsService } from '../limits/workflow-limits.service';
import { HttpCallError, blockedError, maskSecrets } from '../engine/actions/http.actions';

/**
 * QUI-1225 (F6): the fixed domain of each external service. A stored API key
 * is only ever sent to its service's domain (and the key's own allowed host
 * must be that domain or a parent of it).
 */
export const CONNECTOR_HOSTS = {
  telegram: 'api.telegram.org',
  google_sheets: 'script.google.com',
  resend: 'api.resend.com',
  sendgrid: 'api.sendgrid.com',
} as const;
export type ConnectorService = keyof typeof CONNECTOR_HOSTS;

const SERVICE_LABEL: Record<ConnectorService | 'smtp', string> = {
  telegram: 'Telegram',
  google_sheets: 'Google Sheets',
  resend: 'Resend',
  sendgrid: 'SendGrid',
  smtp: 'SMTP',
};

export type EmailApiProvider = 'resend' | 'sendgrid';

export const SMTP_PORTS = [465, 587, 25, 2525] as const;
export const SMTP_DEFAULT_PORT = 587;

const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 65_536;
const USER_AGENT = 'Vendix-Flujos/1.0';
export const TELEGRAM_MAX_TEXT = 4096;
export const SHEETS_MAX_CELLS = 50;
const SHEETS_MAX_CELL_CHARS = 5000;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000a-\u001f\u007f]/;

/** Numeric chat id (groups are negative) or a public @channel. */
const TELEGRAM_CHAT = /^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,63})$/;
/** BotFather token: `<bot id>:<secret>`; anything else could change the URL path. */
const TELEGRAM_TOKEN = /^\d{5,20}:[A-Za-z0-9_-]{20,80}$/;
/** Apps Script web app (also the Google Workspace form `/a/macros/<domain>/s/`). */
const APPS_SCRIPT_PATH = /^\/(macros|a\/macros\/[A-Za-z0-9.-]{1,100})\/s\/[A-Za-z0-9_-]{10,200}\/exec$/;
/** Where an Apps Script POST redirects to hand back its output. */
const APPS_SCRIPT_ECHO_HOST = 'script.googleusercontent.com';
/** One address, optionally with a display name: `Tienda <ventas@tienda.co>`. */
const EMAIL_ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]{2,}$/;
const NAMED_ADDRESS = /^([^<>\r\n]{1,100})<([^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]{2,})>$/;

export interface ConnectorEmail {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** A credential the connector may use: an API key with its meta. */
type ApiKeyCredential = ResolvedCredential & { meta: WorkflowApiKeyMeta };

const invalid = (message: string) => new HttpCallError('invalid', message, false);

/** Validates one email address (`a@b.co` or `Nombre <a@b.co>`). */
export function assertEmailAddress(value: string, label: string): string {
  const v = value.trim();
  if (EMAIL_ADDRESS.test(v) || NAMED_ADDRESS.test(v)) return v;
  throw invalid(`${label}: "${v.slice(0, 60)}" no es un correo válido.`);
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null);

/**
 * QUI-1225 (F6, Rafael 13-dic): calls to the external services of the first
 * batch of connectors (Telegram, Google Sheets, Resend, SendGrid, SMTP) with a
 * stored API key of the store (Rafael 24A). The same client serves the flow
 * actions (nodes and AI tools) and the «Probar» of the connectors page.
 *
 * Every call: the key goes only to the service's fixed domain over https (or,
 * for SMTP, to the key's own allowed host with STARTTLS/TLS), the URL passes
 * the SSRF policy, it counts as one monthly outbound call, it leaves an audit
 * trail with the credential's name (never its value) and every message masks
 * the value.
 */
@Injectable()
export class ExternalConnectorsClient {
  /** Seams for tests: the URL policy stays real. */
  transport: OutboundHttpTransport = outboundHttpTransport;
  resolver?: DnsResolver;
  smtpTransportFactory: (options: Record<string, unknown>) => Pick<
    nodemailer.Transporter,
    'sendMail' | 'verify' | 'close'
  > = (options) => nodemailer.createTransport(options);

  constructor(
    private readonly secrets: WorkflowSecretsService,
    @Optional() private readonly limits?: WorkflowLimitsService,
    @Optional() private readonly audit?: WorkflowAuditService,
  ) {}

  // ---- credentials ----

  /**
   * The API key a connector uses. Named: it must exist, be an API key and
   * allow the service's domain. Unnamed (an AI tool, or a node left on
   * «Automática»): the only API key of the store whose allowed host is the
   * service's domain.
   */
  async credential(
    storeId: number,
    name: string | undefined,
    service: ConnectorService,
  ): Promise<ApiKeyCredential> {
    const host = CONNECTOR_HOSTS[service];
    const label = SERVICE_LABEL[service];
    let chosen = name?.trim();
    if (!chosen) {
      const names = await this.secrets.apiKeyNamesForHost(storeId, host);
      if (names.length === 0) {
        throw new HttpCallError(
          'secret',
          `No hay una API key de ${label}: créala en Integraciones → Secretos con el dominio permitido ${host}.`,
          false,
        );
      }
      if (names.length > 1) {
        throw new HttpCallError(
          'secret',
          `Hay varias API keys de ${label} (${names.join(', ')}): elige una en el nodo.`,
          false,
        );
      }
      chosen = names[0];
    }
    const cred = await this.apiKey(storeId, chosen);
    const allowed = cred.meta.allowed_host.toLowerCase();
    if (host !== allowed && !host.endsWith(`.${allowed}`)) {
      throw new HttpCallError(
        'blocked',
        `La credencial "${cred.name}" solo se puede enviar a ${allowed}, no a ${label} (${host}).`,
        false,
      );
    }
    return cred;
  }

  private async apiKey(storeId: number, name: string): Promise<ApiKeyCredential> {
    const cred = await this.secrets.resolveCredential(storeId, name);
    if (!cred || cred.kind !== 'api_key' || !cred.meta) {
      throw new HttpCallError(
        'secret',
        cred
          ? `La credencial "${name}" no es una API key. Créala como API key en Integraciones → Secretos.`
          : `La credencial "${name}" no existe en la tienda. Créala en Integraciones → Secretos.`,
        false,
      );
    }
    if (CONTROL_CHARS.test(cred.value)) {
      throw invalid(`La credencial "${cred.name}" contiene caracteres de control.`);
    }
    return cred as ApiKeyCredential;
  }

  /** Monthly outbound call + audit trail (names only); fail-closed like the HTTP node. */
  private async account(storeId: number, cred: ApiKeyCredential, service: string, host: string) {
    if (this.limits) {
      const use = await this.limits.consume(storeId, 'monthly_http_calls');
      if (!use.allowed) throw this.limits.refusal(use);
    }
    if (this.audit) {
      await this.audit.recordNow({
        action: 'secret.used',
        target_type: 'secret',
        target_id: cred.name,
        summary: `Usó la credencial ${cred.name} en el conector ${service}`,
        details: { names: [cred.name], connector: service, host },
      });
    }
  }

  // ---- https ----

  /** One https request to a vetted host; network failures are retryable, masked. */
  private async send(
    cred: ApiKeyCredential,
    req: { method: string; url: string; headers?: Record<string, string>; body?: string },
  ): Promise<OutboundHttpResponse> {
    const masked = [cred.value];
    let target: URL;
    try {
      target = assertWebhookUrl(req.url);
      await resolveAndVet(target.hostname, this.resolver);
    } catch (e) {
      if (e instanceof WebhookUrlError) throw blockedError(e);
      throw new HttpCallError('network', 'No se pudo resolver el destino.', true);
    }
    try {
      return await this.transport({
        method: req.method,
        url: target.toString(),
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', ...(req.headers ?? {}) },
        body: req.body,
        timeoutMs: TIMEOUT_MS,
        maxResponseBytes: MAX_RESPONSE_BYTES,
      });
    } catch (e) {
      if (e instanceof WebhookUrlError) throw blockedError(e);
      if (e instanceof OutboundTimeoutError) {
        throw new HttpCallError('timeout', `El servicio no respondió en ${TIMEOUT_MS / 1000} segundos.`, true);
      }
      const code = (e as { code?: string })?.code;
      throw new HttpCallError(
        'network',
        maskSecrets(`No se pudo conectar con el servicio${code ? ` (${code})` : ''}.`, masked),
        true,
      );
    }
  }

  /** 429/5xx/408: try again later; any other non-2xx: permanent, with the service's reason. */
  private failure(status: number, label: string, reason: string | null, cred: ApiKeyCredential): HttpCallError {
    const detail = reason ? `: ${maskSecrets(reason, [cred.value]).slice(0, 300)}` : '';
    if (status >= 500 || status === 429 || status === 408) {
      return new HttpCallError('network', `${label} respondió con error ${status}${detail}.`, true);
    }
    if (status === 401 || status === 403) {
      return invalid(`${label} rechazó la credencial "${cred.name}" (${status})${detail}.`);
    }
    return invalid(`${label} rechazó la llamada (${status})${detail}.`);
  }

  // ---- Telegram ----

  private telegramUrl(cred: ApiKeyCredential, method: string): string {
    if (!TELEGRAM_TOKEN.test(cred.value)) {
      throw invalid(
        `La credencial "${cred.name}" no parece un token de bot de Telegram (se ve como 123456789:AA...).`,
      );
    }
    return `https://${CONNECTOR_HOSTS.telegram}/bot${cred.value}/${method}`;
  }

  /** Sends a text message; returns the Telegram message id. */
  async telegramSend(
    storeId: number,
    credentialName: string | undefined,
    chatId: string,
    text: string,
  ): Promise<{ message_id: number | null }> {
    const chat = chatId.trim();
    if (!TELEGRAM_CHAT.test(chat)) {
      throw invalid(`El chat de Telegram "${chat.slice(0, 40)}" no es válido: usa su id numérico o @canal.`);
    }
    if (text.trim() === '') throw invalid('El mensaje de Telegram está vacío.');
    if (text.length > TELEGRAM_MAX_TEXT) {
      throw invalid(`El mensaje de Telegram supera los ${TELEGRAM_MAX_TEXT} caracteres.`);
    }
    const cred = await this.credential(storeId, credentialName, 'telegram');
    const url = this.telegramUrl(cred, 'sendMessage');
    await this.account(storeId, cred, 'telegram', CONNECTOR_HOSTS.telegram);
    const res = await this.send(cred, {
      method: 'POST',
      url,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text }),
    });
    const json = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || json?.ok !== true) {
      throw this.failure(res.status >= 300 ? res.status : 400, 'Telegram', str(json?.description), cred);
    }
    const id = (json.result as { message_id?: unknown } | undefined)?.message_id;
    return { message_id: typeof id === 'number' ? id : null };
  }

  /** «Probar»: who the bot is (`getMe`), without sending anything. */
  async telegramCheck(storeId: number, credentialName: string | undefined): Promise<string> {
    const cred = await this.credential(storeId, credentialName, 'telegram');
    const url = this.telegramUrl(cred, 'getMe');
    await this.account(storeId, cred, 'telegram', CONNECTOR_HOSTS.telegram);
    const res = await this.send(cred, { method: 'GET', url });
    const json = parseJson(res.body);
    if (res.status < 200 || res.status >= 300 || json?.ok !== true) {
      throw this.failure(res.status >= 300 ? res.status : 400, 'Telegram', str(json?.description), cred);
    }
    const username = str((json.result as { username?: unknown } | undefined)?.username);
    return username ? `@${username}` : 'el bot';
  }

  // ---- Google Sheets (Apps Script web app) ----

  /** The web app URL stored as the key's value, checked before anything is sent. */
  private sheetsUrl(cred: ApiKeyCredential): string {
    let url: URL;
    try {
      url = new URL(cred.value.trim());
    } catch {
      throw invalid(
        `La credencial "${cred.name}" debe guardar la URL de la aplicación web del Apps Script (https://script.google.com/macros/s/.../exec).`,
      );
    }
    if (
      url.protocol !== 'https:' ||
      url.hostname !== CONNECTOR_HOSTS.google_sheets ||
      url.port !== '' ||
      !APPS_SCRIPT_PATH.test(url.pathname)
    ) {
      throw invalid(
        `La credencial "${cred.name}" debe guardar la URL de la aplicación web del Apps Script (https://script.google.com/macros/s/.../exec).`,
      );
    }
    return url.toString();
  }

  /**
   * POSTs to the script. Apps Script runs `doPost` and answers 302 to
   * script.googleusercontent.com, where its output is read with a GET (that
   * host only: no other redirect is followed).
   */
  private async sheetsPost(
    storeId: number,
    credentialName: string | undefined,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const cred = await this.credential(storeId, credentialName, 'google_sheets');
    const url = this.sheetsUrl(cred);
    await this.account(storeId, cred, 'google_sheets', CONNECTOR_HOSTS.google_sheets);
    let res = await this.send(cred, {
      method: 'POST',
      url,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.status === 302 || res.status === 303) {
      let next: URL | null = null;
      try {
        next = new URL(res.headers['location'] ?? '');
      } catch {
        next = null;
      }
      if (!next || next.protocol !== 'https:' || next.hostname !== APPS_SCRIPT_ECHO_HOST) {
        throw invalid(
          'El Apps Script redirigió a otro sitio: publícalo como aplicación web con acceso «Cualquier persona».',
        );
      }
      res = await this.send(cred, { method: 'GET', url: next.toString() });
    }
    if (res.status < 200 || res.status >= 300) {
      throw this.failure(res.status, 'Google Sheets', null, cred);
    }
    const json = parseJson(res.body);
    if (!json) {
      throw invalid(
        'El Apps Script no respondió JSON: publícalo como aplicación web con acceso «Cualquier persona» y usa el código de Vendix.',
      );
    }
    if (json.ok !== true) {
      throw invalid(
        `La hoja respondió con error: ${maskSecrets(str(json.error) ?? 'sin detalle', [cred.value]).slice(0, 300)}.`,
      );
    }
    return json;
  }

  /** Appends one row (one cell per value) to `sheet` (empty: the first tab). */
  async sheetsAppendRow(
    storeId: number,
    credentialName: string | undefined,
    values: string[],
    sheet?: string,
  ): Promise<{ row: number | null }> {
    if (values.length === 0) throw invalid('La fila no tiene valores.');
    if (values.length > SHEETS_MAX_CELLS) {
      throw invalid(`Una fila admite máximo ${SHEETS_MAX_CELLS} valores.`);
    }
    if (values.some((v) => v.length > SHEETS_MAX_CELL_CHARS)) {
      throw invalid(`Cada valor admite máximo ${SHEETS_MAX_CELL_CHARS} caracteres.`);
    }
    const json = await this.sheetsPost(storeId, credentialName, {
      action: 'append_row',
      ...(sheet ? { sheet } : {}),
      values,
    });
    return { row: typeof json.row === 'number' ? json.row : null };
  }

  /** «Probar»: the script answers a ping without writing. */
  async sheetsCheck(storeId: number, credentialName: string | undefined): Promise<string | null> {
    const json = await this.sheetsPost(storeId, credentialName, { action: 'ping' });
    return str(json.spreadsheet);
  }

  // ---- Resend / SendGrid ----

  async emailApiSend(
    storeId: number,
    provider: EmailApiProvider,
    credentialName: string | undefined,
    email: ConnectorEmail,
    idempotencyKey?: string,
  ): Promise<{ id: string | null }> {
    const from = assertEmailAddress(email.from, 'De');
    const to = assertEmailAddress(email.to, 'Para');
    const cred = await this.credential(storeId, credentialName, provider);
    const host = CONNECTOR_HOSTS[provider];
    await this.account(storeId, cred, provider, host);
    if (provider === 'resend') {
      const res = await this.send(cred, {
        method: 'POST',
        url: `https://${host}/emails`,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cred.value}`,
          ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        },
        body: JSON.stringify({ from, to: [to], subject: email.subject, html: email.html, text: email.text }),
      });
      const json = parseJson(res.body);
      if (res.status < 200 || res.status >= 300) {
        throw this.failure(res.status, 'Resend', str(json?.message), cred);
      }
      return { id: str(json?.id) };
    }
    const named = NAMED_ADDRESS.exec(from);
    const res = await this.send(cred, {
      method: 'POST',
      url: `https://${host}/v3/mail/send`,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cred.value}` },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: NAMED_ADDRESS.exec(to)?.[2] ?? to }] }],
        from: named ? { email: named[2], name: named[1].trim() } : { email: from },
        subject: email.subject,
        content: [
          { type: 'text/plain', value: email.text },
          { type: 'text/html', value: email.html },
        ],
      }),
    });
    if (res.status < 200 || res.status >= 300) {
      const errors = parseJson(res.body)?.errors;
      const reason = Array.isArray(errors) ? str((errors[0] as { message?: unknown })?.message) : null;
      throw this.failure(res.status, 'SendGrid', reason, cred);
    }
    return { id: str(res.headers['x-message-id']) };
  }

  /** «Probar»: the key is accepted by the provider (nothing is sent). */
  async emailApiCheck(
    storeId: number,
    provider: EmailApiProvider,
    credentialName: string | undefined,
  ): Promise<string> {
    const cred = await this.credential(storeId, credentialName, provider);
    const host = CONNECTOR_HOSTS[provider];
    await this.account(storeId, cred, provider, host);
    const headers = { Authorization: `Bearer ${cred.value}` };
    if (provider === 'resend') {
      const res = await this.send(cred, { method: 'GET', url: `https://${host}/domains`, headers });
      const json = parseJson(res.body);
      if (res.status >= 200 && res.status < 300) {
        const count = Array.isArray(json?.data) ? json.data.length : 0;
        return `Resend aceptó la credencial "${cred.name}" (${count} dominio(s) en la cuenta).`;
      }
      // A key restricted to sending cannot list domains, and that is fine.
      if (res.status === 401 && json?.name === 'restricted_api_key') {
        return `Resend aceptó la credencial "${cred.name}" (solo envío).`;
      }
      throw this.failure(res.status, 'Resend', str(json?.message), cred);
    }
    const res = await this.send(cred, { method: 'GET', url: `https://${host}/v3/scopes`, headers });
    const json = parseJson(res.body);
    if (res.status < 200 || res.status >= 300) {
      const errors = json?.errors;
      const reason = Array.isArray(errors) ? str((errors[0] as { message?: unknown })?.message) : null;
      throw this.failure(res.status, 'SendGrid', reason, cred);
    }
    const scopes = Array.isArray(json?.scopes) ? (json.scopes as unknown[]) : [];
    if (!scopes.includes('mail.send')) {
      throw invalid(`La credencial "${cred.name}" de SendGrid no tiene el permiso Mail Send.`);
    }
    return `SendGrid aceptó la credencial "${cred.name}" con permiso de envío.`;
  }

  // ---- SMTP ----

  /**
   * Transport to the key's allowed host (the SMTP server), connected to an
   * address that passed the SSRF policy; TLS always (465) or STARTTLS
   * required (other ports), so the password never travels in clear.
   */
  private async smtpTransport(
    storeId: number,
    credentialName: string,
    user: string,
    port: number | undefined,
  ) {
    if (!credentialName?.trim()) {
      throw invalid('Elige la credencial del servidor SMTP.');
    }
    const p = port ?? SMTP_DEFAULT_PORT;
    if (!(SMTP_PORTS as readonly number[]).includes(p)) {
      throw invalid(`El puerto SMTP debe ser ${SMTP_PORTS.join(', ')}.`);
    }
    const u = user.trim();
    if (u === '' || u.length > 200 || CONTROL_CHARS.test(u)) {
      throw invalid('El usuario SMTP no es válido.');
    }
    const cred = await this.apiKey(storeId, credentialName.trim());
    const host = cred.meta.allowed_host.toLowerCase();
    let address: string;
    try {
      address = (await resolveAndVet(host, this.resolver))[0].address;
    } catch (e) {
      if (e instanceof WebhookUrlError) throw blockedError(e);
      throw new HttpCallError('network', `No se pudo resolver el servidor SMTP ${host}.`, true);
    }
    await this.account(storeId, cred, 'smtp', host);
    const transport = this.smtpTransportFactory({
      host: address,
      port: p,
      secure: p === 465,
      requireTLS: p !== 465,
      auth: { user: u, pass: cred.value },
      tls: { servername: host },
      connectionTimeout: TIMEOUT_MS,
      greetingTimeout: TIMEOUT_MS,
      socketTimeout: TIMEOUT_MS * 2,
    });
    return { transport, cred, host, user: u };
  }

  /** Maps a nodemailer failure: auth and 5xx are permanent, the rest retryable. */
  private smtpFailure(e: unknown, cred: ApiKeyCredential, host: string): HttpCallError {
    const err = e as { code?: string; responseCode?: number; response?: string; message?: string };
    const detail = maskSecrets(String(err?.response ?? err?.message ?? ''), [cred.value]).slice(0, 200);
    if (err?.code === 'EAUTH' || err?.responseCode === 535) {
      return invalid(`El servidor SMTP ${host} rechazó el usuario o la contraseña de "${cred.name}".`);
    }
    if (typeof err?.responseCode === 'number' && err.responseCode >= 500) {
      return invalid(`El servidor SMTP ${host} rechazó el correo (${err.responseCode}): ${detail}`);
    }
    return new HttpCallError(
      'network',
      `No se pudo enviar por el servidor SMTP ${host}${err?.code ? ` (${err.code})` : ''}.`,
      true,
    );
  }

  async smtpSend(
    storeId: number,
    credentialName: string,
    user: string,
    port: number | undefined,
    email: ConnectorEmail,
  ): Promise<{ message_id: string | null }> {
    const to = assertEmailAddress(email.to, 'Para');
    const fromRaw = email.from.trim() === '' ? user.trim() : email.from;
    const from = assertEmailAddress(fromRaw, 'De');
    const { transport, cred, host } = await this.smtpTransport(storeId, credentialName, user, port);
    try {
      const info = (await transport.sendMail({
        from,
        to,
        subject: email.subject,
        text: email.text,
        html: email.html,
      })) as { messageId?: unknown };
      return { message_id: str(info?.messageId) };
    } catch (e) {
      throw this.smtpFailure(e, cred, host);
    } finally {
      transport.close();
    }
  }

  /** «Probar»: connects and logs in (nothing is sent). */
  async smtpCheck(
    storeId: number,
    credentialName: string,
    user: string,
    port: number | undefined,
  ): Promise<string> {
    const { transport, cred, host, user: u } = await this.smtpTransport(
      storeId,
      credentialName,
      user,
      port,
    );
    try {
      await transport.verify();
      return `El servidor SMTP ${host} aceptó el usuario ${u}.`;
    } catch (e) {
      throw this.smtpFailure(e, cred, host);
    } finally {
      transport.close();
    }
  }
}

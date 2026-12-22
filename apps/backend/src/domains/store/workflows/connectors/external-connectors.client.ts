import { Injectable, Logger, Optional } from '@nestjs/common';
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
  requestNeverSent,
} from '../webhooks/webhook-transport';
import {
  ResolvedCredential,
  WorkflowSecretsService,
} from '../secrets/workflow-secrets.service';
import { WorkflowAuditService } from '../audit/workflow-audit.service';
import { WorkflowLimitsService } from '../limits/workflow-limits.service';
import { HttpCallError, blockedError, maskSecrets } from '../engine/actions/http.actions';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import type { EmailResult, EmailSendOptions } from '../../../../email/interfaces/email.interface';
import {
  DeliveryReasonCode,
  providerFailureReason,
} from '../../../../email/outbound-log/delivery-reason';
import { OutboundEmailRecorderService } from '../../../../email/outbound-log/outbound-email-recorder.service';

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
  // QUI-1225 (F6, batch 2).
  alegra: 'api.alegra.com',
  /** Envía uses api.envia.com and queries.envia.com (and their -test hosts): the key allows envia.com. */
  envia: 'envia.com',
  mercadopago: 'api.mercadopago.com',
} as const;
export type ConnectorService = keyof typeof CONNECTOR_HOSTS;

const SERVICE_LABEL: Record<ConnectorService | 'smtp', string> = {
  telegram: 'Telegram',
  google_sheets: 'Google Sheets',
  resend: 'Resend',
  sendgrid: 'SendGrid',
  smtp: 'SMTP',
  alegra: 'Alegra',
  envia: 'Envía',
  mercadopago: 'Mercado Pago',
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

/** Alegra API value: `correo:token` of Alegra → Configuración → Integraciones → API. */
const ALEGRA_TOKEN = /^[A-Za-z0-9]{6,128}$/;
const ALEGRA_BASE = 'https://api.alegra.com/api/v1';
/** Envía hosts by environment (the key's allowed host is envia.com). */
const ENVIA_HOSTS = {
  production: { api: 'api.envia.com', queries: 'queries.envia.com' },
  sandbox: { api: 'api-test.envia.com', queries: 'queries-test.envia.com' },
} as const;
export type EnviaEnvironment = keyof typeof ENVIA_HOSTS;
const ENVIA_CODE = /^[a-z0-9_-]{2,40}$/;
const ENVIA_STATE = /^[A-Za-z]{1,5}$/;
const ENVIA_POSTAL = /^[A-Za-z0-9-]{3,10}$/;
const ENVIA_PHONE = /^\+?[0-9 ()-]{7,20}$/;
/** Mercado Pago access token: production `APP_USR-...` or test `TEST-...`. */
/** Envía API token (envia.com → Desarrolladores). */
const ENVIA_TOKEN = /^[A-Za-z0-9._-]{10,512}$/;
const MP_TOKEN = /^(APP_USR|TEST)-[A-Za-z0-9-]{10,250}$/;
const MP_BASE = 'https://api.mercadopago.com';
/** External reference of a link (also what the status looks up). */
export const PAYMENT_REFERENCE = /^[A-Za-z0-9_.:-]{1,64}$/;

export interface AlegraContactInput {
  name: string;
  identificationType: string;
  identification: string;
  contactType: 'client' | 'provider';
  email?: string;
  phone?: string;
  address?: string;
  city?: string;
}

export interface AlegraInvoiceInput {
  clientId?: number;
  clientIdentification?: string;
  /** `taxId`: the Alegra tax of the line (the price is before taxes). */
  items: { id: number; quantity: number; price: number; taxId?: number }[];
  status: 'draft' | 'open';
  /** YYYY-MM-DD (the store's business day). */
  date: string;
  dueDate: string;
  dueDays: number;
  observations?: string;
}

/** A record created in an external system (`external_record` output). */
export interface ExternalRecord {
  id: string | null;
  number: string | null;
  total: number | null;
}

export interface EnviaAddress {
  name: string;
  phone: string;
  email?: string;
  street: string;
  city: string;
  state: string;
  postalCode: string;
}

export interface EnviaShipment {
  carrier: string;
  service?: string;
  origin: EnviaAddress;
  destination: EnviaAddress;
  weightKg: number;
  lengthCm: number;
  widthCm: number;
  heightCm: number;
  declaredValue: number;
  content: string;
  environment: EnviaEnvironment;
}

export interface EnviaRate {
  carrier: string;
  service: string;
  price: number;
  currency: string | null;
  days: string | null;
}

export interface EnviaGuide {
  tracking_number: string | null;
  tracking_url: string | null;
  label_url: string | null;
  price: number | null;
  carrier: string;
  service: string;
}

export interface MercadoPagoPayment {
  status: string;
  paid: boolean;
  amount: number | null;
  transaction_id: string | null;
}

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

/** The store's own account is wrong (sender, user, credential): a definitive `invalid`. */
class StoreAccountError extends HttpCallError {
  constructor(message: string) {
    super('invalid', message, false);
  }
}
const invalidAccount = (message: string) => new StoreAccountError(message);

/** QUI-1279: `crm_messages.provider` of an email sent with the store's own account. */
const EMAIL_PROVIDER_COLUMN = {
  smtp: 'smtp_email',
  resend: 'resend_email',
  sendgrid: 'sendgrid_email',
} as const;

/** QUI-1279: why the send failed, as «Correos enviados» shows it. */
function emailFailureReason(e: unknown): DeliveryReasonCode {
  if (e instanceof VendixHttpException && e.errorCode === ErrorCodes.WORKFLOW_PLAN_LIMIT_REACHED.code) {
    return 'plan_limit';
  }
  if (e instanceof HttpCallError) {
    if (e.unconfirmed) return 'send_unconfirmed';
    if (e.retryable) return 'store_account_unavailable';
    if (e instanceof StoreAccountError || e.kind === 'secret' || e.kind === 'blocked') {
      return 'store_account_error';
    }
  }
  return providerFailureReason(e instanceof Error ? e.message : undefined);
}

/**
 * The service may have done it and cannot drop a repeat (no idempotency key):
 * definitive, a person checks in the service before repeating.
 */
const unconfirmed = (kind: 'timeout' | 'network', label: string, why: string) =>
  new HttpCallError(
    kind,
    `${label} ${why}: no se pudo confirmar; revisa antes de repetir.`,
    false,
    true,
  );

/** A 2xx whose body was cut: the service did it, its data is lost. */
const unreadable = (label: string) =>
  unconfirmed('network', label, 'aceptó la llamada pero su respuesta llegó incompleta');

/** nodemailer failures that happen before the message is handed to the server. */
const SMTP_SETUP_TIMEOUTS = ['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT'];
const SMTP_CONNECT_CODES = [
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EDNS',
  'ETLS',
];
const SMTP_SETUP_COMMANDS = ['EHLO', 'HELO', 'STARTTLS', 'MAIL FROM', 'RCPT TO'];

/** Validates one email address (`a@b.co` or `Nombre <a@b.co>`). */
export function assertEmailAddress(value: string, label: string, fail = invalid): string {
  const v = value.trim();
  if (EMAIL_ADDRESS.test(v) || NAMED_ADDRESS.test(v)) return v;
  throw fail(`${label}: "${v.slice(0, 60)}" no es un correo válido.`);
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
const num = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};
/** An id the service gave back (number or string), as text. */
const idText = (v: unknown): string | null =>
  typeof v === 'number' && Number.isFinite(v) ? String(v) : str(v);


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
  private readonly logger = new Logger(ExternalConnectorsClient.name);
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
    @Optional() private readonly emailRecorder?: OutboundEmailRecorderService,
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
      throw invalidAccount(`La credencial "${cred.name}" contiene caracteres de control.`);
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

  /**
   * One https request to a vetted host; network failures are retryable, masked.
   * `once` names the service of a call that creates something and cannot be
   * repeated safely: there, a failure after sending is unconfirmed.
   */
  private async send(
    cred: ApiKeyCredential,
    req: { method: string; url: string; headers?: Record<string, string>; body?: string },
    once?: string,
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
      if (once && !requestNeverSent(e)) {
        throw e instanceof OutboundTimeoutError
          ? unconfirmed('timeout', once, `no respondió en ${TIMEOUT_MS / 1000} segundos`)
          : unconfirmed('network', once, 'cortó la conexión antes de responder');
      }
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

  /**
   * 429/5xx/408: try again later; any other non-2xx: permanent, with the service's
   * reason. With `once`, a 5xx/408 may come after the effect: unconfirmed.
   */
  private failure(
    status: number,
    label: string,
    reason: string | null,
    cred: ApiKeyCredential,
    once = false,
  ): HttpCallError {
    const detail = reason ? `: ${maskSecrets(reason, [cred.value]).slice(0, 300)}` : '';
    if (once && (status >= 500 || status === 408)) {
      return unconfirmed('network', label, `respondió con error ${status}${detail.slice(0, 180)}`);
    }
    if (status >= 500 || status === 429 || status === 408) {
      return new HttpCallError('network', `${label} respondió con error ${status}${detail}.`, true);
    }
    if (status === 401 || status === 403) {
      return invalidAccount(`${label} rechazó la credencial "${cred.name}" (${status})${detail}.`);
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
    const res = await this.send(
      cred,
      {
        method: 'POST',
        url,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text }),
      },
      'Telegram',
    );
    const json = parseJson(res.body);
    if (res.status >= 200 && res.status < 300 && !json) throw unreadable('Telegram');
    if (res.status < 200 || res.status >= 300 || json?.ok !== true) {
      throw this.failure(res.status >= 300 ? res.status : 400, 'Telegram', str(json?.description), cred, true);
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
    const label = 'Google Sheets';
    // A ping writes nothing.
    const once = payload.action !== 'ping';
    let res = await this.send(
      cred,
      {
        method: 'POST',
        url,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      once ? label : undefined,
    );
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
      // The script already ran: whatever fails from here, the row may be there.
      const output = { method: 'GET', url: next.toString() };
      res = once
        ? await this.send(cred, output).catch(() => {
            throw unconfirmed('network', label, 'no entregó su respuesta');
          })
        : await this.send(cred, output);
      if (once && (res.status < 200 || res.status >= 300)) {
        throw unconfirmed('network', label, `respondió con error ${res.status}`);
      }
    }
    if (res.status < 200 || res.status >= 300) {
      throw this.failure(res.status, label, null, cred, once);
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

  // ---- Email with the store's own account ----

  /**
   * QUI-1279: every email sent here goes through this member, so it lands in
   * «Correos enviados» like the ones of `EmailService`. Same golden rule:
   * recording is fire and forget; it never delays, fails nor repeats a send,
   * and the caller gets the very same result or error.
   */
  private async recorded<T>(
    service: keyof typeof EMAIL_PROVIDER_COLUMN,
    email: ConnectorEmail,
    options: EmailSendOptions | undefined,
    send: () => Promise<T>,
    messageId: (sent: T) => string | null,
  ): Promise<T> {
    let sent: T;
    try {
      sent = await send();
    } catch (e) {
      this.recordEmail(service, email, options, {
        success: false,
        error: e instanceof Error ? e.message : String(e),
        failureReason: emailFailureReason(e),
      });
      throw e;
    }
    const id = messageId(sent) ?? undefined;
    this.recordEmail(service, email, options, {
      success: true,
      messageId: id,
      // SMTP only knows the RFC Message-ID; the APIs give their own id.
      ...(service === 'smtp' ? {} : { providerMessageId: id }),
    });
    return sent;
  }

  private recordEmail(
    service: keyof typeof EMAIL_PROVIDER_COLUMN,
    email: ConnectorEmail,
    options: EmailSendOptions | undefined,
    result: EmailResult,
  ): void {
    const context = options?.outbound_log;
    if (!context || !this.emailRecorder) return;
    const failed = (e: unknown) =>
      this.logger.error(
        `Outbound email record failed (${service}): ${e instanceof Error ? e.message : String(e)}`,
      );
    try {
      void Promise.resolve(
        this.emailRecorder.capture(
          {
            context,
            provider: EMAIL_PROVIDER_COLUMN[service],
            to: email.to,
            subject: email.subject,
            html: email.html,
            text: email.text,
            attachments: [],
          },
          result,
        ),
      ).catch(failed);
    } catch (e) {
      failed(e);
    }
  }

  // ---- Resend / SendGrid ----

  /** `options.outbound_log`: inbox context of the email (QUI-1279). */
  async emailApiSend(
    storeId: number,
    provider: EmailApiProvider,
    credentialName: string | undefined,
    email: ConnectorEmail,
    idempotencyKey?: string,
    options?: EmailSendOptions,
  ): Promise<{ id: string | null }> {
    return this.recorded(
      provider,
      email,
      options,
      () => this.deliverEmailApi(storeId, provider, credentialName, email, idempotencyKey),
      (sent) => sent.id,
    );
  }

  private async deliverEmailApi(
    storeId: number,
    provider: EmailApiProvider,
    credentialName: string | undefined,
    email: ConnectorEmail,
    idempotencyKey?: string,
  ): Promise<{ id: string | null }> {
    const from = assertEmailAddress(email.from, 'De', invalidAccount);
    const to = assertEmailAddress(email.to, 'Para');
    const cred = await this.credential(storeId, credentialName, provider);
    const host = CONNECTOR_HOSTS[provider];
    await this.account(storeId, cred, provider, host);
    if (provider === 'resend') {
      // With the key Resend drops the repeat, so it may be retried; an AI tool has none.
      const once = !idempotencyKey;
      const res = await this.send(
        cred,
        {
          method: 'POST',
          url: `https://${host}/emails`,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cred.value}`,
            ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
          },
          body: JSON.stringify({ from, to: [to], subject: email.subject, html: email.html, text: email.text }),
        },
        once ? 'Resend' : undefined,
      );
      const json = parseJson(res.body);
      if (res.status < 200 || res.status >= 300) {
        throw this.failure(res.status, 'Resend', str(json?.message), cred, once);
      }
      return { id: str(json?.id) };
    }
    const named = NAMED_ADDRESS.exec(from);
    const res = await this.send(
      cred,
      {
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
      },
      'SendGrid',
    );
    if (res.status < 200 || res.status >= 300) {
      const errors = parseJson(res.body)?.errors;
      const reason = Array.isArray(errors) ? str((errors[0] as { message?: unknown })?.message) : null;
      throw this.failure(res.status, 'SendGrid', reason, cred, true);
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
      throw invalidAccount('Elige la credencial del servidor SMTP.');
    }
    const p = port ?? SMTP_DEFAULT_PORT;
    if (!(SMTP_PORTS as readonly number[]).includes(p)) {
      throw invalidAccount(`El puerto SMTP debe ser ${SMTP_PORTS.join(', ')}.`);
    }
    const u = user.trim();
    if (u === '' || u.length > 200 || CONTROL_CHARS.test(u)) {
      throw invalidAccount('El usuario SMTP no es válido.');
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

  /**
   * Maps a nodemailer failure: auth and 5xx are permanent, the rest retryable.
   * Sending, only a failure known to be before the message, or the server's own
   * «try later» (4xx), is retryable: the rest may have delivered the email.
   */
  private smtpFailure(e: unknown, cred: ApiKeyCredential, host: string, sending = false): HttpCallError {
    const err = e as {
      code?: string;
      originalCode?: string;
      timeoutType?: string;
      command?: string;
      responseCode?: number;
      response?: string;
      message?: string;
    };
    const detail = maskSecrets(String(err?.response ?? err?.message ?? ''), [cred.value]).slice(0, 200);
    if (err?.code === 'EAUTH' || err?.responseCode === 535) {
      return invalidAccount(`El servidor SMTP ${host} rechazó el usuario o la contraseña de "${cred.name}".`);
    }
    if (typeof err?.responseCode === 'number' && err.responseCode >= 500) {
      return invalid(`El servidor SMTP ${host} rechazó el correo (${err.responseCode}): ${detail}`);
    }
    const notDelivered =
      (typeof err?.responseCode === 'number' && err.responseCode >= 400) ||
      SMTP_SETUP_TIMEOUTS.includes(err?.timeoutType ?? '') ||
      SMTP_CONNECT_CODES.includes(err?.originalCode ?? '') ||
      SMTP_CONNECT_CODES.includes(err?.code ?? '') ||
      SMTP_SETUP_COMMANDS.includes(err?.command ?? '');
    if (sending && !notDelivered) {
      return unconfirmed('network', `El servidor SMTP ${host}`, 'cortó o no respondió durante el envío');
    }
    return new HttpCallError(
      'network',
      `No se pudo enviar por el servidor SMTP ${host}${err?.code ? ` (${err.code})` : ''}.`,
      true,
    );
  }

  /** `options.outbound_log`: inbox context of the email (QUI-1279). */
  async smtpSend(
    storeId: number,
    credentialName: string,
    user: string,
    port: number | undefined,
    email: ConnectorEmail,
    options?: EmailSendOptions,
  ): Promise<{ message_id: string | null }> {
    return this.recorded(
      'smtp',
      email,
      options,
      () => this.deliverSmtp(storeId, credentialName, user, port, email),
      (sent) => sent.message_id,
    );
  }

  private async deliverSmtp(
    storeId: number,
    credentialName: string,
    user: string,
    port: number | undefined,
    email: ConnectorEmail,
  ): Promise<{ message_id: string | null }> {
    const to = assertEmailAddress(email.to, 'Para');
    const fromRaw = email.from.trim() === '' ? user.trim() : email.from;
    const from = assertEmailAddress(fromRaw, 'De', invalidAccount);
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
      throw this.smtpFailure(e, cred, host, true);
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

  // ---- Alegra (QUI-1225 F6, batch 2) ----

  /** `Basic base64(correo:token)`, after checking the stored value's shape. */
  private alegraAuth(cred: ApiKeyCredential): string {
    const v = cred.value.trim();
    const at = v.lastIndexOf(':');
    if (at < 1 || !EMAIL_ADDRESS.test(v.slice(0, at)) || !ALEGRA_TOKEN.test(v.slice(at + 1))) {
      throw invalid(
        `La credencial "${cred.name}" debe guardar el correo y el token de la API de Alegra así: correo@tienda.co:token.`,
      );
    }
    return `Basic ${Buffer.from(v).toString('base64')}`;
  }

  /** One Alegra call (a POST creates a record); a non-2xx answer fails with Alegra's message. */
  private async alegraCall(
    storeId: number,
    cred: ApiKeyCredential,
    method: string,
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    const auth = this.alegraAuth(cred);
    await this.account(storeId, cred, 'alegra', CONNECTOR_HOSTS.alegra);
    const once = method === 'POST';
    const res = await this.send(
      cred,
      {
        method,
        url: `${ALEGRA_BASE}${path}`,
        headers: { Authorization: auth, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      },
      once ? 'Alegra' : undefined,
    );
    let json: unknown = null;
    try {
      json = JSON.parse(res.body);
    } catch {
      json = null;
    }
    if (res.status < 200 || res.status >= 300) {
      const reason = json && typeof json === 'object' ? str((json as { message?: unknown }).message) : null;
      throw this.failure(res.status, 'Alegra', reason, cred, once);
    }
    return json;
  }

  /** Creates a contact (tercero); returns its Alegra id. */
  async alegraCreateContact(
    storeId: number,
    credentialName: string | undefined,
    contact: AlegraContactInput,
  ): Promise<ExternalRecord> {
    const name = contact.name.trim();
    const identification = contact.identification.trim();
    if (name === '' || name.length > 150 || CONTROL_CHARS.test(name)) {
      throw invalid('El nombre del tercero no es válido.');
    }
    if (!/^[A-Za-z0-9-]{3,20}$/.test(identification)) {
      throw invalid(`El documento "${identification.slice(0, 30)}" no es válido (solo números, letras y guion).`);
    }
    const email = contact.email?.trim() ? assertEmailAddress(contact.email, 'Correo') : undefined;
    const legal = contact.identificationType === 'NIT';
    const [firstName, ...rest] = name.split(/\s+/);
    const body: Record<string, unknown> = {
      ...(legal
        ? { name }
        : { name, nameObject: { firstName, lastName: rest.join(' ') || firstName } }),
      identificationObject: { type: contact.identificationType, number: identification },
      kindOfPerson: legal ? 'LEGAL_ENTITY' : 'PERSON_ENTITY',
      type: [contact.contactType],
      ...(email ? { email } : {}),
      ...(contact.phone?.trim() ? { phonePrimary: contact.phone.trim().slice(0, 30) } : {}),
      ...(contact.address?.trim() || contact.city?.trim()
        ? {
            address: {
              ...(contact.address?.trim() ? { address: contact.address.trim().slice(0, 200) } : {}),
              ...(contact.city?.trim() ? { city: contact.city.trim().slice(0, 100) } : {}),
            },
          }
        : {}),
    };
    const cred = await this.credential(storeId, credentialName, 'alegra');
    const json = (await this.alegraCall(storeId, cred, 'POST', '/contacts', body)) as Record<string, unknown> | null;
    return { id: idText(json?.id), number: null, total: null };
  }

  /** Alegra id of the contact with that document, or a permanent error. */
  private async alegraContactId(storeId: number, cred: ApiKeyCredential, identification: string): Promise<number> {
    const doc = identification.trim();
    if (!/^[A-Za-z0-9-]{3,20}$/.test(doc)) {
      throw invalid(`El documento del cliente "${doc.slice(0, 30)}" no es válido.`);
    }
    const json = await this.alegraCall(
      storeId,
      cred,
      'GET',
      `/contacts?identification=${encodeURIComponent(doc)}&limit=1`,
    );
    const first = Array.isArray(json) ? (json[0] as { id?: unknown } | undefined) : undefined;
    const id = num(first?.id);
    if (id === null) throw invalid(`No hay un tercero en Alegra con el documento ${doc}.`);
    return id;
  }

  /** Creates a sales invoice (not stamped: Vendix issues its own DIAN invoice). */
  async alegraCreateInvoice(
    storeId: number,
    credentialName: string | undefined,
    invoice: AlegraInvoiceInput,
  ): Promise<ExternalRecord> {
    if (invoice.items.length === 0) throw invalid('La factura no tiene ítems.');
    if (invoice.items.length > 100) throw invalid('Una factura admite máximo 100 ítems.');
    if ((invoice.clientId === undefined) === !invoice.clientIdentification?.trim()) {
      throw invalid('Indica el cliente de Alegra por su id o por su documento (solo uno de los dos).');
    }
    const cred = await this.credential(storeId, credentialName, 'alegra');
    const clientId =
      invoice.clientId ?? (await this.alegraContactId(storeId, cred, invoice.clientIdentification as string));
    const json = (await this.alegraCall(storeId, cred, 'POST', '/invoices', {
      date: invoice.date,
      dueDate: invoice.dueDate,
      client: { id: clientId },
      items: invoice.items.map((it) => ({
        id: it.id,
        quantity: it.quantity,
        price: it.price,
        ...(it.taxId !== undefined ? { tax: [{ id: it.taxId }] } : {}),
      })),
      status: invoice.status,
      paymentForm: invoice.dueDays > 0 ? 'CREDIT' : 'CASH',
      ...(invoice.observations ? { observations: invoice.observations } : {}),
    })) as Record<string, unknown> | null;
    const template = json?.numberTemplate as { fullNumber?: unknown; number?: unknown } | undefined;
    return {
      id: idText(json?.id),
      number: idText(template?.fullNumber) ?? idText(template?.number),
      total: num(json?.total),
    };
  }

  /** «Probar»: the company of the Alegra account (nothing is created). */
  async alegraCheck(storeId: number, credentialName: string | undefined): Promise<string> {
    const cred = await this.credential(storeId, credentialName, 'alegra');
    const json = (await this.alegraCall(storeId, cred, 'GET', '/company')) as Record<string, unknown> | null;
    const company = str(json?.name);
    return company
      ? `Alegra aceptó la credencial "${cred.name}" de la empresa «${company}».`
      : `Alegra aceptó la credencial "${cred.name}".`;
  }

  // ---- Envía (QUI-1225 F6, batch 2) ----

  private enviaAddress(a: EnviaAddress, label: string): Record<string, unknown> {
    const text = (v: string, field: string, max: number) => {
      const t = v.trim();
      if (t === '' || t.length > max || CONTROL_CHARS.test(t)) throw invalid(`${label}: ${field} no es válido.`);
      return t;
    };
    const state = a.state.trim().toUpperCase();
    if (!ENVIA_STATE.test(state)) {
      throw invalid(`${label}: el departamento debe ser su código de Envía (p. ej. DC, AN, VA).`);
    }
    const postal = a.postalCode.trim();
    if (!ENVIA_POSTAL.test(postal)) throw invalid(`${label}: el código postal "${postal.slice(0, 12)}" no es válido.`);
    const phone = a.phone.trim();
    if (!ENVIA_PHONE.test(phone)) throw invalid(`${label}: el teléfono "${phone.slice(0, 20)}" no es válido.`);
    const email = a.email?.trim() ? assertEmailAddress(a.email, `${label}: correo`) : undefined;
    return {
      name: text(a.name, 'el nombre', 100),
      phone,
      ...(email ? { email } : {}),
      street: text(a.street, 'la dirección', 200),
      number: '',
      city: text(a.city, 'la ciudad', 100),
      state,
      country: 'CO',
      postalCode: postal,
    };
  }

  /** Request body of a rate or a label (the same shipment). */
  private enviaBody(s: EnviaShipment, service?: string): Record<string, unknown> {
    const carrier = s.carrier.trim().toLowerCase();
    if (!ENVIA_CODE.test(carrier)) {
      throw invalid(`La transportadora "${s.carrier.slice(0, 40)}" no es válida (usa su código de Envía, p. ej. coordinadora).`);
    }
    if (service !== undefined && !ENVIA_CODE.test(service)) {
      throw invalid(`El servicio "${service.slice(0, 40)}" no es válido (usa su código de Envía).`);
    }
    if (!(s.weightKg > 0 && s.weightKg <= 1000)) throw invalid('El peso debe estar entre 0,1 y 1000 kg.');
    return {
      origin: this.enviaAddress(s.origin, 'Remitente'),
      destination: this.enviaAddress(s.destination, 'Destinatario'),
      packages: [
        {
          content: s.content.trim().slice(0, 100) || 'Mercancía',
          amount: 1,
          type: 'box',
          weight: s.weightKg,
          weightUnit: 'KG',
          lengthUnit: 'CM',
          dimensions: { length: s.lengthCm, width: s.widthCm, height: s.heightCm },
          insurance: 0,
          declaredValue: s.declaredValue,
        },
      ],
      shipment: { carrier, type: 1, ...(service ? { service } : {}) },
      settings: { currency: 'COP', printFormat: 'PDF', printSize: 'STOCK_4X6' },
    };
  }

  /** One Envía call (`once`: it creates the label); Envía may answer 200 with `meta: "error"`. */
  private async enviaCall(
    storeId: number,
    cred: ApiKeyCredential,
    url: string,
    body?: Record<string, unknown>,
    once = false,
  ): Promise<Record<string, unknown>> {
    const token = cred.value.trim();
    if (!ENVIA_TOKEN.test(token)) {
      throw invalid(`La credencial "${cred.name}" no parece un token de la API de Envía (letras, números, punto o guion).`);
    }
    await this.account(storeId, cred, 'envia', CONNECTOR_HOSTS.envia);
    const res = await this.send(
      cred,
      {
        method: body ? 'POST' : 'GET',
        url,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      },
      once ? 'Envía' : undefined,
    );
    const json = parseJson(res.body);
    const error = json?.error as { message?: unknown; description?: unknown } | undefined;
    const reason = str(error?.message) ?? str(error?.description) ?? str(json?.message);
    if (res.status < 200 || res.status >= 300) throw this.failure(res.status, 'Envía', reason, cred, once);
    if (once && !json) throw unreadable('Envía');
    if (!json || json.meta === 'error') throw this.failure(400, 'Envía', reason, cred);
    return json;
  }

  private enviaRates(json: Record<string, unknown>): EnviaRate[] {
    const data = Array.isArray(json.data) ? (json.data as Record<string, unknown>[]) : [];
    const rates: EnviaRate[] = [];
    for (const r of data) {
      const price = num(r.totalPrice);
      const service = str(r.service);
      if (price === null || !service) continue;
      const diff = num((r.deliveryDate as { dateDifference?: unknown } | undefined)?.dateDifference);
      rates.push({
        carrier: str(r.carrier) ?? '',
        service,
        price,
        currency: str(r.currency),
        days: diff !== null ? String(diff) : str(r.deliveryEstimate),
      });
    }
    return rates.sort((a, b) => a.price - b.price);
  }

  /** Rates of the carrier, cheapest first (only `service` when given). */
  async enviaQuote(
    storeId: number,
    credentialName: string | undefined,
    shipment: EnviaShipment,
  ): Promise<EnviaRate[]> {
    const cred = await this.credential(storeId, credentialName, 'envia');
    return this.enviaRatesWith(storeId, cred, shipment);
  }

  private async enviaRatesWith(storeId: number, cred: ApiKeyCredential, shipment: EnviaShipment): Promise<EnviaRate[]> {
    const service = shipment.service?.trim().toLowerCase() || undefined;
    const body = this.enviaBody(shipment, service);
    const host = ENVIA_HOSTS[shipment.environment].api;
    const rates = this.enviaRates(await this.enviaCall(storeId, cred, `https://${host}/ship/rate/`, body));
    const chosen = service ? rates.filter((r) => r.service === service) : rates;
    if (chosen.length === 0) {
      throw invalid(
        service
          ? `Envía no tiene el servicio "${service}" de ${(body.shipment as { carrier: string }).carrier} para ese envío.`
          : 'Envía no devolvió tarifas para ese envío con esa transportadora.',
      );
    }
    return chosen;
  }

  /**
   * Creates the label with the chosen service of the carrier; without one it
   * first quotes (a second call, with the same credential) and takes the cheapest.
   */
  async enviaCreateGuide(
    storeId: number,
    credentialName: string | undefined,
    shipment: EnviaShipment,
  ): Promise<EnviaGuide> {
    const cred = await this.credential(storeId, credentialName, 'envia');
    const service =
      shipment.service?.trim().toLowerCase() || (await this.enviaRatesWith(storeId, cred, shipment))[0].service;
    const body = this.enviaBody(shipment, service);
    const host = ENVIA_HOSTS[shipment.environment].api;
    const json = await this.enviaCall(storeId, cred, `https://${host}/ship/generate/`, body, true);
    const first = (Array.isArray(json.data) ? json.data[0] : undefined) as Record<string, unknown> | undefined;
    if (!first) throw invalid('Envía no devolvió la guía creada.');
    return {
      tracking_number: idText(first.trackingNumber),
      tracking_url: str(first.trackUrl),
      label_url: str(first.label),
      price: num(first.totalPrice),
      carrier: str(first.carrier) ?? (body.shipment as { carrier: string }).carrier,
      service: str(first.service) ?? service,
    };
  }

  /** «Probar»: the carriers the account can use in Colombia (nothing is created). */
  async enviaCheck(
    storeId: number,
    credentialName: string | undefined,
    environment: EnviaEnvironment,
  ): Promise<string> {
    const cred = await this.credential(storeId, credentialName, 'envia');
    const host = ENVIA_HOSTS[environment].queries;
    const json = await this.enviaCall(storeId, cred, `https://${host}/carrier?country_code=CO`);
    const count = Array.isArray(json.data) ? json.data.length : 0;
    const env = environment === 'sandbox' ? 'pruebas' : 'producción';
    return `Envía aceptó la credencial "${cred.name}" (ambiente de ${env}, ${count} transportadora(s) en Colombia).`;
  }

  // ---- Mercado Pago (QUI-1225 F6, batch 2) ----

  private mpAuth(cred: ApiKeyCredential): { Authorization: string } {
    const v = cred.value.trim();
    if (!MP_TOKEN.test(v)) {
      throw invalid(
        `La credencial "${cred.name}" no parece un access token de Mercado Pago (se ve como APP_USR-... o TEST-...).`,
      );
    }
    return { Authorization: `Bearer ${v}` };
  }

  private async mpCall(
    storeId: number,
    cred: ApiKeyCredential,
    method: string,
    path: string,
    body?: Record<string, unknown>,
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    const auth = this.mpAuth(cred);
    await this.account(storeId, cred, 'mercadopago', CONNECTOR_HOSTS.mercadopago);
    // With the key Mercado Pago drops the repeat, so it may be retried; an AI tool has none.
    const once = method === 'POST' && !idempotencyKey;
    const res = await this.send(
      cred,
      {
        method,
        url: `${MP_BASE}${path}`,
        headers: {
          ...auth,
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(idempotencyKey ? { 'X-Idempotency-Key': idempotencyKey } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      },
      once ? 'Mercado Pago' : undefined,
    );
    const json = parseJson(res.body);
    if (res.status < 200 || res.status >= 300) {
      throw this.failure(res.status, 'Mercado Pago', str(json?.message) ?? str(json?.error), cred, once);
    }
    if (!json) throw invalid('Mercado Pago no respondió JSON.');
    return json;
  }

  /** Checkout Pro preference: its link (the sandbox one with a TEST- token). */
  async mercadoPagoCreateLink(
    storeId: number,
    credentialName: string | undefined,
    link: { title: string; amount: number; reference: string; payerEmail?: string },
    idempotencyKey?: string,
  ): Promise<{ url: string; id: string | null }> {
    const title = link.title.trim();
    if (title === '' || title.length > 250 || CONTROL_CHARS.test(title)) throw invalid('El concepto no es válido.');
    if (!(link.amount > 0)) throw invalid('El valor del link debe ser mayor que cero.');
    if (!PAYMENT_REFERENCE.test(link.reference)) {
      throw invalid(`La referencia "${link.reference.slice(0, 40)}" no es válida (letras, números, guion, punto).`);
    }
    const payer = link.payerEmail?.trim() ? assertEmailAddress(link.payerEmail, 'Correo del pagador') : undefined;
    const cred = await this.credential(storeId, credentialName, 'mercadopago');
    const json = await this.mpCall(
      storeId,
      cred,
      'POST',
      '/checkout/preferences',
      {
        items: [{ title, quantity: 1, unit_price: link.amount }],
        external_reference: link.reference,
        ...(payer ? { payer: { email: NAMED_ADDRESS.exec(payer)?.[2] ?? payer } } : {}),
      },
      idempotencyKey,
    );
    const test = cred.value.trim().startsWith('TEST-');
    const url = (test ? str(json.sandbox_init_point) : null) ?? str(json.init_point);
    if (!url) throw invalid('Mercado Pago no devolvió el link de pago.');
    return { url, id: idText(json.id) };
  }

  private mpPayment(p: Record<string, unknown>): MercadoPagoPayment {
    const status = str(p.status) ?? 'unknown';
    return {
      status,
      paid: status === 'approved',
      amount: num(p.transaction_amount),
      transaction_id: idText(p.id),
    };
  }

  /**
   * A payment of the account: by id, or the latest of a reference (an approved
   * one wins). No payment yet for the reference = `pending` without a transaction.
   */
  async mercadoPagoPaymentStatus(
    storeId: number,
    credentialName: string | undefined,
    query: { reference?: string; paymentId?: string },
  ): Promise<MercadoPagoPayment> {
    const reference = query.reference?.trim();
    const paymentId = query.paymentId?.trim();
    if (!reference === !paymentId) {
      throw invalid('Indica la referencia o el número de pago de Mercado Pago (solo uno de los dos).');
    }
    if (paymentId && !/^\d{1,20}$/.test(paymentId)) {
      throw invalid(`El pago de Mercado Pago "${paymentId.slice(0, 30)}" no es válido (solo números).`);
    }
    if (reference && !PAYMENT_REFERENCE.test(reference)) {
      throw invalid(`La referencia "${reference.slice(0, 40)}" no es válida.`);
    }
    const cred = await this.credential(storeId, credentialName, 'mercadopago');
    if (paymentId) {
      return this.mpPayment(await this.mpCall(storeId, cred, 'GET', `/v1/payments/${paymentId}`));
    }
    const json = await this.mpCall(
      storeId,
      cred,
      'GET',
      `/v1/payments/search?external_reference=${encodeURIComponent(reference as string)}&sort=date_created&criteria=desc&limit=20`,
    );
    const results = Array.isArray(json.results) ? (json.results as Record<string, unknown>[]) : [];
    const chosen = results.find((r) => r.status === 'approved') ?? results[0];
    return chosen ? this.mpPayment(chosen) : { status: 'pending', paid: false, amount: null, transaction_id: null };
  }

  /** «Probar»: the account of the token (nothing is created). */
  async mercadoPagoCheck(storeId: number, credentialName: string | undefined): Promise<string> {
    const cred = await this.credential(storeId, credentialName, 'mercadopago');
    const json = await this.mpCall(storeId, cred, 'GET', '/users/me');
    const nickname = str(json.nickname);
    const env = cred.value.trim().startsWith('TEST-') ? 'pruebas' : 'producción';
    return `Mercado Pago aceptó la credencial "${cred.name}"${nickname ? ` de la cuenta ${nickname}` : ''} (ambiente de ${env}).`;
  }
}

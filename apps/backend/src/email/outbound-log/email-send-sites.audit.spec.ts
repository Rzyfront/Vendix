import { readdirSync, readFileSync } from 'fs';
import { join, relative, sep } from 'path';
import type { OutboundEmailOrigin } from '../interfaces/email.interface';

/**
 * QUI-1198 (S3, S4.3): audit of every email send of the backend. Each call to
 * a send method of `EmailService` must be classified here:
 *
 * - REGISTERED: an email to a store customer. Its call carries the inbox
 *   context (`outbound_log`, or a helper / `OutboundEmailContext.run` whose
 *   name says so) or, when `contextIn` is given, that member of the same file
 *   builds it and hands it to the call.
 * - EXCLUDED: internal (store staff), Vendix to the store, platform or
 *   diagnostics. They must NOT carry the inbox context.
 * - WRAPPERS: a class calling its own private `sendEmail` (the real send is
 *   classified in that private member).
 *
 * A new send that is in none of the lists fails this spec: decide whether a
 * customer of the store receives it (then pass `outbound_log`) or not (then
 * add it to EXCLUDED with the reason).
 */

const SRC = join(__dirname, '..', '..');
/**
 * Public methods of `EmailService` that send an email. r9 H15: the list is
 * checked against the class itself (see «every public method of
 * EmailService is a known send or a known non-send»), so a new public method
 * cannot escape this audit.
 */
const SEND_METHODS = [
  'sendEmail',
  'sendEmailWithAttachments',
  'sendVerificationEmail',
  'sendPasswordResetEmail',
  'sendWelcomeEmail',
  'sendInvitationEmail',
] as const;
/** Public methods of `EmailService` that never send (configuration). */
const NON_SEND_METHODS = [
  'onModuleInit',
  'getProviderName',
  'isConfigured',
] as const;
/**
 * QUI-1279: sends with the store's own account (SMTP, Resend, SendGrid). They
 * do not go through `EmailService`, but follow the very same rules: each call
 * is classified below and a customer send carries `outbound_log`.
 */
const CONNECTORS_CLIENT = 'domains/store/workflows/connectors/external-connectors.client.ts';
const CONNECTOR_SEND_METHODS = ['emailApiSend', 'smtpSend'] as const;
const SEND_CALL = new RegExp(`\\.(${[...SEND_METHODS, ...CONNECTOR_SEND_METHODS].join('|')})\\(`, 'g');

/** Public members of a class source (2-space indentation, not private/protected). */
function publicMethods(source: string): string[] {
  return [
    ...source.matchAll(/^ {2}(?:public\s+)?(?:async\s+)?([A-Za-z_]\w*)\s*(?:<[^>]*>)?\(/gm),
  ]
    .map((match) => match[1])
    .filter((name) => name !== 'constructor' && !STATEMENT_KEYWORDS.has(name));
}
/** Statements of top-level helpers (2-space bodies) that look like calls. */
const STATEMENT_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function']);
const CONTEXT_MARK = /outbound_?log|OutboundEmailContext\.run/i;
/**
 * r5 H12: a REGISTERED call must hand a context, not a literal nothing. The
 * mark is searched with comments removed, so a comment that says
 * `outbound_log` does not count, and `outbound_log: null | undefined | false`
 * fails.
 */
const NULL_CONTEXT = /outbound_?log\w*\s*:\s*(null|undefined|false)\b/i;

/** Source without line and block comments (string contents are kept). */
function withoutComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1');
}

/** True when the text hands the inbox a real (non-null) context. */
function carriesContext(text: string): boolean {
  const code = withoutComments(text);
  return CONTEXT_MARK.test(code) && !NULL_CONTEXT.test(code);
}

/** The send layer itself: providers and EmailService internals. */
const INTERNAL_PREFIXES = ['email/providers/', 'email/email.service.ts'];

interface Site {
  file: string;
  member: string;
}
interface RegisteredSite extends Site {
  /** Number of sends of the member (all of them must be recorded). */
  calls: number;
  /** Member of the same file that builds the inbox context for the call. */
  contextIn?: string;
  /**
   * r6 H6: every origin the site can record, exactly: the quoted origins of
   * its member plus those of `originIn` (helpers that build the context; a
   * function or member, in the same file unless `file` is given). An origin
   * `direct` must come with `sent_by_user_id` (or a CRM row id).
   */
  origins: OutboundEmailOrigin[];
  originIn?: Array<{ file?: string; member: string }>;
}
interface ExcludedSite extends Site {
  /**
   * Exact number of sends, also for `member: '*'` (a whole file): one more
   * send in that file fails «exact number of sends» until it is classified.
   */
  calls: number;
  reason: string;
}

const REGISTERED_SEND_SITES: RegisteredSite[] = [
  { file: 'domains/store/invoicing/delivery/invoice-delivery.service.ts', member: 'deliver', calls: 2 , origins: ['direct', 'notification'] },
  { file: 'domains/store/quotations/quotations.service.ts', member: 'sendQuotationEmail', calls: 1 , origins: ['direct'] },
  { file: 'domains/store/notifications/notifications-events.listener.ts', member: 'handleSubmissionCreated', calls: 1 , origins: ['notification'] },
  { file: 'domains/store/notifications/notifications-events.listener.ts', member: 'handleBookingRescheduleApproved', calls: 1 , origins: ['notification'] },
  { file: 'domains/store/notifications/notifications-events.listener.ts', member: 'handleBookingRescheduleRejected', calls: 1 , origins: ['notification'] },
  { file: 'domains/store/customers/customer-email.listener.ts', member: 'handleCustomerUpdated', calls: 1 , origins: ['notification'] },
  // With or without attachments: both calls take the `sendOptions` built in
  // `send` with `buildTemplateOutboundLog` (pinned below, call by call).
  { file: 'domains/store/template-flows/email-template.sender.ts', member: 'send', calls: 2 , contextIn: 'send', origins: ['notification'], originIn: [{ member: 'buildTemplateOutboundLog' }] },
  { file: 'domains/store/customers/crm/conversations/crm-emails.service.ts', member: 'resend', calls: 2 , origins: ['resend'], originIn: [{ member: 'resendLog' }] },
  { file: 'domains/store/accounts-receivable/listeners/credit-installment-reminder-email.listener.ts', member: 'handle', calls: 1 , origins: ['notification'] },
  { file: 'domains/store/scheduled-orders/listeners/reminder-email.listener.ts', member: 'handle', calls: 1 , origins: ['notification'] },
  { file: 'domains/store/service-reminders/service-reminders.service.ts', member: 'deliverEmail', calls: 1 , origins: ['direct'] },
  { file: 'domains/store/service-sessions/service-sessions.service.ts', member: 'sendDefaultAccessEmail', calls: 1 , origins: ['notification'], originIn: [{ member: 'serviceSessionLinkOutboundLog' }] },
  // QUI-1196: the default email of the new customer notices (S8.2).
  { file: 'domains/store/template-flows/customer-notice-email.service.ts', member: 'notify', calls: 1 , origins: ['notification'], originIn: [{ member: 'outboundLog' }] },
  { file: 'domains/store/hospitality/reservations/guest-messages/guest-messages.job.ts', member: 'send', calls: 1 , origins: ['direct', 'notification'] },
  { file: 'domains/store/hospitality/reservations/booking-engine/booking-engine.service.ts', member: 'sendReceiptRejected', calls: 1 , origins: ['notification'] },
  { file: 'domains/store/hospitality/reservations/booking-engine/booking-engine.service.ts', member: 'sendConfirmation', calls: 1 , origins: ['notification'] },
  { file: 'domains/store/membership-access/membership-access.service.ts', member: 'sendCredentialEmail', calls: 3 , origins: ['direct', 'notification'] },
  { file: 'domains/store/documents/signatures/signature-delivery.service.ts', member: 'sendLink', calls: 1 , origins: ['notification'] },
  { file: 'domains/store/documents/signatures/signature-delivery.service.ts', member: 'sendOtp', calls: 1 , origins: ['notification'] },
  { file: 'domains/store/workflows/tracking/workflow-tracking-links.service.ts', member: 'sendEmail', calls: 1 , origins: ['direct', 'flow'] },
  { file: 'domains/store/workflows/engine/actions/connectors.actions.ts', member: 'sendEmail', calls: 1 , origins: ['flow'], originIn: [{ file: 'domains/store/workflows/engine/actions/flow-outbound-log.ts', member: 'flowOutboundLog' }] },
  // QUI-1279: the flow sends with the store's own account.
  { file: 'domains/store/workflows/engine/actions/external-connectors.actions.ts', member: 'emailApi', calls: 1, origins: ['flow'], originIn: [{ file: 'domains/store/workflows/engine/actions/flow-outbound-log.ts', member: 'flowOutboundLog' }] },
  { file: 'domains/store/workflows/engine/actions/external-connectors.actions.ts', member: 'smtp', calls: 1, origins: ['flow'], originIn: [{ file: 'domains/store/workflows/engine/actions/flow-outbound-log.ts', member: 'flowOutboundLog' }] },
  { file: 'messaging/providers/ses-email.provider.ts', member: 'send', calls: 1 , origins: ['campaign', 'direct'], originIn: [{ member: 'outboundLog' }] },
  { file: 'domains/support/pqr/pqr-email.service.ts', member: 'notifyRequester', calls: 1 , origins: ['notification'], originIn: [{ member: 'requesterOutboundLog' }] },
  { file: 'domains/support/pqr/pqr-email.service.ts', member: 'notifyRequesterResponse', calls: 1 , origins: ['direct', 'notification'], originIn: [{ member: 'responseOutboundLog' }, { member: 'requesterOutboundLog' }] },
  { file: 'domains/support/pqr/pqr-email.service.ts', member: 'notifyRequesterStatusUpdate', calls: 1 , origins: ['notification'], originIn: [{ member: 'requesterOutboundLog' }] },
  { file: 'domains/auth/auth.service.ts', member: 'registerCustomer', calls: 1 , origins: ['notification'] },
  // QUI-1264: same call for both; only a store customer carries the context.
  { file: 'domains/auth/auth.service.ts', member: 'notifyAccountLocked', calls: 1, origins: ['notification'] },
  // Shared by staff and customers: `forgotPasswordCustomer` passes the
  // context, and the panel `forgotPassword` passes it through
  // `panelResetOutboundLog`, whose `exclude_recipient` keeps only accounts
  // whose every role is customer (r8 H4).
  {
    file: 'domains/auth/auth.service.ts',
    member: 'deliverPasswordResetEmail',
    calls: 1,
    contextIn: 'forgotPasswordCustomer',
    origins: ['notification'],
    originIn: [{ member: 'forgotPasswordCustomer' }, { member: 'panelResetOutboundLog' }],
  },
];

const EXCLUDED_SEND_SITES: ExcludedSite[] = [
  { file: 'domains/superadmin/subscriptions/rewards/reward-notices.service.ts', member: 'emailAdmin', calls: 1, reason: 'Aviso interno a Vendix de una recompensa (QUI-1531)' },
  { file: 'domains/superadmin/subscriptions/rewards/reward-notices.service.ts', member: 'emailStore', calls: 1, reason: 'Recompensa de suscripción: Vendix a la tienda (QUI-1531)' },
  { file: 'domains/auth/auth.service.ts', member: 'registerOwner', calls: 1, reason: 'Verificación del dueño: Vendix a la tienda' },
  { file: 'domains/auth/auth.service.ts', member: 'registerStaff', calls: 1, reason: 'Bienvenida de personal (interno)' },
  // r2 H9: also reached from the public `resendEmailVerification`, which
  // resolves any user. A store customer never gets a verification email
  // (`registerCustomer` only sends the store-branded welcome, pinned below) and
  // only the owner registration page (`/auth/verify-email`) offers the resend:
  // this is the Vendix-branded account email, not a store email.
  // r9 H16 (plan D132): `resendEmailVerification` is public and resolves any
  // user, so a customer account may also receive it. It is still the Vendix
  // account email (Vendix brand, no store context), not one the store sent:
  // it stays out of the store inbox like the rest of the account emails.
  { file: 'domains/auth/auth.service.ts', member: 'sendEmailVerification', calls: 2, reason: 'Verificación y bienvenida de la cuenta Vendix (también vía resendEmailVerification, que puede llegar a una cuenta cliente): correo de cuenta Vendix, no de la tienda (D132)' },
  // r9 H16 (D132): an organization admin may create a user with the
  // `customer` role here; the email verifies that Vendix account, it is not
  // a message of the store to its customer.
  { file: 'domains/organization/users/users.service.ts', member: 'create', calls: 1, reason: 'Verificación de la cuenta Vendix del usuario creado desde la organización (personal o rol customer): correo de cuenta Vendix, no de la tienda (D132)' },
  { file: 'domains/organization/users/users.service.ts', member: 'invite', calls: 1, reason: 'Invitación de usuario del personal' },
  { file: 'domains/organization/onboarding/onboarding-wizard.service.ts', member: 'resendVerificationEmail', calls: 1, reason: 'Onboarding: Vendix a la tienda' },
  { file: 'domains/organization/settings/fiscal-scope-events.listener.ts', member: 'handleFiscalScopeChanged', calls: 1, reason: 'Aviso a administradores de la organización' },
  { file: 'domains/organization/settings/fiscal-scope-events.listener.ts', member: 'handleScheduleNotice', calls: 1, reason: 'Aviso a administradores de la organización: cambio de facturación programado (QUI-1451)' },
  { file: 'domains/store/workflows/engine/workflow-email.service.ts', member: 'send', calls: 1, reason: 'Aviso de etapa a usuario del personal' },
  { file: 'domains/store/notifications/notification-email.service.ts', member: 'send', calls: 1, reason: 'Avisos internos y resumen al personal' },
  { file: 'domains/store/notifications/notification-email.service.ts', member: 'sendReady', calls: 1, reason: 'Correo al personal que esperó el fin de su silencio (QUI-1395)' },
  { file: 'domains/store/notifications/notification-email.service.ts', member: 'sendWithStoreTemplate', calls: 1, reason: 'Aviso al personal con la plantilla de la tienda (QUI-1196)' },
  { file: 'domains/store/reminders/user-reminder-due.job.ts', member: 'sendEmail', calls: 1, reason: 'Recordatorio personal del usuario' },
  { file: 'domains/store/print-formats/listeners/cash-session-blind-close-email.listener.ts', member: 'send', calls: 1, reason: 'Cierre ciego de caja a los dueños' },
  { file: 'domains/store/notifications/external/notice-sender.service.ts', member: 'sendNotice', calls: 1, reason: 'Aviso interno de la tienda a quien ella eligió (QUI-1379)' },
  { file: 'domains/store/notifications/external/notice-sender.service.ts', member: 'sendConfirmation', calls: 1, reason: 'Permiso para recibir un aviso interno de la tienda (QUI-1379)' },
  { file: 'domains/store/customers/crm/campaigns/crm-campaign-email.service.ts', member: 'sendTest', calls: 1, reason: 'Prueba de campaña al asesor' },
  { file: 'domains/store/settings/email-template-library/email-template-library.service.ts', member: 'testSend', calls: 1, reason: 'Prueba de plantilla al asesor' },
  { file: 'domains/store/workflows/connectors/connectors.service.ts', member: 'testEmail', calls: 1, reason: 'Prueba del conector' },
  { file: 'domains/support/pqr/pqr-email.service.ts', member: 'notifyAdmin', calls: 1, reason: 'Aviso de PQR al administrador' },
  { file: 'domains/support/pqr/pqr-email.service.ts', member: 'notifyVendixOfStoreFollowUp', calls: 1, reason: 'Réplica de la tienda al buzón de Vendix (QUI-1271)' },
  { file: 'domains/support/notifications/support-notifications.service.ts', member: '*', calls: 5, reason: 'Soporte Vendix y tienda' },
  { file: 'domains/superadmin/subscriptions/fiscal/platform-delivery.service.ts', member: '*', calls: 2, reason: 'Factura de Vendix a la tienda' },
  { file: 'domains/superadmin/workflows-ops/workflows-ops-alerts.service.ts', member: '*', calls: 1, reason: 'Alertas operativas de la plataforma' },
  { file: 'jobs/email-notifications.processor.ts', member: '*', calls: 1, reason: 'Correos de suscripción de Vendix a la tienda' },
  { file: 'jobs/payment-confirmed-email.job.ts', member: '*', calls: 1, reason: 'Pago de suscripción de Vendix' },
  { file: 'common/incidents/platform-incident.service.ts', member: '*', calls: 1, reason: 'Incidentes de la plataforma' },
  { file: 'vendix-whatsapp/links/vendix-whatsapp-links.service.ts', member: 'mail', calls: 1, reason: 'Seguridad de la cuenta: celular conectado o desconectado del personal (QUI-1380)' },
  { file: 'domains/store/mcp/connections/mcp-connections.service.ts', member: 'notify', calls: 1, reason: 'Seguridad de la cuenta: llave de IA externa creada, a la misma persona del personal que la creó (QUI-1385)' },
];

/** Calls to a method of the app named like a send (the real send is classified above). */
const WRAPPERS: Array<Site & { calls: number; target: string }> = [
  { file: 'domains/store/reminders/user-reminder-due.job.ts', member: 'notifyDue', calls: 1, target: 'own sendEmail (excluded)' },
  { file: 'domains/store/service-reminders/service-reminders.controller.ts', member: 'sendEmail', calls: 1, target: 'ServiceRemindersService.deliverEmail (registered)' },
  { file: 'domains/store/workflows/engine/actions/connectors.actions.ts', member: 'handlers', calls: 1, target: 'own sendEmail (registered)' },
  { file: 'domains/store/workflows/tracking/workflow-tracking-links.service.ts', member: 'createForSubmit', calls: 1, target: 'own sendEmail (registered)' },
  { file: 'domains/store/workflows/tracking/workflow-tracking-links.service.ts', member: 'reissue', calls: 1, target: 'own sendEmail (registered)' },
  { file: 'messaging/messaging.service.ts', member: 'senders', calls: 1, target: 'own sendEmail → SesEmailMessagingProvider (registered)' },
];

/**
 * r2 H10: `TemplateDispatchService` sends through `EmailTemplateSender`, which
 * records BY DEFAULT (`outbound_log: false` opts out). Every caller is listed
 * here: `recorded: true` = a store customer receives it; `recorded: false` =
 * internal, and its call must carry `outbound_log: false`. A new caller fails
 * the audit until it is classified.
 */
interface TemplateDispatchSite extends Site {
  calls: number;
  recorded: boolean;
  reason: string;
}
const TEMPLATE_DISPATCH_SITES: TemplateDispatchSite[] = [
  // QUI-1196: every customer flow sends its templates here. Recorded by
  // default; an emitter refines it (implicit `OutboundEmailContext` or `outbound_log`).
  { file: 'domains/store/template-flows/customer-flow-sender.service.ts', member: 'sendEmailTemplate', calls: 1, recorded: true, reason: 'Plantilla de correo de un flujo a clientes' },
  { file: 'domains/store/template-flows/customer-flow-sender.service.ts', member: 'sendWhatsapp', calls: 1, recorded: true, reason: 'WhatsApp: no pasa por el correo' },
  // «Enviar prueba» goes to the person asking (store staff).
  { file: 'domains/store/notifications/flows/notification-flows.service.ts', member: 'test', calls: 1, recorded: false, reason: 'Prueba de WhatsApp del flujo a quien la pide' },
  { file: 'domains/store/notifications/flows/notification-flows.service.ts', member: 'sendEmailTest', calls: 1, recorded: false, reason: 'Prueba de correo del flujo a quien la pide (su correo de perfil)' },
  // The flow excludes the store staff in the recorder (`exclude_recipient`, r2 H3).
  { file: 'domains/store/workflows/engine/actions/connectors.actions.ts', member: 'sendTemplateEmail', calls: 1, recorded: true, reason: 'Nodo de flujo; el personal se excluye al registrar' },
  { file: 'domains/store/workflows/engine/actions/connectors.actions.ts', member: 'sendWhatsappTemplate', calls: 1, recorded: true, reason: 'WhatsApp: no pasa por el correo' },
];
/** TemplateDispatchService internals and wiring: not callers. */
const TEMPLATE_DISPATCH_INTERNAL = [
  'domains/store/template-flows/template-dispatch.service.ts',
  'domains/store/template-flows/email-template.sender.ts',
  'domains/store/template-flows/template-flows.types.ts',
  'domains/store/template-flows/template-flows.module.ts',
  'domains/store/workflows/workflows.module.ts',
];

/**
 * r3 H5: indirect callers of a recorded send with a fixed origin. The invoice
 * is recorded inside `InvoiceDeliveryService.deliver`, so the caller decides
 * the origin the inbox shows: `automatic` (Notificación) passes no option,
 * `staff` (Mensaje directo) passes `sent_by_staff`, `flow` (Flujo with its
 * name) passes `outbound_origin`. A new caller fails until it is classified.
 */
type InvoiceOrigin = 'automatic' | 'staff' | 'flow';
const INVOICE_DELIVERY_CALLERS: Array<Site & { origin: InvoiceOrigin }> = [
  { file: 'domains/store/notifications/notifications-events.listener.ts', member: 'handleInvoicePdfGenerated', origin: 'automatic' },
  { file: 'domains/store/invoicing/delivery/invoice-delivery.controller.ts', member: 'deliver', origin: 'staff' },
  // API v1: an integration of the store sends it, not a person nor a flow.
  { file: 'domains/api-v1/api-v1-invoices.controller.ts', member: 'email', origin: 'automatic' },
  { file: 'domains/store/workflows/engine/actions/operations.actions.ts', member: 'sendInvoiceEmail', origin: 'flow' },
];

/**
 * Only these files may talk to an email SDK or API directly (grep 2 of S3).
 * The connectors client (QUI-1279) uses the store's own account, not the
 * platform's, so it cannot go through `EmailService`; its sends are audited
 * like those («QUI-1279 · sends with the store's own account»).
 */
const DIRECT_PROVIDER_CLIENTS = [
  CONNECTORS_CLIENT,
  'email/email.service.ts',
  'email/providers/resend.provider.ts',
  'email/providers/sendgrid.provider.ts',
  'email/providers/ses.provider.ts',
];

/** SDKs of an email provider (searched in the whole file, comments included). */
const EMAIL_SDK =
  /nodemailer|SESClient|SESv2Client|@aws-sdk\/client-ses|SendEmailCommand|SendRawEmail|@sendgrid|new Resend/;
/** QUI-1279: HTTP APIs of Resend and SendGrid, called without their SDK. */
const EMAIL_API = /api(?:\.eu)?\.resend\.com|api(?:\.eu)?\.sendgrid\.com|\/v3\/mail\/send/i;

function talksToEmailProvider(source: string): boolean {
  return EMAIL_SDK.test(source) || EMAIL_API.test(withoutComments(source));
}

interface FoundCall {
  file: string;
  member: string;
  line: number;
  text: string;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') walk(path, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) {
      out.push(path);
    }
  }
  return out;
}

/** Index just after the parenthesis that closes the one opened at `open`. */
function closingParen(source: string, open: number): number {
  let depth = 0;
  const templates: number[] = [];
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (c === '\\') {
      i++;
      continue;
    }
    if (templates.length > 0 && templates[templates.length - 1] === -1) {
      // Inside a template literal string part.
      if (c === '`') templates.pop();
      else if (c === '$' && source[i + 1] === '{') {
        templates.push(depth);
        i++;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < source.length && source[j] !== c) j += source[j] === '\\' ? 2 : 1;
      i = j;
      continue;
    }
    if (c === '/' && source[i + 1] === '/') {
      const end = source.indexOf('\n', i);
      i = end < 0 ? source.length : end;
      continue;
    }
    if (c === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end < 0 ? source.length : end + 1;
      continue;
    }
    if (c === '`') {
      templates.push(-1);
      continue;
    }
    if (c === '}' && templates.length > 0 && templates[templates.length - 1] === depth) {
      // End of a `${...}`: back to the template literal string part below it.
      templates.pop();
      continue;
    }
    if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return source.length;
}

const NOT_A_MEMBER = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'await', 'new', 'constructor']);
const MEMBER_DECL =
  /^ {2}(?:(?:public|private|protected|static|readonly|async|override)\s+)*([A-Za-z_$][\w$]*)\s*(?:[(<=:])/;
const FUNCTION_DECL = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/;

/** Class member (2-space indentation) or top-level function around a line. */
function enclosingMember(lines: string[], index: number): string {
  for (let i = index; i >= 0; i--) {
    const fn = lines[i].match(FUNCTION_DECL);
    if (fn) return fn[1];
    const member = lines[i].match(MEMBER_DECL);
    if (member && !NOT_A_MEMBER.has(member[1])) return member[1];
  }
  return '?';
}

function findSendCalls(): FoundCall[] {
  const calls: FoundCall[] = [];
  for (const path of walk(SRC)) {
    const file = relative(SRC, path).split(sep).join('/');
    if (INTERNAL_PREFIXES.some((prefix) => file.startsWith(prefix))) continue;
    const source = readFileSync(path, 'utf8');
    if (!SEND_CALL.test(source)) continue;
    SEND_CALL.lastIndex = 0;
    const lines = source.split('\n');
    for (const match of source.matchAll(SEND_CALL)) {
      const start = match.index ?? 0;
      const open = start + match[0].length - 1;
      const line = source.slice(0, start).split('\n').length - 1;
      calls.push({
        file,
        member: enclosingMember(lines, line),
        line: line + 1,
        text: source.slice(start, closingParen(source, open)),
      });
    }
  }
  return calls;
}

function memberSource(file: string, member: string): string {
  const lines = readFileSync(join(SRC, file), 'utf8').split('\n');
  const start = lines.findIndex((line) => {
    const decl = line.match(MEMBER_DECL);
    return decl?.[1] === member;
  });
  if (start < 0) return '';
  // The closing brace alone on its line: `  }): Promise<X> {` closes a
  // destructured parameter type, not the member.
  const end = lines.findIndex((line, i) => i > start && /^ {2}\}\s*$/.test(line));
  return lines.slice(start, end < 0 ? undefined : end + 1).join('\n');
}

/** Source of a class member or of a top-level function of the file. */
function codeOf(file: string, name: string): string {
  const member = memberSource(file, name);
  if (member) return member;
  const lines = readFileSync(join(SRC, file), 'utf8').split('\n');
  const start = lines.findIndex((line) => line.match(FUNCTION_DECL)?.[1] === name);
  if (start < 0) return '';
  const end = lines.findIndex((line, i) => i > start && /^\}/.test(line));
  return lines.slice(start, end < 0 ? undefined : end + 1).join('\n');
}

/** Quoted values of every `origin:` property of the code (not `origin_key`, `outbound_origin`). */
function originLiterals(code: string): string[] {
  const found = new Set<string>();
  for (const match of withoutComments(code).matchAll(/(?<![\w$.])origin\s*:\s*([^,\n}]+)/g)) {
    for (const literal of match[1].matchAll(/'([a-z_]+)'/g)) found.add(literal[1]);
  }
  return [...found].sort();
}

/** Calls of a `TemplateDispatchService` field (`this.<field>?.dispatch…(`). */
function findTemplateDispatchCalls(): FoundCall[] {
  return findFieldCalls('TemplateDispatchService', 'dispatch|dispatchAssigned|dispatchAutomaticEmail', TEMPLATE_DISPATCH_INTERNAL);
}

/** Calls `[this.]<name>?.<method>(` of every field, parameter or local typed `typeName`. */
function findFieldCalls(typeName: string, methods: string, internal: string[]): FoundCall[] {
  const calls: FoundCall[] = [];
  for (const path of walk(SRC)) {
    const file = relative(SRC, path).split(sep).join('/');
    const source = readFileSync(path, 'utf8');
    if (!source.includes(typeName) || internal.includes(file)) continue;
    const fields = [...source.matchAll(new RegExp(`(\\w+)\\??:\\s*${typeName}\\b`, 'g'))].map((m) => m[1]);
    const lines = source.split('\n');
    for (const field of fields) {
      // r5 H12: a field (`this.x`), a parameter or a local typed `typeName`.
      const pattern = new RegExp(`(?<![\\w$.])(?:this\\.)?${field}\\??\\.(${methods})\\(`, 'g');
      for (const match of source.matchAll(pattern)) {
        const start = match.index ?? 0;
        const open = start + match[0].length - 1;
        const line = source.slice(0, start).split('\n').length - 1;
        calls.push({ file, member: enclosingMember(lines, line), line: line + 1, text: source.slice(start, closingParen(source, open)) });
      }
    }
  }
  return calls;
}

const same = (call: FoundCall, site: Site) =>
  call.file === site.file && (site.member === '*' || call.member === site.member);

describe('Email send sites audit (QUI-1198)', () => {
  const calls = findSendCalls();

  it('the scanner reads a whole call (strings, template literals, comments) and its member', () => {
    const source = [
      'export class X {',
      '  private async notify(a: string) {',
      '    await this.email.sendEmail(a, `Hola ${a.trim()} (x)`, \'<p>)</p>\', // a ) b',
      '      "q)", { outbound_log: ctx });',
      '    return 1;',
      '  }',
      '}',
    ].join('\n');
    const start = source.indexOf('.sendEmail(');
    const open = start + '.sendEmail('.length - 1;
    expect(source.slice(start, closingParen(source, open))).toMatch(/outbound_log: ctx \}\)$/);
    expect(enclosingMember(source.split('\n'), 2)).toBe('notify');
  });

  it('r9 H15: every public method of EmailService is a known send or a known non-send', () => {
    const source = readFileSync(join(SRC, 'email', 'email.service.ts'), 'utf8');
    const methods = publicMethods(source);
    const known = new Set<string>([...SEND_METHODS, ...NON_SEND_METHODS]);
    expect(methods.filter((name) => !known.has(name))).toEqual([]);
    // And the lists name real methods (no stale entries).
    expect([...known].filter((name) => !methods.includes(name))).toEqual([]);
    expect(publicMethods('  async sendSms(a) {}\n  private x() {}\n  public y() {}\n  if (z) {}')).toEqual(['sendSms', 'y']);
  });

  it('finds the send calls of the backend (sanity)', () => {
    expect(calls.length).toBeGreaterThanOrEqual(60);
  });

  it('every send is registered, excluded with a reason, or a wrapper', () => {
    const unclassified = calls.filter(
      (call) =>
        !REGISTERED_SEND_SITES.some((site) => same(call, site)) &&
        !EXCLUDED_SEND_SITES.some((site) => same(call, site)) &&
        !WRAPPERS.some((site) => same(call, site)),
    );
    expect(unclassified.map((c) => `${c.file}:${c.line} (${c.member})`)).toEqual([]);
  });

  it('each listed site still exists with its exact number of sends (no stale entries)', () => {
    const stale = [...REGISTERED_SEND_SITES, ...EXCLUDED_SEND_SITES, ...WRAPPERS]
      .map((site) => ({ site, found: calls.filter((call) => same(call, site)).length }))
      .filter(({ site, found }) => found !== site.calls)
      .map(({ site, found }) => `${site.file} ${site.member}: expected ${site.calls}, found ${found}`);
    expect(stale).toEqual([]);
  });

  it('every customer send carries the inbox context', () => {
    const missing = REGISTERED_SEND_SITES.flatMap((site) => {
      if (site.contextIn) {
        return carriesContext(memberSource(site.file, site.contextIn))
          ? []
          : [`${site.file} ${site.contextIn} (context for ${site.member})`];
      }
      return calls
        .filter((call) => same(call, site) && !carriesContext(call.text))
        .map((call) => `${call.file}:${call.line} (${call.member})`);
    });
    expect(missing).toEqual([]);
  });

  it('every send of EmailTemplateSender hands over the options that carry the inbox context', () => {
    const file = 'domains/store/template-flows/email-template.sender.ts';
    expect(withoutComments(memberSource(file, 'send'))).toMatch(
      /const sendOptions = \{\s*outbound_log: buildTemplateOutboundLog\(/,
    );
    const sends = calls.filter((call) => call.file === file && call.member === 'send');
    const missing = sends.filter((call) => !/,\s*sendOptions,?\s*\)$/.test(withoutComments(call.text)));
    expect(missing.map((call) => `${call.file}:${call.line}`)).toEqual([]);
  });

  it('r6 H6: each customer send records exactly its expected origins, and a direct one names the advisor', () => {
    const wrong = REGISTERED_SEND_SITES.flatMap((site) => {
      const code = [
        ...calls.filter((call) => same(call, site)).map((call) => call.text),
        codeOf(site.file, site.member),
        ...(site.originIn ?? []).map((helper) => codeOf(helper.file ?? site.file, helper.member)),
      ].join('\n');
      const found = originLiterals(code);
      const expected = [...site.origins].sort();
      const problems: string[] = [];
      if (found.join() !== expected.join()) {
        problems.push(`${site.file} ${site.member}: origins ${JSON.stringify(found)}, expected ${JSON.stringify(expected)}`);
      }
      // A CRM message (`crm_message_id`) already stores its author on the row.
      if (expected.includes('direct') && !/sent_by_user_id|crm_message_id/.test(withoutComments(code))) {
        problems.push(`${site.file} ${site.member}: direct without sent_by_user_id`);
      }
      return problems;
    });
    expect(wrong).toEqual([]);
  });

  it('r6 H6: the origin scanner reads ternaries and ignores origin_key, outbound_origin and comments', () => {
    expect(originLiterals("{ origin: manual ? 'direct' : 'notification', origin_key: 'x' }")).toEqual(['direct', 'notification']);
    expect(originLiterals("{ outbound_origin: { origin: 'flow' } }")).toEqual(['flow']);
    expect(originLiterals("{ outbound_origin: opts, origin_key: 'invoice' } // origin: 'campaign'")).toEqual([]);
  });

  it('r6 H6: a decision of an advisor (reschedule approved or rejected) is not «Automático»', () => {
    for (const member of ['handleBookingRescheduleApproved', 'handleBookingRescheduleRejected']) {
      const call = calls.find((c) => c.file === 'domains/store/notifications/notifications-events.listener.ts' && c.member === member);
      expect(call?.text).toMatch(/sent_by_user_id:\s*event\.decided_by_user_id/);
    }
  });

  it('internal, Vendix and diagnostic sends never carry the inbox context', () => {
    const leaking = calls
      .filter((call) => EXCLUDED_SEND_SITES.some((site) => same(call, site)))
      .filter((call) => carriesContext(call.text))
      .map((call) => `${call.file}:${call.line} (${call.member})`);
    expect(leaking).toEqual([]);
  });

  it('a store customer never gets the Vendix account verification (r2 H9): registerCustomer only sends the welcome', () => {
    const customerFlow = memberSource('domains/auth/auth.service.ts', 'registerCustomer');
    expect(customerFlow).toContain('sendWelcomeEmail(');
    expect(customerFlow).not.toMatch(/sendEmailVerification\(|sendVerificationEmail\(/);
  });

  it('r8 H4: the panel password reset hands the inbox context only through the customer-only filter', () => {
    const panelFlow = withoutComments(memberSource('domains/auth/auth.service.ts', 'forgotPassword'));
    expect(panelFlow).toContain('deliverPasswordResetEmail(');
    expect(panelFlow).toContain('this.panelResetOutboundLog(');
    // No other inbox context in the panel flow than the helper's.
    expect(CONTEXT_MARK.test(panelFlow.split('this.panelResetOutboundLog(').join(''))).toBe(false);
    const helper = withoutComments(memberSource('domains/auth/auth.service.ts', 'panelResetOutboundLog'));
    expect(helper).toContain('protected_content: true');
    expect(helper).toMatch(/exclude_recipient:[\s\S]*every\(\s*\(role\) => role\.roles\?\.name === 'customer'/);
  });

  describe('TemplateDispatchService callers (r2 H10)', () => {
    const dispatches = findTemplateDispatchCalls();

    it('finds the template dispatches of the backend (sanity)', () => {
      expect(dispatches.length).toBeGreaterThanOrEqual(6);
    });

    it('every caller is classified and every listed caller still exists with its exact number of calls', () => {
      const unclassified = dispatches
        .filter((call) => !TEMPLATE_DISPATCH_SITES.some((site) => same(call, site)))
        .map((c) => `${c.file}:${c.line} (${c.member})`);
      expect(unclassified).toEqual([]);
      const stale = TEMPLATE_DISPATCH_SITES.map((site) => ({
        site,
        found: dispatches.filter((call) => same(call, site)).length,
      }))
        .filter(({ site, found }) => found !== site.calls)
        .map(({ site, found }) => `${site.file} ${site.member}: expected ${site.calls}, found ${found}`);
      expect(stale).toEqual([]);
    });

    it('an internal dispatch opts out with outbound_log: false; a recorded one never does', () => {
      const wrong = dispatches.flatMap((call) => {
        const site = TEMPLATE_DISPATCH_SITES.find((s) => same(call, s))!;
        const optsOut = /outbound_log:\s*false/.test(call.text);
        return optsOut === site.recorded ? [`${call.file}:${call.line} (${call.member})`] : [];
      });
      expect(wrong).toEqual([]);
    });
  });

  describe('InvoiceDeliveryService callers (r3 H5)', () => {
    const delivers = findFieldCalls('InvoiceDeliveryService', 'deliver', [
      'domains/store/invoicing/delivery/invoice-delivery.service.ts',
    ]);

    it('every caller is classified with the origin it gives the inbox', () => {
      const unclassified = delivers
        .filter((call) => !INVOICE_DELIVERY_CALLERS.some((site) => same(call, site)))
        .map((call) => `${call.file}:${call.line} (${call.member})`);
      expect(unclassified).toEqual([]);
      const stale = INVOICE_DELIVERY_CALLERS.filter((site) => !delivers.some((call) => same(call, site))).map(
        (site) => `${site.file} ${site.member}`,
      );
      expect(stale).toEqual([]);
    });

    it('each call passes exactly the option of its origin', () => {
      const wrong = delivers.flatMap((call) => {
        const site = INVOICE_DELIVERY_CALLERS.find((s) => same(call, s))!;
        const staff = /sent_by_staff:\s*true/.test(call.text);
        const flow = /outbound_origin/.test(call.text);
        const ok =
          site.origin === 'staff' ? staff && !flow : site.origin === 'flow' ? flow && !staff : !staff && !flow;
        return ok ? [] : [`${call.file}:${call.line} (${site.origin})`];
      });
      expect(wrong).toEqual([]);
    });
  });

  it('r5 H12: a null context or a comment never passes as the inbox context', () => {
    expect(carriesContext('sendEmail(a, b, c, undefined, from, { outbound_log: ctx })')).toBe(true);
    expect(carriesContext('sendEmail(a, b, c, undefined, from, { outbound_log: this.outboundLog(m) })')).toBe(true);
    expect(carriesContext('sendEmail(a, b, c, undefined, from, { outbound_log: null })')).toBe(false);
    expect(carriesContext('sendEmail(a, b, c, undefined, from, { outbound_log: undefined })')).toBe(false);
    expect(carriesContext('sendEmail(a, b, // outbound_log pending\n c)')).toBe(false);
    expect(carriesContext('sendEmail(a, b, /* outbound_log */ c)')).toBe(false);
  });

  it('r5 H12: the scanner also finds calls on a parameter or a local, not only on this.<field>', () => {
    const fields = [...'fn(dispatcher: TemplateDispatchService) {'.matchAll(/(\w+)\??:\s*TemplateDispatchService\b/g)].map(
      (m) => m[1],
    );
    expect(fields).toEqual(['dispatcher']);
    const pattern = new RegExp(`(?<![\\w$.])(?:this\\.)?${fields[0]}\\??\\.(dispatch)\\(`, 'g');
    expect('  await dispatcher.dispatch(x);'.match(pattern)).toHaveLength(1);
    expect('  await this.dispatcher?.dispatch(x);'.match(pattern)).toHaveLength(1);
    expect('  await other.dispatcher.dispatch(x);'.match(pattern)).toBeNull();
  });

  describe('r9 H15 · callers of the internal email wrappers', () => {
    // `NotificationEmailService.send` and `WorkflowEmailService.send` are
    // EXCLUDED sends (staff notices); their recipient comes from the caller.
    // Each caller is pinned here with who receives it, so a new caller that
    // mails a customer through them fails until it is classified.
    // `PqrEmailService` has no callers: it only listens to `pqr.*` events.
    const WRAPPER_CALLERS: Array<Site & { calls: number; type: string; recipient: string }> = [
      { file: 'domains/store/notifications/notification-deliveries.job.ts', member: 'deliver', calls: 2, type: 'NotificationEmailService', recipient: 'usuario del personal (row.user_id)' },
      { file: 'domains/store/notifications/my-notifications.service.ts', member: '*', calls: 1, type: 'NotificationEmailService', recipient: 'el propio usuario (prueba de avisos)' },
      { file: 'domains/store/notifications/flows/notification-flows.service.ts', member: 'sendEmailTest', calls: 2, type: 'NotificationEmailService', recipient: 'el propio usuario (prueba del flujo)' },
      { file: 'domains/store/workflows/engine/workflow-outbox.dispatcher.ts', member: '*', calls: 1, type: 'WorkflowEmailService', recipient: 'usuarios del personal de la etapa' },
    ];
    const found = [
      ...findFieldCalls('NotificationEmailService', 'send|sendReady', ['domains/store/notifications/notification-email.service.ts']),
      ...findFieldCalls('WorkflowEmailService', 'send', ['domains/store/workflows/engine/workflow-email.service.ts']),
    ];

    it('every caller is classified with its recipient and still exists with its exact number of calls', () => {
      const unclassified = found
        .filter((call) => !WRAPPER_CALLERS.some((site) => same(call, site)))
        .map((call) => `${call.file}:${call.line} (${call.member})`);
      expect(unclassified).toEqual([]);
      const stale = WRAPPER_CALLERS.map((site) => ({
        site,
        n: found.filter((call) => same(call, site)).length,
      }))
        .filter(({ site, n }) => n !== site.calls)
        .map(({ site, n }) => `${site.file} ${site.member}: expected ${site.calls}, found ${n}`);
      expect(stale).toEqual([]);
    });
  });

  describe('MessagingService callers (r5 H12)', () => {
    // `send` may go out by email (SesEmailMessagingProvider) and only records
    // with `crm_message_id`; `sendTemplate` is WhatsApp only.
    const MESSAGING_CALLERS: Array<Site & { calls: number; method: 'send' | 'sendTemplate' }> = [
      { file: 'messaging/queue/crm-outbound.processor.ts', member: 'process', calls: 1, method: 'send' },
      { file: 'domains/store/workflows/connectors/connectors.service.ts', member: '*', calls: 1, method: 'sendTemplate' },
      { file: 'domains/store/workflows/engine/actions/connectors.actions.ts', member: '*', calls: 1, method: 'sendTemplate' },
      { file: 'domains/store/documents/signatures/signature-delivery.service.ts', member: '*', calls: 1, method: 'sendTemplate' },
      // QUI-1379: internal notice of the store with its figures, kept out of the customer inbox on purpose.
      { file: 'domains/store/notifications/external/store-whatsapp-notice.channel.ts', member: 'send', calls: 1, method: 'send' },
      // QUI-1492: loyalty card notices; the inbox row is created before sending.
      { file: 'domains/store/loyalty/notices/loyalty-notice-messages.service.ts', member: 'send', calls: 1, method: 'send' },
    ];
    const found = findFieldCalls('MessagingService', 'send|sendTemplate', ['messaging/messaging.service.ts']);

    it('every caller is classified and still exists with its exact number of calls', () => {
      const isCall = (call: FoundCall, site: (typeof MESSAGING_CALLERS)[number]) =>
        same(call, site) && new RegExp(`\\.${site.method}\\(`).test(call.text);
      const unclassified = found
        .filter((call) => !MESSAGING_CALLERS.some((site) => isCall(call, site)))
        .map((call) => `${call.file}:${call.line} (${call.member})`);
      expect(unclassified).toEqual([]);
      const stale = MESSAGING_CALLERS.map((site) => ({
        site,
        n: found.filter((call) => isCall(call, site)).length,
      }))
        .filter(({ site, n }) => n !== site.calls)
        .map(({ site, n }) => `${site.file} ${site.member}: expected ${site.calls}, found ${n}`);
      expect(stale).toEqual([]);
    });

    it('a send that may go by email always carries the CRM row id, so the inbox links it', () => {
      const processor = readFileSync(join(SRC, 'messaging/queue/crm-outbound.processor.ts'), 'utf8');
      expect(processor).toMatch(/crm_message_id:\s*message\.id/);
      expect(processor).toMatch(/const outbound = this\.toOutbound\(/);
      expect(processor).toMatch(/this\.messaging\.send\(outbound\)/);
    });

    it('sendTemplate only sends WhatsApp templates (never email)', () => {
      const source = memberSource('messaging/messaging.service.ts', 'sendTemplate');
      expect(source).toMatch(/channel: 'whatsapp'/);
      expect(source).not.toMatch(/channel: 'email'/);
    });
  });

  it('r4 H2: only the template sender reads the implicit OutboundEmailContext (EmailService never does)', () => {
    const readers = walk(SRC)
      .filter((path) => /OutboundEmailContext\.current\(/.test(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path).split(sep).join('/'))
      .sort();
    expect(readers).toEqual(['domains/store/template-flows/email-template.sender.ts']);
    expect(readFileSync(join(SRC, 'email/email.service.ts'), 'utf8')).not.toMatch(
      /OutboundEmailContext\.(current|run)\(|outbound-email-context/,
    );
  });

  describe("QUI-1279 · sends with the store's own account (SMTP, Resend, SendGrid)", () => {
    const source = withoutComments(readFileSync(join(SRC, CONNECTORS_CLIENT), 'utf8'));
    const member = (name: string) => withoutComments(memberSource(CONNECTORS_CLIENT, name));
    const count = (code: string, pattern: RegExp) => [...code.matchAll(pattern)].length;

    it('the scanner sees the Resend and SendGrid APIs without an SDK, and not a comment that names them', () => {
      expect(talksToEmailProvider("fetch('https://api.resend.com/emails')")).toBe(true);
      expect(talksToEmailProvider("post('https://api.sendgrid.com/v3/mail/send')")).toBe(true);
      expect(talksToEmailProvider('post(`https://${host}/v3/mail/send`)')).toBe(true);
      expect(talksToEmailProvider('/** API key of api.resend.com */ const a = 1;')).toBe(false);
    });

    it('each real delivery lives only in its private member, which only its public send reaches', () => {
      for (const [pattern, deliver, send] of [
        [/\.sendMail\(/g, 'deliverSmtp', 'smtpSend'],
        [/\$\{host\}\/emails`/g, 'deliverEmailApi', 'emailApiSend'],
        [/\/v3\/mail\/send/g, 'deliverEmailApi', 'emailApiSend'],
      ] as Array<[RegExp, string, string]>) {
        expect(count(source, pattern)).toBe(1);
        expect(count(member(deliver), pattern)).toBe(1);
        const callsDeliver = new RegExp(`this\\.${deliver}\\(`, 'g');
        expect(count(source, callsDeliver)).toBe(1);
        expect(count(member(send), callsDeliver)).toBe(1);
      }
    });

    it('both public sends go through the member that records the result and the failure', () => {
      for (const send of CONNECTOR_SEND_METHODS) {
        expect(member(send)).toMatch(/return this\.recorded\(/);
      }
      expect(count(member('recorded'), /this\.recordEmail\(/g)).toBe(2);
      expect(member('recordEmail')).toMatch(/this\.emailRecorder\.capture\(/);
    });

    it('the recorder reaches the client: EmailModule exports it and the flows module imports EmailModule', () => {
      const emailModule = withoutComments(readFileSync(join(SRC, 'email/email.module.ts'), 'utf8'));
      expect(emailModule).toMatch(/exports:\s*\[[^\]]*\bOutboundEmailRecorderService\b/);
      const flows = withoutComments(readFileSync(join(SRC, 'domains/store/workflows/workflows.module.ts'), 'utf8'));
      expect(flows).toMatch(/imports:\s*\[[\s\S]*?\bEmailModule\b[\s\S]*?providers:/);
    });
  });

  it('no other file talks to an email SDK or API directly (every email goes through EmailService)', () => {
    const direct = walk(SRC)
      .filter((path) => talksToEmailProvider(readFileSync(path, 'utf8')))
      .map((path) => relative(SRC, path).split(sep).join('/'))
      .sort();
    expect(direct).toEqual(DIRECT_PROVIDER_CLIENTS);
  });
});

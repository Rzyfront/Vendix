import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { MODULE_INDUSTRIES } from '../../../../common/access/module-industries';
import { WA_TEMPLATE_TOKENS } from '../../customers/crm/templates/whatsapp-templates';
import { getDefaultStoreSettings } from '../../settings/defaults/default-store-settings';
import {
  AUTOMATIC_EMAIL_KEYS,
  ORDER_TEMPLATE_EVENTS,
} from '../../template-flows/template-flows.types';
import { BELL_ECHO_FLOW_BY_STREAM_TYPE, DINER_TABLE_ECHO_TYPES } from '../notification-bell-stream.filter';
import {
  computeEffectiveNotificationFlow,
  notificationFlowSettingsSnapshot,
} from './notification-flow-policy.service';
import {
  NOTIFICATION_FLOWS,
  NOTIFICATION_FLOW_SETTING_PATHS,
  NOTIFICATION_FLOW_MODULES,
  VENDIX_ACCOUNT_EMAIL_NOTE,
  LIVE_NOTICE_EMAIL_NOTE,
  NO_EMITTER_NOTIFICATION_TYPES,
  customerFlowTemplateScope,
  notificationFlowTemplateScope,
  findCustomerFlowByTemplateScope,
  findNotificationFlowByEmission,
  getNotificationFlow,
  getNotificationFlowVariables,
  isServiceNoticeFlow,
} from './notification-flow-catalog';

const BACKEND_ROOT = join(__dirname, '../../../../..');
const SRC_ROOT = join(BACKEND_ROOT, 'src');

/** Values of `notification_type_enum` read from the worktree schema. */
function schemaNotificationTypes(): string[] {
  const schema = readFileSync(join(BACKEND_ROOT, 'prisma/schema.prisma'), 'utf8');
  const block = /enum notification_type_enum \{([\s\S]*?)\n\}/.exec(schema)?.[1] ?? '';
  return block
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('//'));
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
  });
}

/**
 * Names of the constants whose value is `type` (`const RNT_RENEWAL_NOTIFICATION_TYPE = 'lodging_rnt_renewal'`),
 * so an emitter that passes the type through a constant is still seen.
 */
let constantIndex: Map<string, string[]> | null = null;
function typeConstantNames(type: string): string[] {
  if (!constantIndex) {
    constantIndex = new Map();
    const decl = /\b(?:const|readonly)\s+([A-Z][A-Z0-9_]+)\s*(?::[^=;]+)?=\s*['"]([a-z][a-z0-9_]*)['"]/g;
    for (const file of sourceFiles(SRC_ROOT)) {
      for (const m of readFileSync(file, 'utf8').matchAll(decl)) {
        constantIndex.set(m[2], [...(constantIndex.get(m[2]) ?? []), m[1]]);
      }
    }
  }
  return constantIndex.get(type) ?? [];
}

/** Literal or constant reference to a notification type inside a source text. */
function namesType(text: string, type: string): boolean {
  const names = typeConstantNames(type);
  const pattern = names.length ? `['"]${type}['"]|\\b(${names.join('|')})\\b` : `['"]${type}['"]`;
  return new RegExp(pattern).test(text);
}

/**
 * Callers of `EmailService.send*` under `domains/` that do not consult a notification flow,
 * each with the reason it stays outside the flows (S1.2, S1.5). A new direct sender must
 * either ask its flow (policy service, customer flow sender) or be added here on purpose.
 */
const EMAIL_SENDERS_OUTSIDE_FLOWS: Record<string, string> = {
  'domains/organization/onboarding/onboarding-wizard.service.ts': 'account verification, not a notice',
  'domains/organization/users/users.service.ts': 'account verification and invitation, not a notice',
  'domains/store/customers/crm/campaigns/crm-campaign-email.service.ts': 'marketing campaign the store sends by hand',
  'domains/store/customers/crm/campaigns/crm-campaigns.controller.ts': 'marketing campaign test the store sends by hand',
  'domains/store/customers/crm/conversations/crm-emails.service.ts': 'inbox resend of an email the store already sent, by hand (QUI-1198)',
  'domains/store/documents/signatures/signature-delivery.service.ts': 'signature link the store sends by hand',
  'domains/store/invoicing/delivery/invoice-delivery.service.ts': 'fiscal document delivery (DIAN), not a notice',
  'domains/store/mcp/connections/mcp-connections.service.ts':
    'mandatory account security email (an external AI key was created, QUI-1385): no store can turn it off',

  'domains/store/membership-access/membership-access.service.ts': 'membership_access_credentials is a locked mandatory flow',
  'domains/store/notifications/my-notifications.service.ts': 'test email the user asks for from My notifications',
  'domains/store/quotations/quotations.service.ts': 'quotation the store sends by hand',
  'domains/store/settings/email-template-library/email-template-library.service.ts': 'template test send by hand',
  'domains/store/template-flows/email-template.sender.ts': 'low-level sender; its callers ask the customer flow',
  'domains/store/workflows/connectors/connectors.service.ts': 'workflow connector configured by the store',
  'vendix-whatsapp/links/vendix-whatsapp-links.service.ts':
    'mandatory account security email (a phone was linked or unlinked, QUI-1380): no store can turn it off',
  'domains/store/workflows/engine/actions/connectors.actions.ts': 'workflow action configured by the store',
  'domains/store/workflows/tracking/workflow-tracking-links.service.ts': 'workflow tracking link configured by the store',
  'domains/superadmin/subscriptions/fiscal/platform-delivery.service.ts': 'platform (Vendix) fiscal delivery, not a store notice',
  'domains/superadmin/subscriptions/rewards/reward-notices.service.ts': 'Vendix subscription reward mail, sent by a super admin (QUI-1531)',
  'domains/superadmin/workflows-ops/workflows-ops-alerts.service.ts': 'platform operations alert, not a store notice',
  'domains/support/notifications/support-notifications.service.ts': 'platform support tickets, not a store notice',
  // Outside domains/ too. Vendix billing mail goes to the organization
  // address and settings are per store, never per organization (D80).
  'jobs/email-notifications.processor.ts': 'Vendix subscription billing mail to the organization address (D80)',
  'jobs/payment-confirmed-email.job.ts': 'Vendix subscription payment receipt to the organization address (D80)',
  'common/incidents/platform-incident.service.ts': 'platform (Vendix) incident alert, not a store notice',
  'messaging/providers/ses-email.provider.ts': 'low-level transport; its callers ask their flow',
};

/**
 * Sends inside a file that asks its flows, whose own method does not ask
 * one: `<path>#<method>#<callee>` with the reason.
 */
const SENDS_GATED_BY_CALLER: Record<string, string> = {
  'domains/auth/auth.service.ts#registerOwner#sendVerificationEmail':
    'account verification of the organization owner, before any store exists: not a notice',
  'domains/auth/auth.service.ts#registerStaff#sendWelcomeEmail': 'staff account welcome: no store flow governs staff accounts',
  'domains/auth/auth.service.ts#sendEmailVerification#sendVerificationEmail':
    'account_email_verification is a locked mandatory flow; its welcome asks «Bienvenida» (welcomeDefaultOnResend)',
  'domains/auth/auth.service.ts#deliverPasswordResetEmail#sendPasswordResetEmail':
    'callers ask account_password_reset first (forgotPasswordCustomer); the staff reset is an account email',
  'domains/auth/auth.service.ts#notifyAccountLocked#sendEmail':
    'mandatory account security email (login lockout, QUI-1264): the holder needs it to regain access, so no store can turn it off',
  'domains/organization/settings/fiscal-scope-events.listener.ts#handleFiscalScopeChanged#sendEmail':
    'asks fiscal_scope_changed of every store through emailAllowed before sending',
  'domains/organization/settings/fiscal-scope-events.listener.ts#handleScheduleNotice#sendEmail':
    'asks fiscal_scope_changed of every store through emailAllowed before sending (QUI-1451)',
  'domains/store/notifications/flows/notification-flows.service.ts#sendEmailTest#send':
    '«Enviar prueba» of the flow (`test(flow_key)`): goes only to the person asking, by design even with the flow off',
  'domains/store/notifications/notification-email.service.ts#sendReady#sendEmail':
    'NotificationDeliveriesJob asks the flow (`email_enabled`) before sending an e-mail that waited for the quiet hours (QUI-1395)',
  'domains/store/notifications/notification-email.service.ts#send#sendEmail':
    'the hub sender itself: every caller passes the flow already resolved',
  'domains/store/service-sessions/service-sessions.service.ts#sendDefaultAccessEmail#sendEmail':
    'its caller asks service_session_link and only falls back to the default email',
  'domains/support/pqr/pqr-email.service.ts#notifyVendixOfStoreFollowUp#sendEmail':
    'goes to the Vendix support inbox about a request the store filed to Vendix: not a notice of the store',
};

/**
 * Producers of the `email-notifications` queue: Vendix account
 * mail (subscription, billing, trial, plan) that goes to the organization
 * address. Settings are per store, never per organization (D83), so these
 * stay outside the flows; the flows they shadow show the note instead of a
 * store email channel. A new producer must be added here on purpose.
 */
const VENDIX_ACCOUNT_EMAIL_QUEUERS: Record<string, string> = {
  'domains/store/subscriptions/listeners/subscription-payment-billing-warning.listener.ts':
    'auto-renew without credential and auto-renew rearmed, to the organization',
  'domains/store/subscriptions/listeners/subscription-state.listener.ts':
    'welcome, cancellation, reactivation and payment receipt of the subscription, to the organization',
  'domains/store/subscriptions/services/subscription-payment.service.ts':
    'payment method invalidated after failures, to the organization',
  'jobs/api-plan-expiry-notifier.job.ts': 'API plan expiry, to the organization',
  'jobs/billing-warning.processor.ts': 'renewal charge failed, to the organization',
  'jobs/payment-method-expiry-notifier.job.ts': 'payment method expiring or expired, to the organization',
  'jobs/plan-intent-reminder.job.ts': 'plan intent reminder, to the organization',
  'jobs/subscription-archived-plan-notifier.job.ts': 'archived plan ending, to the organization',
  'jobs/subscription-state-engine.job.ts': 'dunning soft/hard and suspension, to the organization',
  'jobs/subscription-trial-notifier.job.ts': 'trial ending, to the organization',
};
const EMAIL_QUEUE_PRODUCER = /@InjectQueue\(\s*['"]email-notifications['"]|\b(emailQueue|email_queue)\.add\(/;

/** Flows whose email Vendix sends to the organization. */
const VENDIX_ACCOUNT_EMAIL_FLOWS = [
  'subscription_payment_reminder_soft',
  'subscription_payment_reminder_hard',
  'auto_renew_disabled_no_credential',
  'auto_renew_charge_failed',
  'subscription_reactivated',
  'subscription_suspended',
];

/**
 * Writers of bell rows (`notifications.create*`) besides the hub: each must
 * ask its flow.
 */
const BELL_ROW_WRITERS = [
  'domains/store/notifications/notifications.service.ts',
  'domains/store/notifications/notification-dispatcher.service.ts',
  'domains/support/pqr/pqr-notifications.listener.ts',
  'jobs/accounting-entry-failures-alert.job.ts',
];

/**
 * Events pushed with an id on the per-store stream that reach the staff bell
 * without a flow, as they did before the module (D85).
 */
/**
 * Live store-stream signals with no flow of their own. Empty since every one became a live flow:
 * `item_added`, `guest_count_changed` and `service_session.progress` are
 * governed by their `live` flows (`stream_types`).
 */
const STORE_STREAM_NOTICES_OUTSIDE_FLOWS: Record<string, string> = {};

/** Direct WhatsApp template senders, each sent by hand or configured by the store. */
const WHATSAPP_SENDERS_OUTSIDE_FLOWS: Record<string, string> = {
  'domains/store/documents/signatures/signature-delivery.service.ts': 'signature link the store sends by hand',
  'domains/store/workflows/connectors/connectors.service.ts': 'workflow connector configured by the store',
  'domains/store/workflows/engine/actions/connectors.actions.ts': 'workflow action configured by the store',
};

/**
 * `push(store, { id, type: '<literal>' ... })` calls on `NotificationsSseService`:
 * the literal types of payloads with a non-zero id (the bell ignores id 0).
 */
function storeStreamNoticeTypes(text: string): string[] {
  const types: string[] = [];
  for (const m of text.matchAll(/\.push\(\s*[\w.!]+\s*,\s*\{/g)) {
    const rest = text.slice((m.index ?? 0) + m[0].length);
    let depth = 1;
    let end = 0;
    while (end < rest.length && depth) {
      if (rest[end] === '{') depth++;
      if (rest[end] === '}') depth--;
      end++;
    }
    let top = rest.slice(0, end);
    while (/\{[^{}]*\}/.test(top)) top = top.replace(/\{[^{}]*\}/g, '');
    const id = /(?:^|[\s,])id\s*:\s*([^,\n]+)/.exec(top)?.[1].trim();
    const type = /(?:^|[\s,])type\s*:\s*'([^']+)'/.exec(top)?.[1];
    if (id && id !== '0' && type) types.push(type);
  }
  return types;
}

const EMAIL_SEND_CALL = /(emailService|email_service|this\.email)\.send[A-Za-z]*\(/;
const FLOW_GATE = /NotificationFlowPolicyService|flowPolicy|flow_policy|CustomerFlowSender|customerFlowSender|flow_key/;
/** A WhatsApp template sent directly, or every template assigned to a scope. */
const WHATSAPP_TEMPLATE_CALL = /\.(sendTemplate|dispatchAssigned)\(/;
/** Helpers of an emitter that ask the flow on behalf of the send that follows. */
const FLOW_GATE_HELPERS = /sendsDefaultCustomerEmail|sentWithStoreTemplate|welcomeDefaultOnResend/;
/** A class method or function declaration, at most one indentation level deep. */
const METHOD_START = /^(?: {2})?(?:export )?(?:(?:private|public|protected|static|async)\s+)*(?:function\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\(/;

/**
 * Sends matching `call` whose own method never asks a flow before the call
 * (per call, not per file): `<method>#<callee>` of each one, with
 * its line. A send whose flow is asked by its caller is listed in
 * {@link SENDS_GATED_BY_CALLER} with the reason.
 */
function ungatedCalls(text: string, call: RegExp): { key: string; line: number }[] {
  const lines = text.split('\n');
  const found: { key: string; line: number }[] = [];
  let method = '(top)';
  let start = 0;
  lines.forEach((line, index) => {
    const declared = METHOD_START.exec(line);
    if (declared && !/^\s*(if|for|while|switch|catch|return|await)\b/.test(line)) {
      method = declared[1];
      start = index;
    }
    const match = call.exec(line);
    if (!match) return;
    const scope = lines.slice(start, index + 1).join('\n');
    if (FLOW_GATE.test(scope) || FLOW_GATE_HELPERS.test(scope)) return;
    const callee = /\.([A-Za-z]+)\($/.exec(match[0])?.[1] ?? match[0];
    found.push({ key: `${method}#${callee}`, line: index + 1 });
  });
  return found;
}

/**
 * Customer flows whose sender does not name the key: what that sender's code
 * still says. `product_acquired` goes through the exported
 * `PRODUCT_TEMPLATES_FLOW`; `account_email_verification` (locked, no store
 * template) is the verification email of `AuthService`.
 */
const CUSTOMER_FLOWS_SENT_WITHOUT_KEY: Record<string, RegExp> = {
  product_acquired: /flow_key: PRODUCT_TEMPLATES_FLOW\.key/,
  account_email_verification: /\.sendVerificationEmail\(/,
};

const adminFlows = NOTIFICATION_FLOWS.filter((f) => f.audience === 'admin');
const customerFlows = NOTIFICATION_FLOWS.filter((f) => f.audience === 'customer');

describe('notification flow catalog', () => {
  describe('S1.2: every notice Vendix emits is a flow', () => {
    const enumTypes = schemaNotificationTypes();
    const matched = new Set(NOTIFICATION_FLOWS.flatMap((f) => f.match.map((m) => m.type)));
    const noEmitter = new Set(NO_EMITTER_NOTIFICATION_TYPES.map((t) => t.type));

    it('reads the enum from the schema', () => {
      expect(enumTypes).toContain('new_order');
      expect(enumTypes).toContain('notification_flow_attention');
      // QUI-1220: + crm_opportunity_assigned.
      // QUI-1380: + vendix_whatsapp_limit_reached.
      // QUI-1385: + mcp_change_approval.
      // QUI-1452: + stock_transfer_shortage.
      // QUI-1484: + kitchen_dispatch_failed.
      // QUI-1482: + crm_campaign_finished.
      // QUI-1488: + payment_not_seen.
      // QUI-1503: + learning_question_new, learning_question_answered.
      expect(enumTypes.length).toBe(126);
    });

    it('covers every value of notification_type_enum with a flow or a documented no-emitter entry', () => {
      const uncovered = enumTypes.filter((t) => !matched.has(t as never) && !noEmitter.has(t as never));
      expect(uncovered).toEqual([]);
    });

    it('a type is either shown as a flow or listed without emitter, never both', () => {
      expect([...noEmitter].filter((t) => matched.has(t))).toEqual([]);
    });

    it('every type a flow or the no-emitter list names exists in the enum', () => {
      const known = new Set(enumTypes);
      expect([...matched, ...noEmitter].filter((t) => !known.has(t))).toEqual([]);
    });

    it('the no-emitter types still have no emitter in src (otherwise they must become flows)', () => {
      const files = sourceFiles(SRC_ROOT)
        .filter((path) => !path.includes(`${join('notifications', 'flows')}`))
        .map((path) => ({ path, text: readFileSync(path, 'utf8') }));
      const emitters = files.filter(({ text }) =>
        /createAndBroadcast|sendToUser|notifications\.create|notify\(/.test(text),
      );
      expect(emitters.some(({ path }) => path.endsWith('notifications-events.listener.ts'))).toBe(true);
      const offenders: string[] = [];
      for (const entry of NO_EMITTER_NOTIFICATION_TYPES) {
        if (entry.listener_event) {
          const emit = new RegExp(`\\.emit(Async)?\\(\\s*['"]${entry.listener_event.replace('.', '\\.')}['"]`);
          for (const { path, text } of files) {
            if (emit.test(text)) offenders.push(`${entry.listener_event} @ ${relative(SRC_ROOT, path)}`);
          }
          continue;
        }
        const literal = new RegExp(`['"]${entry.type}['"]|\\b(${typeConstantNames(entry.type).join('|') || '$^'})\\b`);
        for (const { path, text } of emitters) {
          if (literal.test(text)) offenders.push(`${entry.type} @ ${relative(SRC_ROOT, path)}`);
        }
      }
      expect(offenders).toEqual([]);
    });

    /**
     * A switch on screen must do something: deleting the emitter of a visible
     * flow fails here instead of leaving a dead switch (ticket: «un aviso
     * nuevo… aparezca automáticamente»). Staff and in-app flows: a file that
     * notifies names each matched type (and its variant). Customer flows that
     * send through `CustomerFlowSenderService` without a template binding
     * (those are pinned by the test below): a file outside the catalog names
     * the flow key.
     */
    it('every visible flow has an emitter in src', () => {
      const files = sourceFiles(SRC_ROOT)
        .filter((path) => !/notification-flow(-catalog|\.types)\.ts$/.test(path))
        .map((path) => ({ path, text: readFileSync(path, 'utf8') }));
      // Reminder sources answer `action: 'notify'` and the scheduler sends them.
      const notifiers = files.filter(({ text }) =>
        /createAndBroadcast|sendToUsers?\(|sendToUserDetailed|dispatcher\.notify|notify\(|notifications\.create|customerFlows?\.send|action: 'notify'/.test(text),
      );
      const missing: string[] = [];
      for (const flow of NOTIFICATION_FLOWS) {
        for (const m of flow.match) {
          const found = notifiers.some(
            ({ text }) => namesType(text, m.type) && (!m.variant || namesType(text, m.variant)),
          );
          if (!found) missing.push(`${flow.key} (${m.type}${m.variant ? `/${m.variant}` : ''})`);
        }
        if (flow.audience === 'customer' && flow.match.length === 0 && !flow.template_binding) {
          const sender = CUSTOMER_FLOWS_SENT_WITHOUT_KEY[flow.key];
          const key = sender ?? new RegExp(`['"]${flow.key}['"]`);
          if (!files.some(({ text }) => key.test(text))) missing.push(flow.key);
        }
      }
      expect(missing).toEqual([]);
    });

    it('every automatic customer email and every order event has its customer flow', () => {
      const bindings = new Set(
        customerFlows
          .filter((f) => f.template_binding)
          .map((f) => `${f.template_binding!.scope}:${f.template_binding!.scope_ref}`),
      );
      const expected = [
        ...AUTOMATIC_EMAIL_KEYS.map((k) => `automatic_email:${k}`),
        ...ORDER_TEMPLATE_EVENTS.map((k) => `order_event:${k}`),
      ];
      expect(expected.filter((b) => !bindings.has(b))).toEqual([]);
    });

    it('every direct EmailService sender in the backend asks its flow or is a documented exemption', () => {
      const senders = sourceFiles(SRC_ROOT)
        .filter((path) => EMAIL_SEND_CALL.test(readFileSync(path, 'utf8')))
        .map((path) => ({ path: relative(SRC_ROOT, path).split('\\').join('/'), text: readFileSync(path, 'utf8') }));
      const ungated = senders
        .filter(({ path }) => !(path in EMAIL_SENDERS_OUTSIDE_FLOWS))
        .flatMap(({ path, text }) => ungatedCalls(text, EMAIL_SEND_CALL).map((call) => ({ ...call, key: `${path}#${call.key}` })));
      expect(ungated.filter(({ key }) => !(key in SENDS_GATED_BY_CALLER)).map(({ key, line }) => `${key} (line ${line})`)).toEqual([]);
      const used = new Set(ungated.map(({ key }) => key));
      expect(Object.keys(SENDS_GATED_BY_CALLER).filter((key) => !used.has(key))).toEqual([]);
      const known = new Set(senders.map(({ path }) => path));
      const stale = Object.keys(EMAIL_SENDERS_OUTSIDE_FLOWS).filter((path) => !known.has(path));
      expect(stale).toEqual([]);
    });

    it('every producer of the Vendix account email queue is documented', () => {
      const producers = sourceFiles(SRC_ROOT)
        .filter((path) => EMAIL_QUEUE_PRODUCER.test(readFileSync(path, 'utf8')))
        .map((path) => relative(SRC_ROOT, path).split('\\').join('/'));
      expect(producers.filter((path) => !(path in VENDIX_ACCOUNT_EMAIL_QUEUERS))).toEqual([]);
      expect(Object.keys(VENDIX_ACCOUNT_EMAIL_QUEUERS).filter((path) => !producers.includes(path))).toEqual([]);
    });

    it('every direct writer of bell rows asks its flow', () => {
      const writers = sourceFiles(SRC_ROOT)
        .map((path) => ({ path: relative(SRC_ROOT, path).split('\\').join('/'), text: readFileSync(path, 'utf8') }))
        .filter(({ text }) => /\bnotifications\.(create|createMany)\(/.test(text));
      expect(writers.map(({ path }) => path).sort()).toEqual([...BELL_ROW_WRITERS].sort());
      expect(writers.filter(({ text }) => !FLOW_GATE.test(text) && !/resolveEmission|flowPolicy/.test(text)).map(({ path }) => path)).toEqual(
        [],
      );
    });

    it('every notice pushed with an id on the store stream is a flow, a diner echo or a documented exception', () => {
      const flowTypes = new Set<string>([
        ...NOTIFICATION_FLOWS.flatMap((f) => [...f.match.map((m) => m.type), ...(f.stream_types ?? [])]),
        ...BELL_ECHO_FLOW_BY_STREAM_TYPE.keys(),
      ]);
      const offenders = sourceFiles(SRC_ROOT)
        .map((path) => ({ path: relative(SRC_ROOT, path), text: readFileSync(path, 'utf8') }))
        .filter(({ text }) => /NotificationsSseService/.test(text))
        .flatMap(({ path, text }) => storeStreamNoticeTypes(text).map((type) => `${type} @ ${path}`))
        .filter((entry) => {
          const type = entry.split(' @ ')[0];
          return !flowTypes.has(type) && !DINER_TABLE_ECHO_TYPES.has(type) && !(type in STORE_STREAM_NOTICES_OUTSIDE_FLOWS);
        });
      expect(offenders).toEqual([]);
    });

    it('r20 H1: every governed bell echo points to a cataloged admin flow', () => {
      for (const [type, key] of BELL_ECHO_FLOW_BY_STREAM_TYPE) {
        expect([type, NOTIFICATION_FLOWS.find((f) => f.key === key)?.audience]).toEqual([type, 'admin']);
        expect(DINER_TABLE_ECHO_TYPES.has(type)).toBe(false);
      }
    });

    it('the gate is looked for in the method of each send, not anywhere in the file', () => {
      const text = [
        'class A {',
        '  async gated() {',
        '    const flow = await this.flowPolicy.resolveFlow(store, key);',
        '    await this.emailService.sendWelcomeEmail(a);',
        '  }',
        '  async ungated() {',
        '    await this.emailService.sendWelcomeEmail(b);',
        '  }',
        '}',
      ].join('\n');
      expect(ungatedCalls(text, EMAIL_SEND_CALL)).toEqual([{ key: 'ungated#sendWelcomeEmail', line: 7 }]);
      expect(ungatedCalls('  async x() {\n    await this.dispatch.dispatchAssigned({});', WHATSAPP_TEMPLATE_CALL)).toEqual([
        { key: 'x#dispatchAssigned', line: 2 },
      ]);
    });

    it('the store stream scan sees ids and literal types, and skips id 0', () => {
      expect(storeStreamNoticeTypes(`sse.push(store_id, { id: Date.now(), type: 'item_added', data: { id: 1 } })`)).toEqual([
        'item_added',
      ]);
      expect(storeStreamNoticeTypes(`this.sse.push(storeId, { id: 0, type: 'session_paid' })`)).toEqual([]);
    });

    it('every direct WhatsApp template sender asks its flow or is a documented exemption', () => {
      const senders = sourceFiles(SRC_ROOT)
        .map((path) => ({ path: relative(SRC_ROOT, path).split('\\').join('/'), text: readFileSync(path, 'utf8') }))
        .filter(({ text }) => WHATSAPP_TEMPLATE_CALL.test(text));
      expect(
        senders
          .filter(({ path }) => !(path in WHATSAPP_SENDERS_OUTSIDE_FLOWS))
          .flatMap(({ path, text }) => ungatedCalls(text, WHATSAPP_TEMPLATE_CALL).map((call) => `${path}#${call.key}`)),
      ).toEqual([]);
      const known = new Set(senders.map(({ path }) => path));
      expect(Object.keys(WHATSAPP_SENDERS_OUTSIDE_FLOWS).filter((path) => !known.has(path))).toEqual([]);
    });

    it('every flow_variant an emitter writes belongs to a flow, so it never falls back silently', () => {
      const variants = new Set(NOTIFICATION_FLOWS.flatMap((f) => f.match.flatMap((m) => (m.variant ? [m.variant] : []))));
      const written = sourceFiles(SRC_ROOT).flatMap((path) =>
        [...readFileSync(path, 'utf8').matchAll(/flow_variant:\s*'([a-z_]+)'/g)].map((m) => `${m[1]} @ ${relative(SRC_ROOT, path)}`),
      );
      expect(written.length).toBeGreaterThan(0);
      expect(written.filter((entry) => !variants.has(entry.split(' @ ')[0]))).toEqual([]);
    });

    it('sees a type passed through a constant, not only a quoted literal', () => {
      expect(typeConstantNames('lodging_rnt_renewal')).toContain('RNT_RENEWAL_NOTIFICATION_TYPE');
      expect(namesType('this.notify(RNT_RENEWAL_NOTIFICATION_TYPE)', 'lodging_rnt_renewal')).toBe(true);
      expect(namesType('this.notify(OTHER_TYPE)', 'lodging_rnt_renewal')).toBe(false);
    });

    it('keeps the inventory size of the plan: 135 staff flows and 59 customer flows', () => {
      // 87 of the plan plus the suspension of the subscription, the 18
      // notices of the ticket minimum (S8.1), the 3 live signals (S8.3), the
      // suspicious payment receipt QUI-1197 F4 already sends, the cancelled
      // and refunded orders split from the status change and the new orders
      // of the online store, WhatsApp and Vexi split from «Nuevas órdenes» (D168);
      // 31 customer flows plus the 20 messages of the ticket minimum (S8.2)
      // and the rejected payment receipt QUI-1197 already sends; plus the 5
      // booking states of the customer (feat notif-reservas-cliente); plus
      // the two notices of the universal importer (u2-07) and its D-1 undo
      // notice (u3-13); plus the CRM opportunity assignment notice (QUI-1220).
      // The voice-minutes warning left with its own cap (QUI-1477).
      // plus the monthly cap of the Vendix WhatsApp (QUI-1380).
      // plus «Enviar cada cierre» of the cash registers (QUI-1379).
      // plus the change proposed by an external AI (QUI-1385).
      // plus each payment the assistant validates alone (QUI-1449).
      // plus the depreciation left pending by a closed month (QUI-1401).
      // plus the shortage of a transfer (QUI-1452).
      // plus the rise of stopped payments in a store (QUI-1463).
      // plus the kitchen ticket that did not come out (QUI-1484).
      // plus the end of a campaign send (QUI-1482).
      // plus the transfer that the bank has not announced (QUI-1488).
      // plus the answer to a question of a learning route (QUI-1503).
      expect(adminFlows).toHaveLength(135);
      expect(customerFlows).toHaveLength(59);
    });
  });

  describe('structure', () => {
    it('flow keys are unique across both audiences (one override row per key)', () => {
      const keys = NOTIFICATION_FLOWS.map((f) => f.key);
      expect(keys.filter((k, i) => keys.indexOf(k) !== i)).toEqual([]);
    });

    it('a type/variant pair belongs to one flow only', () => {
      const ids = NOTIFICATION_FLOWS.flatMap((f) =>
        f.match.map((m) => (m.variant ? `${m.type}/${m.variant}` : m.type)),
      );
      expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
    });

    it('every variant has a base flow for its type, so an unlabelled emission keeps a flow', () => {
      const bases = new Set(
        NOTIFICATION_FLOWS.flatMap((f) => f.match.filter((m) => !m.variant).map((m) => m.type)),
      );
      const orphan = NOTIFICATION_FLOWS.flatMap((f) =>
        f.match.filter((m) => m.variant && !bases.has(m.type)).map((m) => `${m.type}/${m.variant}`),
      );
      expect(orphan).toEqual([]);
    });

    it('every type/variant pair is written by an emitter that also names that type, otherwise its flow would never apply', () => {
      const texts = sourceFiles(SRC_ROOT).map((file) => readFileSync(file, 'utf8'));
      const unwritten = NOTIFICATION_FLOWS.flatMap((f) =>
        f.match
          .filter((m) => m.variant)
          .filter((m) => {
            const variant = new RegExp(`flow_variant:\\s*'${m.variant}'`);
            return !texts.some((text) => variant.test(text) && namesType(text, m.type));
          })
          .map((m) => `${f.key}: ${m.type}/${m.variant}`),
      );
      expect(unwritten).toEqual([]);
    });

    it('every flow names its module, a description and search keywords', () => {
      const modules = new Set(NOTIFICATION_FLOW_MODULES.map((m) => m.key));
      for (const flow of NOTIFICATION_FLOWS) {
        expect({ key: flow.key, module: modules.has(flow.module) }).toEqual({ key: flow.key, module: true });
        expect(flow.name.length).toBeGreaterThan(0);
        expect(flow.description.length).toBeGreaterThan(0);
        expect(flow.keywords.length).toBeGreaterThan(0);
      }
    });

    it('S1.14: visibility uses panel keys that exist in the module/industry map', () => {
      const keys = [
        ...NOTIFICATION_FLOW_MODULES.flatMap((m) => m.module_keys),
        ...NOTIFICATION_FLOWS.flatMap((f) => f.module_keys ?? []),
      ];
      expect(keys.filter((k) => !(k in MODULE_INDUSTRIES))).toEqual([]);
    });

    it('template variables exist in the shared token catalog', () => {
      const groups = new Set<string>(['notification', ...WA_TEMPLATE_TOKENS.map((t) => t.group)]);
      for (const flow of NOTIFICATION_FLOWS) {
        expect(flow.variable_groups.filter((g) => !groups.has(g))).toEqual([]);
      }
    });

    it('staff flows never offer WhatsApp; customer flows never offer the bell to the staff', () => {
      expect(adminFlows.filter((f) => f.channels.whatsapp).map((f) => f.key)).toEqual([]);
      expect(customerFlows.every((f) => f.delivery === 'targeted' && f.default_recipients === 'customer')).toBe(true);
    });

    it('Vendix account emails: Vendix keeps its email to the organization; the team email is an extra, off by default (S8.5)', () => {
      for (const key of VENDIX_ACCOUNT_EMAIL_FLOWS) {
        const flow = getNotificationFlow(key)!;
        expect({
          key,
          email: flow.channels.email,
          email_default: flow.defaults.email,
          sender: flow.email_sender,
          note: flow.email_note,
          lock: flow.lock?.kind,
        }).toEqual({
          key,
          email: true,
          email_default: false,
          sender: 'hub',
          note: VENDIX_ACCOUNT_EMAIL_NOTE,
          lock: 'critical',
        });
      }
    });

    it('a mandatory customer email without template explains why; the form link is a required variable', () => {
      const verification = getNotificationFlow('account_email_verification')!;
      expect(verification.templates).toBe(false);
      expect(verification.email_note).toMatch(/plantilla/);
      const form = getNotificationFlow('data_collection_form')!;
      expect(form.templates).toBe(true);
      expect(form.required_variables.map((v) => v.token)).toEqual(['data_collection.form_url']);
      expect(NOTIFICATION_FLOWS.filter((f) => f.audience === 'customer' && f.channels.email && !f.templates && !f.email_note).map((f) => f.key)).toEqual([]);
    });

    it('a staff email sent by its own emitter says that the chosen roles or copies only get the bell', () => {
      const emitterEmails = adminFlows.filter(
        (f) =>
          f.email_sender === 'emitter' &&
          f.channels.email &&
          !f.lock &&
          (f.delivery === 'targeted' || f.delivery === 'broadcast'),
      );
      expect(emitterEmails.map((f) => f.key).sort()).toEqual(
        ['fiscal_scope_changed', 'pqr_new', 'reminder_due', 'workflow_step_notice'].sort(),
      );
      for (const flow of emitterEmails) {
        expect([flow.key, flow.email_note]).toEqual([flow.key, expect.stringMatching(/solo (reciben|cambian quién recibe) la campana\.$/)]);
      }
    });

    it('broadcast notices and live signals reach the whole staff; targeted ones, their own people', () => {
      for (const flow of adminFlows) {
        expect({ key: flow.key, all: flow.default_recipients === 'all_staff' }).toEqual({
          key: flow.key,
          all: flow.delivery === 'broadcast' || flow.delivery === 'live',
        });
      }
    });

    it('live signals of the open panels: bell and sound only, no row, no email, no template (S8.3)', () => {
      const live = adminFlows.filter((f) => f.delivery === 'live');
      expect(live.map((f) => [f.key, f.stream_types])).toEqual([
        ['table_item_added', ['item_added']],
        ['table_guest_count', ['guest_count_changed']],
        ['service_session_progress', ['service_session.progress']],
      ]);
      for (const flow of live) {
        expect({
          key: flow.key,
          match: flow.match,
          channels: flow.channels,
          templates: flow.templates,
          note: flow.email_note,
          enabled: flow.defaults.enabled,
          lock: flow.lock,
        }).toEqual({
          key: flow.key,
          match: [],
          channels: { in_app: true, email: false, whatsapp: false },
          templates: false,
          note: LIVE_NOTICE_EMAIL_NOTE,
          enabled: true,
          lock: null,
        });
      }
      // Only live flows carry stream types, and no type belongs to two of them.
      expect(adminFlows.filter((f) => f.stream_types && f.delivery !== 'live').map((f) => f.key)).toEqual([]);
      const types = live.flatMap((f) => f.stream_types ?? []);
      expect(new Set(types).size).toBe(types.length);
    });
  });

  describe('S1.15: without an override the defaults reproduce today', () => {
    /** Staff flows that already send email today (D7). */
    const EMAIL_TODAY = [
      'crm_task_assigned',
      'crm_task_reassigned',
      'crm_task_due_soon',
      'crm_task_due',
      'crm_task_closed',
      'crm_task_digest',
      'reminder_due',
      'workflow_step_notice',
      'dispatch_route_overdue',
      'fiscal_scope_changed',
      'cash_blind_close_email',
      // The PQR module mails the store address on every new PQR.
      'pqr_new',
    ];

    /**
     * Closed list of the staff notices Vendix already wrote before the flows
     * (§7.1). Any other staff flow is new: it starts off and has no padlock in
     * every store, existing or new (decision of Rafael, 8-dic-2026, D129, D134).
     * A staff flow added later fails here until it is listed or starts off.
     */
    const STAFF_SENT_TODAY = [
      'new_order', 'new_order_ecommerce', 'new_order_whatsapp', 'new_order_agent',
      'order_status_change', 'order_cancelled_staff', 'order_refunded_staff',
      'order_awaiting_carrier', 'scheduled_order_reminder',
      'payment_received', 'payment_receipt_submitted', 'payment_late',
      // QUI-1197 F4 already sends it from develop: not a new notice, it starts on.
      'payment_receipt_suspicious',
      // QUI-1449: it only exists in stores that turned the automatic validation on.
      'payment_auto_validated',
      // QUI-1488: it only exists in stores that connected the bank notices.
      'payment_not_seen', 'kitchen_ticket_ready',
      'table_call_waiter', 'table_request_bill', 'table_request_split', 'qr_table_scan',
      'table_payment_pending', 'table_payment_confirmed', 'table_item_added', 'table_guest_count',
      'customer_queue_new', 'customer_queue_selected', 'customer_queue_consumed',
      'customer_queue_cancelled', 'customer_queue_released', 'low_stock',
      'ap_installment_due_soon', 'ap_installment_overdue', 'credit_installment_reminder',
      'installment_paid', 'layaway_created', 'layaway_payment_received',
      'layaway_payment_reminder', 'layaway_overdue', 'layaway_completed', 'layaway_cancelled',
      'booking_created', 'booking_confirmed', 'booking_cancelled', 'booking_no_show',
      'booking_reminder', 'booking_rescheduled', 'booking_reschedule_requested',
      'booking_provider_turn', 'booking_double_booking', 'booking_completed', 'booking_arrival',
      'booking_confirmation_request', 'booking_auto_cancelled', 'appointment_upcoming',
      'appointment_queued', 'service_reminder_due', 'service_session_email_failed',
      'service_session_progress', 'membership_expiring', 'membership_expired', 'new_customer',
      'crm_contact_request', 'new_review', 'pqr_new', 'pqr_update', 'data_collection_created',
      'data_collection_submitted', 'data_collection_prediagnosis_ready',
      'invoice_data_request_submitted', 'crm_task_assigned', 'crm_task_reassigned',
      'crm_task_due_soon', 'crm_task_due', 'crm_task_closed', 'crm_task_digest', 'reminder_due',
      'workflow_step_notice', 'workflow_usage_alert', 'document_expiry', 'dispatch_route_overdue',
      'certificate_expiry_fiscal', 'resolution_range_low_fiscal', 'onboarding_stale_fiscal',
      'fiscal_scope_changed', 'cash_blind_close_email', 'accounting_entry_failures',
      'payroll_rules_update', 'lodging_rnt_renewal', 'weekly_report',
      'subscription_payment_reminder_soft', 'subscription_payment_reminder_hard',
      'auto_renew_disabled_no_credential', 'auto_renew_charge_failed', 'subscription_reactivated',
      'subscription_suspended', 'crm_sms_spend_limit_reached', 'vexi_task_completed',
      // QUI-1380: the cap of the Vendix WhatsApp is told once a month.
      'vendix_whatsapp_limit_reached',
      // QUI-1385: a change asked from an external AI waits for its person.
      'mcp_change_approval',
      'vexi_task_failed',
      // QUI-1401: the skipped depreciation of a closed month is always told.
      'depreciation_pending_closed_month',
      // QUI-1452: the sending store is always told that units are asked again.
      'stock_transfer_shortage',
    ];

    /**
     * New personal notices a later approved plan promises in the bell of the
     * person who caused them: the universal importer (SP13, 12-dic-2026,
     * u2-07; the D-1 undo notice, u3-13). They start on, bell only, without
     * email nor padlock.
     */
    const ON_BY_PLAN = ['import_needs_review', 'import_completed', 'import_undo_expiring'];
    /**
     * QUI-1463 and QUI-1485 ask for these notices to reach the owner without
     * turning them on first; QUI-1482, for the end of a send to reach who
     * confirmed it; QUI-1503, for the answer to reach who asked.
     */
    const ON_BY_TICKET = [
      'learning_question_answered',
      'payment_attempts_rising',
      'ai_balance_low',
      'crm_campaign_finished',
      // QUI-1484: it only exists in stores that turned «Enviar a cocina al pedir» on.
      'kitchen_dispatch_failed',
    ];
    const isNew = (key: string) => ![...STAFF_SENT_TODAY, ...ON_BY_PLAN, ...ON_BY_TICKET].includes(key);

    it('the rise of stopped payments starts on in the bell, without email nor WhatsApp (QUI-1463)', () => {
      const flow = adminFlows.find((f) => f.key === 'payment_attempts_rising')!;
      expect(flow.defaults).toEqual({ enabled: true, in_app: true, email: false, whatsapp: false });
      expect(flow.lock).toBeNull();
      for (const settings of [notificationFlowSettingsSnapshot(getDefaultStoreSettings()), notificationFlowSettingsSnapshot({})]) {
        expect(computeEffectiveNotificationFlow(flow, undefined, settings).enabled).toBe(true);
      }
    });

    it('the low AI balance starts on for the administrators, and a store that switched it off keeps it off (QUI-1485)', () => {
      const flow = adminFlows.find((f) => f.key === 'ai_balance_low')!;
      expect(flow.defaults).toEqual({ enabled: true, in_app: true, email: false, whatsapp: false });
      expect([flow.lock, flow.delivery, flow.default_recipients]).toEqual([null, 'targeted', 'store_admins']);
      const saved = (enabled: boolean | null) => ({
        enabled,
        in_app: null,
        sound: null,
        email_enabled: null,
        whatsapp_enabled: null,
        recipients: null,
        needs_attention: false,
      });
      for (const settings of [notificationFlowSettingsSnapshot(getDefaultStoreSettings()), notificationFlowSettingsSnapshot({})]) {
        expect(computeEffectiveNotificationFlow(flow, undefined, settings).enabled).toBe(true);
        // A row that only changed something else (its sound) never chose on or off.
        expect(computeEffectiveNotificationFlow(flow, saved(null), settings).enabled).toBe(true);
        expect(computeEffectiveNotificationFlow(flow, saved(false), settings).enabled).toBe(false);
      }
    });

    it('the importer notices start on in the bell of a store without configuration (SP13)', () => {
      const snapshots = [notificationFlowSettingsSnapshot(getDefaultStoreSettings()), notificationFlowSettingsSnapshot({})];
      for (const key of ON_BY_PLAN) {
        const flow = adminFlows.find((f) => f.key === key)!;
        expect([key, flow.delivery, flow.defaults, flow.lock]).toEqual([
          key,
          'targeted',
          { enabled: true, in_app: true, email: false, whatsapp: false },
          null,
        ]);
        for (const settings of snapshots) {
          const effective = computeEffectiveNotificationFlow(flow, undefined, settings);
          expect([key, effective.enabled, effective.in_app]).toEqual([key, true, true]);
        }
      }
    });

    it('every staff flow of today is on, in the bell (unless email only) and without WhatsApp', () => {
      for (const flow of adminFlows.filter((f) => STAFF_SENT_TODAY.includes(f.key))) {
        expect({ key: flow.key, ...flow.defaults }).toEqual({
          key: flow.key,
          enabled: true,
          in_app: flow.delivery !== 'email_only',
          email: EMAIL_TODAY.includes(flow.key),
          whatsapp: false,
        });
      }
      expect(adminFlows.map((f) => f.key)).toEqual(expect.arrayContaining(STAFF_SENT_TODAY));
    });

    it('any other staff flow is new: it starts off, without email nor padlock', () => {
      const fresh = adminFlows.filter((f) => isNew(f.key));
      expect(fresh.map((f) => f.key)).toEqual(
        expect.arrayContaining(['subscription_blocked', 'notification_flow_attention']),
      );
      for (const flow of fresh) {
        expect([flow.key, flow.defaults.enabled, flow.defaults.email, flow.lock]).toEqual([
          flow.key,
          false,
          false,
          null,
        ]);
      }
    });

    it('any other staff flow resolves off in a store without configuration, binding included', () => {
      const fresh = adminFlows.filter((f) => isNew(f.key));
      // A store with today's default settings, and one whose settings miss every key.
      const snapshots = [notificationFlowSettingsSnapshot(getDefaultStoreSettings()), notificationFlowSettingsSnapshot({})];
      for (const flow of fresh) {
        for (const settings of snapshots) {
          expect([flow.key, computeEffectiveNotificationFlow(flow, undefined, settings).enabled]).toEqual([
            flow.key,
            false,
          ]);
        }
      }
    });

    it('emitters that send their own email are marked, so the hub never sends it twice', () => {
      expect(
        adminFlows.filter((f) => f.email_sender === 'emitter').map((f) => f.key).sort(),
      ).toEqual(['cash_blind_close_email', 'cash_close_report', 'fiscal_scope_changed', 'pqr_new', 'reminder_due', 'workflow_step_notice']);
      for (const flow of customerFlows) {
        expect([flow.key, flow.email_sender]).toEqual([flow.key, 'emitter']);
      }
    });

    it('email-only flows are exactly the daily digest, the cash close emails and the suspension mail of Vendix', () => {
      expect(adminFlows.filter((f) => f.delivery === 'email_only').map((f) => f.key).sort()).toEqual(
        ['cash_blind_close_email', 'cash_close_report', 'crm_task_digest', 'subscription_suspended'],
      );
    });

    it('only «Enviar cada cierre» goes to recipients the store writes (QUI-1379)', () => {
      expect(NOTIFICATION_FLOWS.filter((f) => f.external_recipients).map((f) => f.key)).toEqual(['cash_close_report']);
    });

    /**
     * Customer flows Vendix already sends when the flows ship. §7.2: «A
     * clientes: apagados, salvo los que hoy ya se envían». A customer flow
     * added later must start off (`defaults.enabled: false`) and is not added
     * here.
     */
    const CUSTOMER_FLOWS_SENT_TODAY = [
      'account_welcome', 'account_email_verification', 'account_password_reset', 'customer_updated',
      'order_created', 'order_paid', 'order_shipped', 'order_delivered', 'order_cancelled',
      'order_refunded', 'order_status_in_app', 'payment_received_in_app', 'invoice_delivery',
      // QUI-1197 (develop) sends it before the flows ship.
      'payment_rejected_in_app',
      'customer_scheduled_order_reminder', 'customer_credit_installment_reminder', 'service_reminder',
      'booking_reschedule_approved', 'booking_reschedule_rejected', 'booking_reschedule_cancelled',
      'service_session_link', 'lodging_booking_confirmation', 'lodging_receipt_rejected',
      'lodging_guest_confirmation', 'lodging_guest_pre_arrival', 'lodging_guest_post_stay',
      'data_collection_form', 'pqr_received', 'pqr_response', 'pqr_status',
      'membership_access_credentials',
      // The templates each product assigns already went out.
      'product_acquired',
    ];

    it('§7.2: a customer flow Vendix did not send before the flows starts off', () => {
      for (const flow of customerFlows.filter((f) => !CUSTOMER_FLOWS_SENT_TODAY.includes(f.key))) {
        expect([flow.key, flow.defaults.enabled]).toEqual([flow.key, false]);
      }
      expect(customerFlows.map((f) => f.key)).toEqual(expect.arrayContaining(CUSTOMER_FLOWS_SENT_TODAY));
    });

    it('every customer flow sent today is on and its channels are the ones it uses today', () => {
      for (const flow of customerFlows.filter((f) => CUSTOMER_FLOWS_SENT_TODAY.includes(f.key))) {
        expect({ key: flow.key, ...flow.defaults }).toEqual({
          key: flow.key,
          enabled: true,
          in_app: flow.channels.in_app,
          email: flow.channels.email,
          whatsapp: false,
        });
      }
    });

    it('a bound parameter defaults to the value the store settings already use', () => {
      const settings = getDefaultStoreSettings() as unknown as Record<string, Record<string, unknown>>;
      for (const param of NOTIFICATION_FLOWS.flatMap((f) => f.params)) {
        const [section, field] = param.binding.split('.');
        const current = settings[section]?.[field];
        if (current !== undefined) expect({ key: param.key, value: param.default }).toEqual({ key: param.key, value: current });
        expect(param.default).toBeGreaterThanOrEqual(param.min);
        expect(param.default).toBeLessThanOrEqual(param.max);
      }
    });

    it('the low stock flow reads the setting that already decides it', () => {
      expect(getNotificationFlow('low_stock')?.enabled_binding).toEqual({
        path: 'notifications.low_stock_alerts',
        missing_value: true,
      });
      expect(getDefaultStoreSettings().notifications?.low_stock_alerts).toBe(true);
    });
  });

  // The screen never offers a default email that the emitter does not have.
  describe('default email of customer messages', () => {
    it('order messages and product messages only go out with a template', () => {
      expect(customerFlows.filter((f) => !f.default_email).map((f) => f.key).sort()).toEqual([
        'order_cancelled',
        'order_created',
        'order_delivered',
        'order_paid',
        'order_refunded',
        'order_shipped',
        'product_acquired',
      ]);
      expect(adminFlows.every((f) => f.default_email)).toBe(true);
    });
  });

  describe('S1.13: padlocks', () => {
    it('only the critical Vendix account notices sent today are locked', () => {
      expect(adminFlows.filter((f) => f.lock).map((f) => [f.key, f.lock!.kind])).toEqual([
        ['subscription_payment_reminder_soft', 'critical'],
        ['subscription_payment_reminder_hard', 'critical'],
        ['auto_renew_disabled_no_credential', 'critical'],
        ['auto_renew_charge_failed', 'critical'],
        ['subscription_reactivated', 'critical'],
        ['subscription_suspended', 'critical'],
      ]);
    });

    // Only an administrator can fix it.
    it('«Requiere atención» goes to the store administrators, not the whole staff', () => {
      const attention = getNotificationFlow('notification_flow_attention')!;
      expect(attention.default_recipients).toBe('store_admins');
      expect(attention.delivery).toBe('targeted');
    });
  });

  // A sound the bell never plays is not offered.
  it('QUI-1495: los avisos de un pedido, una reserva o un turno no esperan el horario de publicidad', () => {
    const isService = (key: string) => isServiceNoticeFlow(getNotificationFlow(key)!);
    for (const key of [
      'order_shipped',
      'order_ready_for_pickup',
      'customer_scheduled_order_reminder',
      'booking_reminder_customer',
      'lodging_guest_pre_arrival',
      'queue_turn_assigned',
      'queue_your_turn',
    ]) {
      expect([key, isService(key)]).toEqual([key, true]);
    }
    // Invite to buy again, ask for an opinion, or are about something else.
    for (const key of [
      'service_reminder',
      'lodging_guest_post_stay',
      'review_request',
      'account_welcome',
      'membership_expiring_customer',
      'new_order',
    ]) {
      expect([key, isService(key)]).toEqual([key, false]);
    }
  });

  describe('S1.4: bell sound', () => {
    it('flows whose emitter writes the bell row itself offer no sound', () => {
      for (const key of ['pqr_new', 'pqr_update', 'accounting_entry_failures']) {
        expect(getNotificationFlow(key)!.bell_sound).toBe(false);
      }
    });

    it('every other staff flow with a bell keeps its sound; customer flows have none', () => {
      expect(getNotificationFlow('new_order')!.bell_sound).toBe(true);
      expect(customerFlows.every((f) => !f.bell_sound)).toBe(true);
      expect(adminFlows.filter((f) => !f.channels.in_app).every((f) => !f.bell_sound)).toBe(true);
    });

    it('mandatory customer emails are locked and never go through WhatsApp', () => {
      const locked = customerFlows.filter((f) => f.lock);
      expect(locked.map((f) => f.key).sort()).toEqual(
        [
          'account_email_verification',
          'account_password_reset',
          'invoice_delivery',
          'service_reminder',
          'pqr_received',
          'pqr_response',
          'membership_access_credentials',
          'service_session_link',
        ].sort(),
      );
      expect(locked.every((f) => f.lock!.kind === 'mandatory' && f.lock!.reason.length > 0)).toBe(true);
      expect(locked.filter((f) => f.channels.whatsapp && f.key !== 'service_reminder').map((f) => f.key)).toEqual([]);
    });
  });

  describe('templates (S1.3, S1.6)', () => {
    it('a staff flow takes a template only when the hub sends its email', () => {
      for (const flow of adminFlows) {
        expect({ key: flow.key, templates: flow.templates }).toEqual({
          key: flow.key,
          // Vendix account mail offers no store email channel.
          templates: flow.email_sender === 'hub' && flow.channels.email,
        });
      }
    });

    it('only emails whose content no template can carry keep their default message (D34, D39)', () => {
      const without = customerFlows.filter((f) => !f.templates).map((f) => f.key).sort();
      expect(without).toEqual(
        [
          // Vendix sends it without a store in context.
          'account_email_verification',
          // PDF and XML attachments.
          'invoice_delivery',
          // QR image or PIN.
          'membership_access_credentials',
          // Each product picks its templates in its sheet.
          'product_acquired',
        ].sort(),
      );
    });

    it('§4.5: a locked flow with a template requires the variable that carries its content', () => {
      const required = Object.fromEntries(
        customerFlows
          .filter((f) => f.required_variables.length > 0)
          .map((f) => [f.key, f.required_variables.map((v) => v.token)]),
      );
      expect(required).toEqual({
        account_password_reset: ['account.reset_url'],
        service_session_link: ['service_session.url'],
        pqr_received: ['pqr.ticket_number'],
        pqr_response: ['pqr.ticket_number', 'pqr.response'],
        // Without the ticket number the customer cannot tell which PQR changed.
        pqr_status: ['pqr.ticket_number'],
        // The form link travels as a required variable.
        data_collection_form: ['data_collection.form_url'],
        // Without the link the message asks for nothing the customer can do.
        invoice_data_request_customer: ['invoice_data.form_url'],
        review_request: ['review.url'],
      });
      for (const flow of customerFlows.filter((f) => f.lock && f.templates)) {
        expect({
          key: flow.key,
          carried: flow.required_variables.length > 0 || flow.template_binding !== undefined,
        }).toEqual({ key: flow.key, carried: true });
      }
      expect(adminFlows.every((f) => f.required_variables.length === 0)).toBe(true);
    });

    it('«PQR resuelta o cerrada» also offers the new status and the resolution summary, not required', () => {
      const flow = customerFlows.find((f) => f.key === 'pqr_status')!;
      const tokens = getNotificationFlowVariables(flow).map((v) => v.token);
      expect(tokens).toEqual(
        expect.arrayContaining(['pqr.ticket_number', 'pqr.status', 'pqr.resolution_summary']),
      );
      expect(flow.required_variables.map((v) => v.token)).toEqual(['pqr.ticket_number']);
      expect(NOTIFICATION_FLOWS.filter((f) => f.extra_variables).map((f) => f.key)).toEqual(['booking_deposit_paid_customer', 'pqr_status']);
    });

    it('required variables are offered to the template editor with a label and a sample', () => {
      for (const flow of customerFlows.filter((f) => f.required_variables.length > 0)) {
        const variables = getNotificationFlowVariables(flow);
        for (const variable of flow.required_variables) {
          expect(variables).toContainEqual(variable);
          expect(variable.label.length > 0 && variable.sample.length > 0).toBe(true);
        }
      }
      const tokens = WA_TEMPLATE_TOKENS.map((t) => t.token);
      const own = customerFlows.flatMap((f) => f.required_variables.map((v) => v.token));
      expect(own.filter((token) => tokens.includes(token))).toEqual([]);
    });

    it('WhatsApp is only offered where a template can be chosen (WhatsApp always needs one)', () => {
      // Except the product templates: each product sheet picks its WhatsApp.
      expect(customerFlows.filter((f) => f.channels.whatsapp && !f.templates).map((f) => f.key)).toEqual([
        'product_acquired',
      ]);
    });

    it('every customer flow with templates maps back from its template scope', () => {
      for (const flow of customerFlows.filter((f) => f.templates)) {
        const scope = customerFlowTemplateScope(flow)!;
        expect(findCustomerFlowByTemplateScope(scope.scope, scope.scope_ref)?.key).toBe(flow.key);
      }
      expect(customerFlowTemplateScope(getNotificationFlow('account_welcome')!)).toEqual({
        scope: 'notification_flow',
        scope_ref: 'account_welcome',
      });
      expect(customerFlowTemplateScope(getNotificationFlow('pqr_received')!)).toEqual({
        scope: 'notification_flow',
        scope_ref: 'pqr_received',
      });
      expect(customerFlowTemplateScope(getNotificationFlow('invoice_delivery')!)).toBeNull();
      expect(customerFlowTemplateScope(getNotificationFlow('new_order')!)).toBeNull();
      expect(findCustomerFlowByTemplateScope('product', '11')?.key).toBe('product_acquired');
      expect(customerFlowTemplateScope(getNotificationFlow('product_acquired')!)).toBeNull();
    });

    it('a staff notice takes a template only when the hub sends its email (D30)', () => {
      for (const flow of NOTIFICATION_FLOWS.filter((f) => f.audience === 'admin')) {
        expect(notificationFlowTemplateScope(flow)).toEqual(
          flow.email_sender === 'hub' && flow.channels.email
            ? { scope: 'notification_flow', scope_ref: flow.key }
            : null,
        );
      }
      for (const flow of customerFlows) {
        expect(notificationFlowTemplateScope(flow)).toEqual(customerFlowTemplateScope(flow));
      }
    });

    it('existing template rows (automatic emails, order events) keep their scope', () => {
      for (const key of AUTOMATIC_EMAIL_KEYS) {
        expect(findCustomerFlowByTemplateScope('automatic_email', key)?.audience).toBe('customer');
      }
      for (const event of ORDER_TEMPLATE_EVENTS) {
        expect(findCustomerFlowByTemplateScope('order_event', event)?.key).toBe(`order_${event}`);
      }
    });
  });

  describe('settings written by the flows screen (r11 H2)', () => {
    it('lists every key outside notifications that a flow switch or param writes', () => {
      expect([...NOTIFICATION_FLOW_SETTING_PATHS].sort()).toEqual([
        'hospitality.guest_email_confirmation',
        'hospitality.guest_email_post_stay',
        'hospitality.guest_email_pre_arrival',
        'hospitality.guest_email_pre_arrival_hours',
        'inventory.low_stock_threshold',
      ]);
    });
  });

  describe('personal preferences', () => {
    it('no variant flow carries a personal preference (the preference is per type)', () => {
      const withVariant = NOTIFICATION_FLOWS.filter(
        (flow) => flow.user_preference && flow.match.some((match) => match.variant),
      ).map((flow) => flow.key);
      expect(withVariant).toEqual([]);
    });

    it('each notification type carries at most one personal preference', () => {
      const types = NOTIFICATION_FLOWS.filter((flow) => flow.user_preference).map(
        (flow) => flow.match[0]?.type,
      );
      expect(new Set(types).size).toBe(types.length);
    });
  });

  describe('lookups', () => {
    it('resolves an emission by exact variant, otherwise by its base flow', () => {
      expect(findNotificationFlowByEmission('payment_received', 'late_payment')?.key).toBe('payment_late');
      expect(findNotificationFlowByEmission('payment_received', 'customer')?.key).toBe('payment_received_in_app');
      expect(findNotificationFlowByEmission('payment_rejected', 'customer')?.key).toBe('payment_rejected_in_app');
      expect(findNotificationFlowByEmission('payment_received')?.key).toBe('payment_received');
      expect(findNotificationFlowByEmission('workflow_task', 'notify_step')?.key).toBe('workflow_step_notice');
      expect(findNotificationFlowByEmission('weekly_report', 'accounting_entry_failures')?.key).toBe(
        'accounting_entry_failures',
      );
    });

    it('QUI-1477: voice spends the single AI balance, so it has no notice of its own', () => {
      expect(NOTIFICATION_FLOWS.some((flow) => flow.key === 'ai_voice_quota_low')).toBe(false);
      expect(findNotificationFlowByEmission('ai_balance_low')?.description).toMatch(/texto, imágenes y voz/);
    });

    it('an unknown or no-emitter type has no flow (the gate applies the new-flow default)', () => {
      expect(findNotificationFlowByEmission('booking_started')).toBeUndefined();
      expect(findNotificationFlowByEmission('not_a_type', 'x')).toBeUndefined();
    });

    it('staff and customer flows sharing a notice keep distinct keys', () => {
      expect(getNotificationFlow('scheduled_order_reminder')?.audience).toBe('admin');
      expect(getNotificationFlow('customer_scheduled_order_reminder')?.template_binding).toEqual({
        scope: 'automatic_email',
        scope_ref: 'scheduled_order_reminder',
      });
    });

    it('lists the template variables of a flow with preview samples', () => {
      const staff = getNotificationFlowVariables(getNotificationFlow('new_order')!).map((v) => v.token);
      expect(staff).toEqual(expect.arrayContaining(['notification.title', 'notification.url', 'store.name']));
      expect(staff).not.toContain('order.number');

      const order = getNotificationFlowVariables(getNotificationFlow('order_created')!);
      expect(order.map((v) => v.token)).toEqual(expect.arrayContaining(['customer.first_name', 'order.number']));
      expect(order.every((v) => v.sample.length > 0)).toBe(true);
    });
  });

  describe('customer booking states (feat notif-reservas-cliente)', () => {
    const BOOKING_STATE_FLOWS = [
      'booking_created_customer',
      'booking_confirmed_customer',
      'booking_cancelled_customer',
      'booking_rescheduled_customer',
      'booking_started_customer',
      'booking_deposit_paid_customer',
      'booking_completed_customer',
      'booking_no_show_customer',
      'booking_reminder_customer',
    ];
    const flowOf = (key: string) => NOTIFICATION_FLOWS.find((f) => f.key === key);

    it('every state of the booking has a customer flow in «Reservas y citas»', () => {
      for (const key of BOOKING_STATE_FLOWS) {
        const flow = flowOf(key);
        expect({ key, audience: flow?.audience, module: flow?.module, recipients: flow?.default_recipients }).toEqual({
          key,
          audience: 'customer',
          module: 'bookings',
          recipients: 'customer',
        });
      }
    });

    it('the new booking flows start off, by email and WhatsApp, with templates and the booking variables', () => {
      for (const key of [
        'booking_created_customer',
        'booking_started_customer',
        'booking_deposit_paid_customer',
        'booking_completed_customer',
        'booking_no_show_customer',
      ]) {
        const flow = flowOf(key)!;
        expect({ key, ...flow.defaults }).toEqual({ key, enabled: false, in_app: false, email: true, whatsapp: false });
        expect({ key, ...flow.channels }).toEqual({ key, in_app: false, email: true, whatsapp: true });
        expect([key, flow.templates, flow.lock]).toEqual([key, true, null]);
        expect(flow.variable_groups).toEqual(['customer', 'booking', 'store', 'extra']);
        expect(flow.match).toEqual([]);
      }
      expect(flowOf('booking_deposit_paid_customer')!.extra_variables?.map((v) => v.token)).toEqual(['deposit.amount']);
      // The template editor offers it next to the booking variables.
      const offered = getNotificationFlowVariables(flowOf('booking_deposit_paid_customer')!);
      expect(offered).toContainEqual({ token: 'deposit.amount', label: 'Valor de este anticipo', sample: '$40.000' });
      expect(offered.map((v) => v.token)).toEqual(expect.arrayContaining(['booking.number', 'booking.date', 'booking.time', 'booking.deposit_paid']));
    });

    it('they are shown only to stores whose industry has bookings (orders_reservations)', () => {
      const bookings = NOTIFICATION_FLOW_MODULES.find((m) => m.key === 'bookings')!;
      expect(bookings.module_keys).toEqual(['orders_reservations']);
      expect(MODULE_INDUSTRIES.orders_reservations).toEqual(['service']);
      for (const key of BOOKING_STATE_FLOWS) {
        const flow = flowOf(key)!;
        expect([key, flow.module_keys ?? bookings.module_keys]).toEqual([key, ['orders_reservations']]);
      }
    });

    it('the staff booking flows keep their keys, audience and defaults', () => {
      for (const key of [
        'booking_created', 'booking_confirmed', 'booking_cancelled', 'booking_no_show', 'booking_reminder',
        'booking_rescheduled', 'booking_completed', 'booking_confirmation_request', 'booking_auto_cancelled',
      ]) {
        const flow = flowOf(key)!;
        expect([key, flow.audience, flow.module, flow.defaults.enabled, flow.defaults.in_app]).toEqual([key, 'admin', 'bookings', true, true]);
      }
    });
  });
});

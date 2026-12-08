import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { MODULE_INDUSTRIES } from '../../../../common/access/module-industries';
import { WA_TEMPLATE_TOKENS } from '../../customers/crm/templates/whatsapp-templates';
import { getDefaultStoreSettings } from '../../settings/defaults/default-store-settings';
import {
  AUTOMATIC_EMAIL_KEYS,
  ORDER_TEMPLATE_EVENTS,
} from '../../template-flows/template-flows.types';
import { DINER_TABLE_ECHO_TYPES } from '../notification-bell-stream.filter';
import {
  NOTIFICATION_FLOWS,
  NOTIFICATION_FLOW_MODULES,
  VENDIX_ACCOUNT_EMAIL_NOTE,
  NO_EMITTER_NOTIFICATION_TYPES,
  customerFlowTemplateScope,
  notificationFlowTemplateScope,
  findCustomerFlowByTemplateScope,
  findNotificationFlowByEmission,
  getNotificationFlow,
  getNotificationFlowVariables,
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
  'domains/store/documents/signatures/signature-delivery.service.ts': 'signature link the store sends by hand',
  'domains/store/invoicing/delivery/invoice-delivery.service.ts': 'fiscal document delivery (DIAN), not a notice',
  'domains/store/membership-access/membership-access.service.ts': 'membership_access_credentials is a locked mandatory flow',
  'domains/store/notifications/my-notifications.service.ts': 'test email the user asks for from My notifications',
  'domains/store/quotations/quotations.service.ts': 'quotation the store sends by hand',
  'domains/store/settings/email-template-library/email-template-library.service.ts': 'template test send by hand',
  'domains/store/template-flows/email-template.sender.ts': 'low-level sender; its callers ask the customer flow',
  'domains/store/workflows/connectors/connectors.service.ts': 'workflow connector configured by the store',
  'domains/store/workflows/engine/actions/connectors.actions.ts': 'workflow action configured by the store',
  'domains/store/workflows/tracking/workflow-tracking-links.service.ts': 'workflow tracking link configured by the store',
  'domains/superadmin/subscriptions/fiscal/platform-delivery.service.ts': 'platform (Vendix) fiscal delivery, not a store notice',
  'domains/superadmin/workflows-ops/workflows-ops-alerts.service.ts': 'platform operations alert, not a store notice',
  'domains/support/notifications/support-notifications.service.ts': 'platform support tickets, not a store notice',
  // r3 H9: outside domains/ too. Vendix billing mail goes to the organization
  // address and settings are per store, never per organization (D80).
  'jobs/email-notifications.processor.ts': 'Vendix subscription billing mail to the organization address (D80)',
  'jobs/payment-confirmed-email.job.ts': 'Vendix subscription payment receipt to the organization address (D80)',
  'common/incidents/platform-incident.service.ts': 'platform (Vendix) incident alert, not a store notice',
  'email/email.controller.ts': 'account emails (verification, password reset, welcome, onboarding)',
  'messaging/providers/ses-email.provider.ts': 'low-level transport; its callers ask their flow',
  'test/test.controller.ts': 'developer test endpoint, not a notice',
};

/**
 * Sends inside a file that asks its flows, whose own method does not ask
 * one (r5 H5): `<path>#<method>#<callee>` with the reason.
 */
const SENDS_GATED_BY_CALLER: Record<string, string> = {
  'domains/auth/auth.service.ts#registerOwner#sendVerificationEmail':
    'account verification of the organization owner, before any store exists: not a notice',
  'domains/auth/auth.service.ts#registerStaff#sendWelcomeEmail': 'staff account welcome: no store flow governs staff accounts',
  'domains/auth/auth.service.ts#sendEmailVerification#sendVerificationEmail':
    'account_email_verification is a locked mandatory flow; its welcome asks «Bienvenida» (welcomeDefaultOnResend)',
  'domains/auth/auth.service.ts#deliverPasswordResetEmail#sendPasswordResetEmail':
    'callers ask account_password_reset first (forgotPasswordCustomer); the staff reset is an account email',
  'domains/organization/settings/fiscal-scope-events.listener.ts#handleFiscalScopeChanged#sendEmail':
    'asks fiscal_scope_changed of every store through emailAllowed before sending',
  'domains/store/notifications/notification-email.service.ts#send#sendEmail':
    'the hub sender itself: every caller passes the flow already resolved',
  'domains/store/service-sessions/service-sessions.service.ts#sendDefaultAccessEmail#sendEmail':
    'its caller asks service_session_link and only falls back to the default email',
};

/**
 * Producers of the `email-notifications` queue (r4 H3, r4 H10): Vendix account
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

/** Flows whose email Vendix sends to the organization (r4 H3). */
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
 * ask its flow (r4 H10).
 */
const BELL_ROW_WRITERS = [
  'domains/store/notifications/notifications.service.ts',
  'domains/store/notifications/notification-dispatcher.service.ts',
  'domains/support/pqr/pqr-notifications.listener.ts',
  'jobs/accounting-entry-failures-alert.job.ts',
];

/**
 * Events pushed with an id on the per-store stream that reach the staff bell
 * without a flow, as they did before the module (r4 H1, r4 H10, D85).
 */
const STORE_STREAM_NOTICES_OUTSIDE_FLOWS: Record<string, string> = {
  item_added: 'diner added items to the table bill; reached the waiter bell before the module',
  guest_count_changed: 'diner changed the guest count; reached the waiter bell before the module',
  'service_session.progress': 'service session progress; reached the bell before the module',
};

/** Direct WhatsApp template senders, each sent by hand or configured by the store (r4 H10). */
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
/** A WhatsApp template sent directly, or every template assigned to a scope (r5 H1). */
const WHATSAPP_TEMPLATE_CALL = /\.(sendTemplate|dispatchAssigned)\(/;
/** Helpers of an emitter that ask the flow on behalf of the send that follows. */
const FLOW_GATE_HELPERS = /sendsDefaultCustomerEmail|sentWithStoreTemplate|welcomeDefaultOnResend/;
/** A class method or function declaration, at most one indentation level deep. */
const METHOD_START = /^(?: {2})?(?:export )?(?:(?:private|public|protected|static|async)\s+)*(?:function\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\(/;

/**
 * Sends matching `call` whose own method never asks a flow before the call
 * (r5 H5: per call, not per file): `<method>#<callee>` of each one, with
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
      expect(enumTypes.length).toBe(98);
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

    it('every producer of the Vendix account email queue is documented (r4 H3)', () => {
      const producers = sourceFiles(SRC_ROOT)
        .filter((path) => EMAIL_QUEUE_PRODUCER.test(readFileSync(path, 'utf8')))
        .map((path) => relative(SRC_ROOT, path).split('\\').join('/'));
      expect(producers.filter((path) => !(path in VENDIX_ACCOUNT_EMAIL_QUEUERS))).toEqual([]);
      expect(Object.keys(VENDIX_ACCOUNT_EMAIL_QUEUERS).filter((path) => !producers.includes(path))).toEqual([]);
    });

    it('every direct writer of bell rows asks its flow (r4 H10)', () => {
      const writers = sourceFiles(SRC_ROOT)
        .map((path) => ({ path: relative(SRC_ROOT, path).split('\\').join('/'), text: readFileSync(path, 'utf8') }))
        .filter(({ text }) => /\bnotifications\.(create|createMany)\(/.test(text));
      expect(writers.map(({ path }) => path).sort()).toEqual([...BELL_ROW_WRITERS].sort());
      expect(writers.filter(({ text }) => !FLOW_GATE.test(text) && !/resolveEmission|flowPolicy/.test(text)).map(({ path }) => path)).toEqual(
        [],
      );
    });

    it('every notice pushed with an id on the store stream is a flow, a diner echo or a documented exception (r4 H10)', () => {
      const flowTypes = new Set<string>(NOTIFICATION_FLOWS.flatMap((f) => f.match.map((m) => m.type)));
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

    it('the gate is looked for in the method of each send, not anywhere in the file (r5 H5)', () => {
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

    it('every direct WhatsApp template sender asks its flow or is a documented exemption (r4 H10)', () => {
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

    it('every flow_variant an emitter writes belongs to a flow, so it never falls back silently (r4 H10)', () => {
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

    it('keeps the inventory size of the plan: 88 staff flows and 31 customer flows', () => {
      // 87 of the plan plus the suspension of the subscription (r4 H3); the
      // product templates became «Producto o servicio adquirido» (r5 H1).
      expect(adminFlows).toHaveLength(88);
      expect(customerFlows).toHaveLength(31);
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

    it('Vendix account emails: no store email channel, the note and the lock (r4 H3)', () => {
      for (const key of VENDIX_ACCOUNT_EMAIL_FLOWS) {
        const flow = getNotificationFlow(key)!;
        expect({ key, email: flow.channels.email, note: flow.email_note, lock: flow.lock?.kind }).toEqual({
          key,
          email: false,
          note: VENDIX_ACCOUNT_EMAIL_NOTE,
          lock: 'critical',
        });
      }
      expect(NO_EMITTER_NOTIFICATION_TYPES.find((t) => t.type === 'subscription_blocked')?.reason).toMatch(/ni correo/);
    });

    it('a mandatory customer email without template explains why; the form link is a required variable (r4 H8)', () => {
      const verification = getNotificationFlow('account_email_verification')!;
      expect(verification.templates).toBe(false);
      expect(verification.email_note).toMatch(/plantilla/);
      const form = getNotificationFlow('data_collection_form')!;
      expect(form.templates).toBe(true);
      expect(form.required_variables.map((v) => v.token)).toEqual(['data_collection.form_url']);
      expect(NOTIFICATION_FLOWS.filter((f) => f.audience === 'customer' && f.channels.email && !f.templates && !f.email_note).map((f) => f.key)).toEqual([]);
    });

    it('only broadcast staff flows let the store choose recipients', () => {
      for (const flow of adminFlows) {
        expect({ key: flow.key, all: flow.default_recipients === 'all_staff' }).toEqual({
          key: flow.key,
          all: flow.delivery === 'broadcast',
        });
      }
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
      // The PQR module mails the store address on every new PQR (r2 H4).
      'pqr_new',
    ];

    it('every staff flow is on, in the bell (unless email only) and without WhatsApp', () => {
      for (const flow of adminFlows) {
        expect({ key: flow.key, ...flow.defaults }).toEqual({
          key: flow.key,
          enabled: true,
          in_app: flow.delivery !== 'email_only',
          email: EMAIL_TODAY.includes(flow.key),
          whatsapp: false,
        });
      }
    });

    it('emitters that send their own email are marked, so the hub never sends it twice', () => {
      expect(
        adminFlows.filter((f) => f.email_sender === 'emitter').map((f) => f.key).sort(),
      ).toEqual(['cash_blind_close_email', 'fiscal_scope_changed', 'pqr_new', 'reminder_due', 'workflow_step_notice']);
      for (const flow of customerFlows) {
        expect([flow.key, flow.email_sender]).toEqual([flow.key, 'emitter']);
      }
    });

    it('email-only flows are exactly the daily digest, the blind cash close and the suspension mail of Vendix', () => {
      expect(adminFlows.filter((f) => f.delivery === 'email_only').map((f) => f.key).sort()).toEqual(
        ['cash_blind_close_email', 'crm_task_digest', 'subscription_suspended'],
      );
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
      'customer_scheduled_order_reminder', 'customer_credit_installment_reminder', 'service_reminder',
      'booking_reschedule_approved', 'booking_reschedule_rejected', 'booking_reschedule_cancelled',
      'service_session_link', 'lodging_booking_confirmation', 'lodging_receipt_rejected',
      'lodging_guest_confirmation', 'lodging_guest_pre_arrival', 'lodging_guest_post_stay',
      'data_collection_form', 'pqr_received', 'pqr_response', 'pqr_status',
      'membership_access_credentials',
      // The templates each product assigns already went out (r5 H1).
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

  describe('S1.13: padlocks', () => {
    it('critical Vendix account notices and «Requiere atención» are locked', () => {
      expect(adminFlows.filter((f) => f.lock).map((f) => [f.key, f.lock!.kind])).toEqual([
        ['subscription_payment_reminder_soft', 'critical'],
        ['subscription_payment_reminder_hard', 'critical'],
        ['auto_renew_disabled_no_credential', 'critical'],
        ['auto_renew_charge_failed', 'critical'],
        ['subscription_reactivated', 'critical'],
        ['subscription_suspended', 'critical'],
        ['notification_flow_attention', 'critical'],
      ]);
    });

    // r3 H7: only an administrator can fix it.
    it('«Requiere atención» goes to the store administrators, not the whole staff', () => {
      const attention = getNotificationFlow('notification_flow_attention')!;
      expect(attention.default_recipients).toBe('store_admins');
      expect(attention.delivery).toBe('targeted');
    });
  });

  // r3 H8: a sound the bell never plays is not offered.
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
          // Vendix account mail offers no store email channel (r4 H3).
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
          // Each product picks its templates in its sheet (r5 H1).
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
        // r4 H8: the form link travels as a required variable.
        data_collection_form: ['data_collection.form_url'],
      });
      for (const flow of customerFlows.filter((f) => f.lock && f.templates)) {
        expect({
          key: flow.key,
          carried: flow.required_variables.length > 0 || flow.template_binding !== undefined,
        }).toEqual({ key: flow.key, carried: true });
      }
      expect(adminFlows.every((f) => f.required_variables.length === 0)).toBe(true);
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
      // Except the product templates: each product sheet picks its WhatsApp (r5 H1).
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

  describe('lookups', () => {
    it('resolves an emission by exact variant, otherwise by its base flow', () => {
      expect(findNotificationFlowByEmission('payment_received', 'late_payment')?.key).toBe('payment_late');
      expect(findNotificationFlowByEmission('payment_received', 'customer')?.key).toBe('payment_received_in_app');
      expect(findNotificationFlowByEmission('payment_received')?.key).toBe('payment_received');
      expect(findNotificationFlowByEmission('workflow_task', 'notify_step')?.key).toBe('workflow_step_notice');
      expect(findNotificationFlowByEmission('weekly_report', 'accounting_entry_failures')?.key).toBe(
        'accounting_entry_failures',
      );
    });

    it('an unknown or no-emitter type has no flow (the gate applies the new-flow default)', () => {
      expect(findNotificationFlowByEmission('review_moderated')).toBeUndefined();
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
});

import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import { MODULE_INDUSTRIES } from '../../../../common/access/module-industries';
import { WA_TEMPLATE_TOKENS } from '../../customers/crm/templates/whatsapp-templates';
import { getDefaultStoreSettings } from '../../settings/defaults/default-store-settings';
import {
  AUTOMATIC_EMAIL_KEYS,
  ORDER_TEMPLATE_EVENTS,
} from '../../template-flows/template-flows.types';
import {
  NOTIFICATION_FLOWS,
  NOTIFICATION_FLOW_MODULES,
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

const EMAIL_SEND_CALL = /(emailService|email_service|this\.email)\.send[A-Za-z]*\(/;
const FLOW_GATE = /NotificationFlowPolicyService|flowPolicy|flow_policy|CustomerFlowSender|customerFlowSender|flow_key/;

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
        .filter(({ path, text }) => !FLOW_GATE.test(text) && !(path in EMAIL_SENDERS_OUTSIDE_FLOWS))
        .map(({ path }) => path);
      expect(ungated).toEqual([]);
      const known = new Set(senders.map(({ path }) => path));
      const stale = Object.keys(EMAIL_SENDERS_OUTSIDE_FLOWS).filter((path) => !known.has(path));
      expect(stale).toEqual([]);
    });

    it('sees a type passed through a constant, not only a quoted literal', () => {
      expect(typeConstantNames('lodging_rnt_renewal')).toContain('RNT_RENEWAL_NOTIFICATION_TYPE');
      expect(namesType('this.notify(RNT_RENEWAL_NOTIFICATION_TYPE)', 'lodging_rnt_renewal')).toBe(true);
      expect(namesType('this.notify(OTHER_TYPE)', 'lodging_rnt_renewal')).toBe(false);
    });

    it('keeps the inventory size of the plan: 87 staff flows and 30 customer flows', () => {
      expect(adminFlows).toHaveLength(87);
      expect(customerFlows).toHaveLength(30);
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

    it('email-only flows are exactly the daily digest and the blind cash close', () => {
      expect(adminFlows.filter((f) => f.delivery === 'email_only').map((f) => f.key).sort()).toEqual(
        ['cash_blind_close_email', 'crm_task_digest'],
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
          templates: flow.email_sender === 'hub',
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
          // The form link is not a variable.
          'data_collection_form',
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
      expect(customerFlows.filter((f) => f.channels.whatsapp && !f.templates).map((f) => f.key)).toEqual([]);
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
      expect(findCustomerFlowByTemplateScope('product', '11')).toBeUndefined();
    });

    it('a staff notice takes a template only when the hub sends its email (D30)', () => {
      for (const flow of NOTIFICATION_FLOWS.filter((f) => f.audience === 'admin')) {
        expect(notificationFlowTemplateScope(flow)).toEqual(
          flow.email_sender === 'hub' ? { scope: 'notification_flow', scope_ref: flow.key } : null,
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

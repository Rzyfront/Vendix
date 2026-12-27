import { Inject, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { buildRoleVisibilityWhere } from '../../../../common/utils/role-scope.util';
import { CUSTOMER_ROLE_NAME } from '../../../../common/utils/vendix-user.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  extractEmailTemplateVariables,
  type EmailTemplateData,
} from '../../../../email/services/email-template-variables';
import { waTemplateSendBlocker } from '../../customers/crm/templates/whatsapp-templates';
import { waTemplateStoredFiles } from '../../template-flows/carousel-media';
import { TemplateAssignmentsService } from '../../template-flows/template-assignments.service';
import { TemplateDispatchService } from '../../template-flows/template-dispatch.service';
import type {
  TemplateChannel,
  TemplateDispatchResult,
} from '../../template-flows/template-flows.types';
import type { EmailResult } from '../../../../email/interfaces/email.interface';
import { NotificationEmailService } from '../notification-email.service';
import { NotificationRecipientsService } from '../notification-recipients.service';
import { AuditAction, AuditService } from '../../../../common/audit/audit.service';
import {
  acquireDailyTest,
  acquireDailyWhatsappTest,
  releaseDailyTest,
  releaseDailyWhatsappTest,
  acquireNotificationTestSlot,
  releaseNotificationTestSlot,
} from '../notification-test-cooldown';
import { maskEmail } from '../my-notifications.service';
import {
  NOTIFICATION_FLOWS,
  NOTIFICATION_FLOWS_HIDDEN_UNTIL_RELEASE,
  NOTIFICATION_FLOW_MODULES,
  findCustomerFlowByTemplateScope,
  getNotificationFlow,
  getNotificationFlowVariables,
  notificationFlowTemplateScope,
} from './notification-flow-catalog';
import {
  NOTIFICATION_FLOW_SOUND_DEFAULT,
  NOTIFICATION_FLOW_SOUND_NONE,
  NotificationFlowPolicyService,
  computeEffectiveNotificationFlow,
  configuredNotificationFlowChannels,
  isNotificationFlowParamValue,
  notificationFlowSettingsSnapshot,
  notificationFlowParamValue,
  parseNotificationFlowRecipients,
  takesCopies,
  type NotificationFlowRecipientsOverride,
  type NotificationFlowSettingsSnapshot,
} from './notification-flow-policy.service';
import { NOTIFICATION_FLOWS_ROUTE } from './notification-flow-attention.listener';
import {
  NOTIFICATION_FLOW_ATTENTION_MARKED,
  NOTIFICATION_FLOW_WHATSAPP_RESTORED,
  type NotificationFlowAttentionMarkedEvent,
  type NotificationFlowAttentionReason,
  type NotificationFlowWhatsappRestoredEvent,
} from './notification-flow-attention.events';
import {
  connectedWhatsappChannelWhere,
  waAttentionProblem,
  waTemplateBindingsWithSlots,
  waTemplateFlowVariablesComplete,
  waTemplateVariableSlots,
  type WaFlowTemplateState,
} from './notification-flow-whatsapp';
import type {
  NotificationFlowAudience,
  NotificationFlowChannels,
  NotificationFlowDefinition,
  NotificationFlowDelivery,
  NotificationFlowLock,
  NotificationFlowModule,
  NotificationFlowParam,
  NotificationFlowRecipients,
  NotificationFlowTemplateBinding,
  NotificationFlowVariable,
} from './notification-flow.types';
import type {
  AssignNotificationFlowWhatsappVariablesDto,
  BulkUpdateNotificationFlowsDto,
  NotificationFlowRecipientsDto,
  TestNotificationFlowDto,
  UpdateNotificationFlowDto,
} from './dto';

/** Template the store assigned to a flow for one channel. */
export interface NotificationFlowTemplateView {
  template_id: number;
  /** Off = the assignment is kept but the default message goes out. */
  enabled: boolean;
}

export interface NotificationFlowParamView extends Omit<NotificationFlowParam, 'binding'> {
  value: number;
  /** Store setting (`<section>.<field>`) the value is read from and written to. */
  setting: string;
}

/** One flow as the settings screen shows it (S7.1). */
export interface NotificationFlowView {
  key: string;
  audience: NotificationFlowAudience;
  module: NotificationFlowModule;
  name: string;
  description: string;
  keywords: readonly string[];
  /** Channels the flow offers. */
  channels: NotificationFlowChannels;
  delivery: NotificationFlowDelivery;
  /** QUI-1379: the store writes who receives it (`store/notification-recipients`). */
  external_recipients: boolean;
  default_recipients: NotificationFlowRecipients;
  lock: NotificationFlowLock | null;
  /** `panel_ui` keys that make it visible (any of them active), empty = always. */
  module_keys: readonly string[];
  /** The store may pick its own email (and WhatsApp) template. */
  templates: boolean;
  /** `product`: each product sheet picks its templates; here only the switches. */
  template_source: 'flow' | 'product';
  /** Why its email is not configurable here (Vendix mails the organization, mandatory content). */
  email_note: string | null;
  /** Without a store template a default email goes out (false: nothing goes out). */
  default_email: boolean;
  /** Variables its templates may use, with preview samples. */
  variables: NotificationFlowVariable[];
  /** Variables every template of the flow must use (access link, PQR response). */
  required_tokens: string[];
  params: NotificationFlowParamView[];
  /** Store setting that holds the master switch (`<section>.<field>`), `null` = the flow row. */
  enabled_setting: string | null;
  /** The flow plays a sound on the bell (staff flow whose notice goes through the stream). */
  takes_sound: boolean;
  /** Master switch, effective (bound settings included). */
  enabled: boolean;
  /** Bell, as configured (applies while the flow is on). */
  in_app: boolean;
  /** `default` (store sound), `none` or a catalog sound id. */
  sound: string;
  email_enabled: boolean;
  email_template: NotificationFlowTemplateView | null;
  /** WhatsApp goes out while the flow is on (template on, not stopped, not switched off). */
  whatsapp_enabled: boolean;
  whatsapp_template: NotificationFlowTemplateView | null;
  /**
   * Variables of the WhatsApp template of the flow, in the order the sender
   * fills them, with the data bound to each (`assigned`: data of this flow).
   * `null` without a WhatsApp template.
   */
  whatsapp_variables: NotificationFlowWhatsappVariableView[] | null;
  /**
   * Broadcast staff flows: who receives the notice (`null` = today's
   * recipients). Targeted staff flows: roles and people that also get a copy
   * (`null` = no copies, S8.4). Other flows: always `null`.
   */
  recipients: NotificationFlowRecipientsOverride | null;
  needs_attention: boolean;
  attention_reason: string | null;
  attention_since: Date | null;
}

export interface NotificationFlowWhatsappVariableView {
  /** Where its binding lives: `header`, `body.0`, `button.1`, `card.0.body.0`… */
  key: string;
  /** Meta's example: what goes out while the variable has no data. */
  example: string;
  /** Data bound to it, `''` = fixed text. */
  token: string;
  /** Bound to data this flow has. */
  assigned: boolean;
}

export interface NotificationFlowsView {
  audience: NotificationFlowAudience;
  /** Groups with flows of this audience, in screen order. */
  modules: { key: NotificationFlowModule; label: string; module_keys: readonly string[] }[];
  flows: NotificationFlowView[];
  /** The store has a WhatsApp number connected (S1.7). */
  whatsapp_connected: boolean;
  /** Sound of `default` (`notifications.sound_id`); `null` = silent. */
  default_sound_id: string | null;
}

export interface NotificationFlowsBulkResult {
  /** Flows the action changed. */
  updated: string[];
  /** Flows of the group it could not change (locked, or without that channel). */
  skipped: string[];
}

export type NotificationFlowTestStatus = 'sent' | 'failed' | 'no_address' | 'store_disabled';

export interface NotificationFlowTestResult {
  channel: TemplateChannel;
  status: NotificationFlowTestStatus;
  /** Masked address it went to (`j***@correo.com`, `***4567`). */
  to: string | null;
  /** Why it did not go out: one of `NOTIFICATION_FLOW_TEST_REASONS`, never the raw provider text. */
  reason?: NotificationFlowTestReason;
}

/**
 * Closed set of reasons a test may give back to the browser. Anything else
 * (Prisma, Meta or SMTP messages) becomes `provider_error`; the raw text
 * stays in the server log.
 */
export const NOTIFICATION_FLOW_TEST_REASONS = [
  'template_not_found',
  'template_inactive',
  'template_not_sendable',
  'missing_required_token',
  'no_address',
  'no_recipient_email',
  'opted_out',
  'no_marketing_consent',
  'duplicate',
  'media_unavailable',
  'channel_unavailable',
  'no_default_email',
  'provider_error',
] as const;

export type NotificationFlowTestReason = (typeof NOTIFICATION_FLOW_TEST_REASONS)[number];

export function notificationFlowTestReason(raw: string | null | undefined): NotificationFlowTestReason {
  return (NOTIFICATION_FLOW_TEST_REASONS as readonly string[]).includes(raw ?? '')
    ? (raw as NotificationFlowTestReason)
    : 'provider_error';
}

type FlowOverrideRow = {
  flow_key: string;
  enabled: boolean | null;
  in_app: boolean | null;
  sound: string | null;
  email_enabled: boolean | null;
  whatsapp_enabled: boolean | null;
  recipients: Prisma.JsonValue;
  needs_attention: boolean;
  attention_reason: string | null;
  attention_since: Date | null;
};

type OverrideChanges = Omit<Prisma.store_notification_flowsUncheckedCreateInput, 'store_id' | 'flow_key'>;
type SettingWrites = Record<string, boolean | number>;
type TestPlan =
  | { kind: 'whatsapp'; template_id: number }
  | { kind: 'customer_email'; template_id: number }
  | { kind: 'staff_email'; template_id: number | null | undefined }
  /** Default email of the flow, rendered as a sample with the data of its variables. */
  | { kind: 'default_sample'; behind_store_master: boolean }
  | { kind: 'no_default_email' };
type AssignmentRow = { scope: string; scope_ref: string; channel: string; template_id: number; enabled: boolean };
type FlowsState = {
  overrides: Map<string, FlowOverrideRow>;
  settings: unknown;
  snapshot: NotificationFlowSettingsSnapshot;
  assignments: Map<string, AssignmentRow>;
  whatsapp_templates: Map<number, { components: Prisma.JsonValue; variable_bindings: Prisma.JsonValue }>;
};

const OVERRIDE_SELECT = {
  flow_key: true,
  enabled: true,
  in_app: true,
  sound: true,
  email_enabled: true,
  whatsapp_enabled: true,
  recipients: true,
  needs_attention: true,
  attention_reason: true,
  attention_since: true,
} as const;

/** Permission the CRM asks to edit WhatsApp templates (`whatsapp-templates.controller.ts`). */
export const WHATSAPP_TEMPLATES_PERMISSION = 'store:social_sales:manage';
/** What `PUT store/template-assignments` asked to assign an e-mail template before QUI-1196. */
export const EMAIL_TEMPLATES_PERMISSION = 'store:email_templates:write';

/** Scopes where flow templates live (`notificationFlowTemplateScope`). */
const TEMPLATE_SCOPES = [
  ...new Set(
    NOTIFICATION_FLOWS.flatMap((flow) => notificationFlowTemplateScope(flow)?.scope ?? []),
  ),
];

/**
 * Admin bell sound applies only to staff flows whose bell notice goes through
 * the staff stream; a bell row its emitter writes itself never sounds.
 */
function takesSound(flow: NotificationFlowDefinition): boolean {
  return flow.audience === 'admin' && flow.channels.in_app && flow.bell_sound;
}

function assignmentKey(binding: NotificationFlowTemplateBinding, channel: TemplateChannel): string {
  return `${binding.scope}:${binding.scope_ref}:${channel}`;
}

/** Sets `value` at a dotted path, creating the objects on the way. */
function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split('.');
  let current = target;
  for (const part of parts.slice(0, -1)) {
    const next = current[part];
    if (!next || typeof next !== 'object' || Array.isArray(next)) current[part] = {};
    current = current[part] as Record<string, unknown>;
  }
  current[parts[parts.length - 1]] = value;
}

/** `+57 300 123 4567` → `***4567`. */
function maskPhone(phone: string | null | undefined): string | null {
  const digits = (phone ?? '').replace(/\D/g, '');
  return digits ? `***${digits.slice(-4)}` : null;
}

/** Preview data of a flow: each variable filled with its sample. */
function sampleData(variables: readonly NotificationFlowVariable[]): EmailTemplateData {
  const data: Record<string, unknown> = {};
  for (const variable of variables) setPath(data, variable.token, variable.sample);
  return data;
}

/**
 * Body of the default-email sample: the default email of a customer
 * notice and the staff email an emitter writes are built by each module with
 * the real data of the case, so the test sends the Vendix default layout with
 * what the notice is about and the sample data of its variables.
 */
export function defaultEmailSampleBody(flow: NotificationFlowDefinition): string {
  const samples = getNotificationFlowVariables(flow)
    .filter((variable) => variable.sample)
    .map((variable) => `${variable.label}: ${variable.sample}`);
  const lines = [
    `Prueba del correo por defecto de Vendix del aviso «${flow.name}». ${flow.description}`,
    'El correo real lleva los datos de cada caso.',
  ];
  if (samples.length) lines.push(`Datos de ejemplo: ${samples.join(' · ')}.`);
  return lines.join('\n\n');
}

/**
 * QUI-1196 · Settings API of the notification flows of the store in context
 * (S7.1, S6.6): read by audience, change one flow, change a whole group and
 * send a test to the person asking.
 *
 * Every read and write goes through `StorePrismaService` (store of the
 * request) and every role, person, template and sound a request names is
 * checked against that same store (S1.16). The catalog decides what can be
 * changed: a locked flow is never switched off (S1.13), WhatsApp is never
 * turned on without a connected number and an approved template whose
 * variables are all assigned (S1.8), and the values bound to an existing
 * setting are written to that setting (D3). After a change the gate cache of
 * the store is dropped.
 */
/** Reads of the WhatsApp checks: the scoped client, or a transaction that locked the rows. */
type WhatsappReadClient = Pick<Prisma.TransactionClient, 'social_channels' | 'crm_message_templates'>;

@Injectable()
export class NotificationFlowsService {
  private readonly logger = new Logger(NotificationFlowsService.name);
  /** Fallback of the test cooldown when Redis does not answer. */
  private readonly lastTest = new Map<string, number>();
  /** WhatsApp tests per store and day when Redis is unreachable. */
  private readonly whatsappTestsToday = new Map<string, number>();
  /** Email tests per store and day when Redis is unreachable. */
  private readonly emailTestsToday = new Map<string, number>();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly global_prisma: GlobalPrismaService,
    private readonly policy: NotificationFlowPolicyService,
    private readonly assignments: TemplateAssignmentsService,
    private readonly dispatch: TemplateDispatchService,
    private readonly recipients_service: NotificationRecipientsService,
    private readonly email_service: NotificationEmailService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly events: EventEmitter2,
    private readonly audit: AuditService,
  ) {}

  async list(audience: NotificationFlowAudience): Promise<NotificationFlowsView> {
    const { store_id } = this.context();
    // Flows of a feature not released yet deliver but are not listed (O5).
    const flows = NOTIFICATION_FLOWS.filter(
      (flow) => flow.audience === audience && !NOTIFICATION_FLOWS_HIDDEN_UNTIL_RELEASE.has(flow.key),
    );
    const [state, whatsapp] = await Promise.all([
      this.loadState(),
      this.prisma.social_channels.findFirst({
        where: connectedWhatsappChannelWhere(store_id),
        select: { id: true },
      }),
    ]);
    const used = new Set(flows.map((flow) => flow.module));
    return {
      audience,
      modules: NOTIFICATION_FLOW_MODULES.filter((module) => used.has(module.key)).map(
        ({ key, label, module_keys }) => ({ key, label, module_keys }),
      ),
      flows: flows.map((flow) => this.toView(flow, state)),
      whatsapp_connected: !!whatsapp,
      default_sound_id: state.snapshot.sound_id ?? null,
    };
  }

  async update(flow_key: string, dto: UpdateNotificationFlowDto): Promise<NotificationFlowView> {
    const { store_id, organization_id } = this.context();
    const flow = this.flowOrFail(flow_key);
    const changes: OverrideChanges = {};
    const settings: SettingWrites = {};

    if (dto.enabled !== undefined) this.applyEnabled(flow, dto.enabled, changes, settings, true);
    if (dto.in_app !== undefined) {
      if (!flow.channels.in_app) this.unavailable();
      if (flow.lock && !dto.in_app) throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_LOCKED);
      changes.in_app = dto.in_app;
    }
    if (dto.sound !== undefined) {
      if (!takesSound(flow)) this.unavailable();
      changes.sound = await this.validSound(dto.sound);
    }
    if (dto.email_enabled !== undefined) {
      if (!flow.channels.email) this.unavailable();
      if (flow.lock && flow.audience === 'customer' && !dto.email_enabled) {
        throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_LOCKED);
      }
      changes.email_enabled = dto.email_enabled;
    }
    if (dto.recipients !== undefined) {
      if (flow.delivery !== 'broadcast' && !takesCopies(flow)) this.unavailable();
      changes.recipients = dto.recipients
        ? await this.validRecipients(store_id, organization_id, dto.recipients)
        : Prisma.DbNull;
      // A locked notice reaches everyone it reaches today: narrowing it to a
      // role nobody holds would switch it off (S1.13).
      if (flow.lock && changes.recipients !== Prisma.DbNull) {
        throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_LOCKED);
      }
    }
    if (dto.params !== undefined) Object.assign(settings, this.validParams(flow, dto.params));

    const binding = notificationFlowTemplateScope(flow);
    // Choosing a template here replaces `PUT store/template-assignments`, so it
    // keeps the template permissions that route asked on top of
    // `store:settings:update`. Going back to the default e-mail or switching
    // WhatsApp off needs no template permission.
    if (typeof dto.email_template_id === 'number') {
      this.requirePermission(EMAIL_TEMPLATES_PERMISSION, 'Elegir la plantilla de correo de un aviso');
    }
    if (typeof dto.whatsapp_template_id === 'number' || dto.whatsapp_enabled === true) {
      this.requirePermission(WHATSAPP_TEMPLATES_PERMISSION, 'Elegir o activar la plantilla de WhatsApp de un aviso');
    }
    if (dto.email_template_id !== undefined) {
      if (!binding || !flow.channels.email) this.unavailable();
      if (dto.email_template_id !== null) await this.assertEmailTemplate(flow, dto.email_template_id);
    }
    const whatsapp =
      dto.whatsapp_enabled !== undefined || dto.whatsapp_template_id !== undefined
        ? await this.resolveWhatsapp(store_id, flow, binding, dto)
        : null;
    if (whatsapp) {
      // A person reviewed WhatsApp: «Requiere atención» is cleared (D37, D70).
      changes.whatsapp_enabled = whatsapp.enabled;
      changes.needs_attention = false;
      changes.attention_reason = null;
      changes.attention_since = null;
    } else if (dto.enabled === true) {
      Object.assign(changes, await this.attentionOnEnable(store_id, flow));
    }

    // Everything was validated: write it all or nothing (template, setting, row).
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (whatsapp?.enabled) await this.recheckWhatsappLocked(tx, store_id, flow, whatsapp.template_id);
      if (binding && dto.email_template_id !== undefined) {
        await this.assignments.upsert(
          {
            ...binding,
            channel: 'email',
            template_id: dto.email_template_id,
            enabled: dto.email_template_id !== null,
          },
          tx,
        );
      }
      if (binding && whatsapp) {
        await this.assignments.upsert(
          {
            ...binding,
            channel: 'whatsapp',
            template_id: whatsapp.template_id,
            enabled: whatsapp.enabled,
          },
          tx,
        );
      }
      await this.writeSettings(tx, store_id, settings);
      if (Object.keys(changes).length) await this.saveOverride(tx, store_id, flow.key, changes);
    });
    await this.policy.invalidate(store_id);
    this.announceAttention(store_id, [{ flow_key: flow.key, changes }]);

    return this.toView(flow, await this.loadState());
  }

  /**
   * «Qué dato del aviso va en cada variable» of its WhatsApp template (ticket
   * §4.3). Only the template the flow uses, only its variables, and
   * only data of this flow or fixed text. The binding lives on the template
   * (D5); Meta never sees it, so an approved template stays approved.
   *
   * - While WhatsApp of the flow is on, every variable must keep data of the
   *   flow: «No se puede guardar con variables sin asignar».
   * - Another flow whose WhatsApp is on with the same template must not lose
   *   data it had: the change is refused and names those flows.
   * Flows waiting for this reason are checked again afterwards.
   */
  async assignWhatsappVariables(
    flow_key: string,
    dto: AssignNotificationFlowWhatsappVariablesDto,
  ): Promise<NotificationFlowView> {
    const { store_id } = this.context();
    this.requireTemplatePermission();
    const flow = this.flowOrFail(flow_key);
    const binding = notificationFlowTemplateScope(flow);
    if (!flow.channels.whatsapp || !binding) this.unavailable();
    const state = await this.loadState();
    const current = state.assignments.get(assignmentKey(binding, 'whatsapp'));
    if (!current || current.template_id !== dto.template_id) {
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_REQUIRED);
    }
    const template = await this.prisma.crm_message_templates.findFirst({
      where: { id: dto.template_id },
      select: { name: true, language: true, components: true, variable_bindings: true },
    });
    if (!template) throw new VendixHttpException(ErrorCodes.CRM_WA_TEMPLATE_001);

    const slots = new Set(waTemplateVariableSlots(template.components, template.variable_bindings).map((s) => s.key));
    const tokens = new Set(getNotificationFlowVariables(flow).map((v) => v.token));
    for (const [key, token] of Object.entries(dto.variables)) {
      if (!slots.has(key) || typeof token !== 'string' || (token !== '' && !tokens.has(token))) {
        throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_VARIABLES_INVALID);
      }
    }
    const bindings = waTemplateBindingsWithSlots(template.variable_bindings, dto.variables);
    // «No se puede guardar con variables sin asignar» (§4.3), with WhatsApp on or off.
    if (!waTemplateFlowVariablesComplete(flow, template.components, bindings)) {
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_VARIABLES_UNASSIGNED);
    }
    const broken = this.flowsLosingVariables(flow, dto.template_id, template, bindings, state);
    if (broken.length) {
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_VARIABLES_SHARED, undefined, {
        flows: broken.map((other) => other.name),
      });
    }
    const outside = await this.templateUsesOutsideFlows(dto.template_id, template);
    if (outside.length) {
      throw new VendixHttpException(
        ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_SHARED,
        `Esta plantilla también la usan: ${outside.join(', ')}. Cambiar sus variables desde aquí cambiaría también esos mensajes: elige otra plantilla para este aviso.`,
        { uses: outside },
      );
    }
    // Only over the bindings read above: a change saved meanwhile by
    // someone else was not checked against the other flows, so it wins and
    // this one is refused instead of overwriting it.
    const { count } = await this.prisma.crm_message_templates.updateMany({
      where: {
        id: dto.template_id,
        store_id,
        variable_bindings:
          template.variable_bindings === null
            ? { equals: Prisma.DbNull }
            : { equals: template.variable_bindings as Prisma.InputJsonValue },
      },
      data: { variable_bindings: bindings as unknown as Prisma.InputJsonValue },
    });
    if (count === 0) throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_VARIABLES_CHANGED);
    this.events.emit(NOTIFICATION_FLOW_WHATSAPP_RESTORED, {
      store_id,
      reason: 'template_variables_unassigned',
      template_ids: [dto.template_id],
    } satisfies NotificationFlowWhatsappRestoredEvent);
    return this.toView(flow, await this.loadState());
  }

  /**
   * Campaigns, products and automations that still send this WhatsApp
   * template (S8.6). Its variables live on the template, so changing them
   * from a notice would change those messages too: the change is refused
   * naming them. A campaign already sent or cancelled and an archived
   * automation send nothing more, so they do not count. WhatsApp campaigns
   * saved before template assignments existed have no row and still load
   * the template by name and language (`CrmCampaignDispatcher`): they count too.
   */
  private async templateUsesOutsideFlows(
    template_id: number,
    template: { name: string; language: string },
  ): Promise<string[]> {
    const rows: { scope: string; scope_ref: string }[] = await this.prisma.template_assignments.findMany({
      where: {
        channel: 'whatsapp',
        template_id,
        enabled: true,
        scope: { in: ['campaign', 'product', 'workflow_node'] },
      },
      select: { scope: true, scope_ref: true },
    });
    // `workflow_node` refs are `<definition_id>:<node_key>`.
    const ids = (scope: string) => [
      ...new Set(
        rows
          .filter((row) => row.scope === scope)
          .map((row) => Number.parseInt(row.scope_ref, 10))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    ];
    const [campaign_ids, product_ids, workflow_ids] = [ids('campaign'), ids('product'), ids('workflow_node')];
    const none = Promise.resolve([] as { name: string }[]);
    const [campaigns, legacy, products, workflows] = await Promise.all([
      campaign_ids.length
        ? this.prisma.crm_campaigns.findMany({
            where: { id: { in: campaign_ids }, status: { notIn: ['sent', 'cancelled'] } },
            select: { name: true },
          })
        : none,
      this.legacyCampaignsByName(template, campaign_ids),
      product_ids.length
        ? this.prisma.products.findMany({ where: { id: { in: product_ids } }, select: { name: true } })
        : none,
      workflow_ids.length
        ? this.prisma.workflow_definitions.findMany({
            where: { id: { in: workflow_ids }, status: { not: 'archived' } },
            select: { name: true },
          })
        : none,
    ]);
    return [
      ...[...campaigns, ...legacy].map((row: { name: string }) => `la campaña «${row.name}»`),
      ...products.map((row: { name: string }) => `el producto «${row.name}»`),
      ...workflows.map((row: { name: string }) => `la automatización «${row.name}»`),
    ];
  }

  /**
   * WhatsApp campaigns still to send that name this template and have no
   * assignment row: the dispatcher sends them by name and language with the
   * variables of the template.
   */
  private async legacyCampaignsByName(
    template: { name: string; language: string },
    assigned_ids: number[],
  ): Promise<{ name: string }[]> {
    const campaigns: { id: number; name: string }[] = await this.prisma.crm_campaigns.findMany({
      where: {
        channel: 'whatsapp',
        template_name: template.name,
        template_language: template.language,
        status: { notIn: ['sent', 'cancelled'] },
        ...(assigned_ids.length && { id: { notIn: assigned_ids } }),
      },
      select: { id: true, name: true },
    });
    if (!campaigns.length) return [];
    // A campaign with any WhatsApp assignment row sends that row's template only.
    const rows: { scope_ref: string }[] = await this.prisma.template_assignments.findMany({
      where: {
        scope: 'campaign',
        channel: 'whatsapp',
        scope_ref: { in: campaigns.map((campaign) => String(campaign.id)) },
      },
      select: { scope_ref: true },
    });
    const with_row = new Set(rows.map((row) => row.scope_ref));
    return campaigns.filter((campaign) => !with_row.has(String(campaign.id)));
  }

  /**
   * Other flows with WhatsApp on through the same template whose variables
   * were all filled with their data and would not be after the change.
   */
  private flowsLosingVariables(
    flow: NotificationFlowDefinition,
    template_id: number,
    template: { components: Prisma.JsonValue; variable_bindings: Prisma.JsonValue },
    bindings: unknown,
    state: FlowsState,
  ): NotificationFlowDefinition[] {
    const losing: NotificationFlowDefinition[] = [];
    for (const row of state.assignments.values()) {
      if (row.channel !== 'whatsapp' || row.template_id !== template_id || !row.enabled) continue;
      const other = findCustomerFlowByTemplateScope(row.scope, row.scope_ref);
      if (!other || other.key === flow.key || !this.whatsappOn(other, state)) continue;
      if (
        waTemplateFlowVariablesComplete(other, template.components, template.variable_bindings) &&
        !waTemplateFlowVariablesComplete(other, template.components, bindings)
      ) {
        losing.push(other);
      }
    }
    return losing;
  }

  /** WhatsApp of the flow goes out while the flow is on (same rule the view shows). */
  private whatsappOn(flow: NotificationFlowDefinition, state: FlowsState): boolean {
    // Product templates: only the store switch; each send checks its template.
    if (flow.template_source === 'product') {
      return flow.channels.whatsapp && state.overrides.get(flow.key)?.whatsapp_enabled !== false;
    }
    const binding = notificationFlowTemplateScope(flow);
    const row = binding ? state.assignments.get(assignmentKey(binding, 'whatsapp')) : undefined;
    const override = state.overrides.get(flow.key);
    return (
      flow.channels.whatsapp &&
      !!row?.enabled &&
      override?.whatsapp_enabled !== false &&
      !override?.needs_attention
    );
  }

  /**
   * Switching a customer flow on while its WhatsApp cannot go out (number
   * disconnected, template not approved, variables without data) marks it
   * «Requiere atención» with that reason instead of sending nothing silently.
   * Nothing when WhatsApp is off, unassigned, already marked or its template
   * is still in Meta review (skipped silently at send time, D70).
   */
  private async attentionOnEnable(
    store_id: number,
    flow: NotificationFlowDefinition,
  ): Promise<OverrideChanges> {
    return (await this.attentionChecker(store_id, [flow]))(flow);
  }

  /**
   * After the commit, tells the store administrators about the flows this
   * change marked «Requiere atención» (one notice per reason), as a
   * degradation found elsewhere does. The mark itself is already saved.
   */
  private announceAttention(
    store_id: number,
    saved: ReadonlyArray<{ flow_key: string; changes: OverrideChanges }>,
  ): void {
    const byReason = new Map<NotificationFlowAttentionReason, string[]>();
    for (const { flow_key, changes } of saved) {
      if (changes.needs_attention !== true || !changes.attention_reason) continue;
      const reason = changes.attention_reason as NotificationFlowAttentionReason;
      byReason.set(reason, [...(byReason.get(reason) ?? []), flow_key]);
    }
    for (const [reason, flow_keys] of byReason) {
      this.events.emit(NOTIFICATION_FLOW_ATTENTION_MARKED, {
        store_id,
        reason,
        flow_keys,
      } satisfies NotificationFlowAttentionMarkedEvent);
    }
  }

  /**
   * Reads once what «Requiere atención» needs for these flows (their WhatsApp
   * assignments and rows, the number, the templates) and answers per flow
   * from memory: a group action does not query per flow.
   */
  private async attentionChecker(
    store_id: number,
    flows: readonly NotificationFlowDefinition[],
  ): Promise<(flow: NotificationFlowDefinition) => OverrideChanges> {
    const bound = flows.flatMap((flow) => {
      const binding = flow.audience === 'customer' ? notificationFlowTemplateScope(flow) : null;
      return flow.channels.whatsapp && binding ? [{ flow, binding }] : [];
    });
    if (!bound.length) return () => ({});
    const [assignments, overrides, channels] = await Promise.all([
      this.prisma.template_assignments.findMany({
        where: {
          channel: 'whatsapp',
          OR: bound.map(({ binding }) => ({ scope: binding.scope, scope_ref: binding.scope_ref })),
        },
        select: { scope: true, scope_ref: true, template_id: true, enabled: true },
      }),
      this.prisma.store_notification_flows.findMany({
        where: { flow_key: { in: bound.map(({ flow }) => flow.key) } },
        select: { flow_key: true, whatsapp_enabled: true, needs_attention: true },
      }),
      this.prisma.social_channels.findMany({
        where: connectedWhatsappChannelWhere(store_id),
        select: { id: true },
      }),
    ]);
    const connected = new Set<number>((channels as Array<{ id: number }>).map((channel) => channel.id));
    type AssignmentRow = { scope: string; scope_ref: string; template_id: number; enabled: boolean };
    type OverrideRow = { flow_key: string; whatsapp_enabled: boolean | null; needs_attention: boolean };
    type TemplateRow = WaFlowTemplateState & { id: number };
    const assignmentOf = new Map<string, AssignmentRow>(
      (assignments as AssignmentRow[]).map((row) => [`${row.scope}:${row.scope_ref}`, row]),
    );
    const overrideOf = new Map<string, OverrideRow>((overrides as OverrideRow[]).map((row) => [row.flow_key, row]));
    const template_ids = [
      ...new Set([...assignmentOf.values()].filter((row) => row.enabled).map((row) => row.template_id)),
    ];
    const templates = template_ids.length
      ? await this.prisma.crm_message_templates.findMany({
          where: { id: { in: template_ids } },
          select: {
            id: true,
            status: true,
            components: true,
            variable_bindings: true,
            social_channel_id: true,
            header_media: true,
          },
        })
      : [];
    const templateOf = new Map<number, TemplateRow>((templates as TemplateRow[]).map((row) => [row.id, row]));
    const bindingOf = new Map(bound.map(({ flow, binding }) => [flow.key, binding]));

    return (flow) => {
      const binding = bindingOf.get(flow.key);
      if (!binding) return {};
      const assignment = assignmentOf.get(`${binding.scope}:${binding.scope_ref}`);
      const override = overrideOf.get(flow.key);
      if (!assignment?.enabled || override?.whatsapp_enabled === false || override?.needs_attention) return {};
      const template = templateOf.get(assignment.template_id) ?? null;
      const problem = waAttentionProblem(flow, connected, template, override?.whatsapp_enabled === true);
      return problem
        ? { needs_attention: true, attention_reason: problem, attention_since: new Date() }
        : {};
    };
  }

  async bulk(dto: BulkUpdateNotificationFlowsDto): Promise<NotificationFlowsBulkResult> {
    const { store_id } = this.context();
    const { patch } = dto;
    if (
      patch.enabled === undefined &&
      patch.in_app === undefined &&
      patch.sound === undefined &&
      patch.email_enabled === undefined &&
      patch.whatsapp_enabled === undefined
    ) {
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_BULK_EMPTY);
    }
    const sound = patch.sound === undefined ? undefined : await this.validSound(patch.sound);

    const result: NotificationFlowsBulkResult = { updated: [], skipped: [] };
    const settings: SettingWrites = {};
    const pending: { flow_key: string; changes: OverrideChanges }[] = [];
    // The screen sends the flows it shows: hidden modules keep their config.
    const only = new Set(dto.flow_keys);
    const group = NOTIFICATION_FLOWS.filter(
      (flow) =>
        flow.audience === dto.audience &&
        flow.module === dto.module &&
        only.has(flow.key) &&
        !NOTIFICATION_FLOWS_HIDDEN_UNTIL_RELEASE.has(flow.key),
    );
    const attention = patch.enabled ? await this.attentionChecker(store_id, group) : () => ({});
    for (const flow of group) {
      const changes: OverrideChanges = {};
      const writes: SettingWrites = {};
      // A group action never switches off what a single change could not.
      if (patch.enabled !== undefined && (patch.enabled || !flow.lock)) {
        this.applyEnabled(flow, patch.enabled, changes, writes, false);
        if (patch.enabled) Object.assign(changes, attention(flow));
      }
      if (patch.in_app !== undefined && flow.channels.in_app && (patch.in_app || !flow.lock)) {
        changes.in_app = patch.in_app;
      }
      if (sound !== undefined && takesSound(flow)) changes.sound = sound;
      const emailLocked = flow.lock !== null && flow.audience === 'customer';
      if (patch.email_enabled !== undefined && flow.channels.email && (patch.email_enabled || !emailLocked)) {
        changes.email_enabled = patch.email_enabled;
      }
      if (patch.whatsapp_enabled === false && flow.channels.whatsapp) {
        // As switching it off one flow at a time: a person reviewed WhatsApp (D37, D70).
        Object.assign(changes, {
          whatsapp_enabled: false,
          needs_attention: false,
          attention_reason: null,
          attention_since: null,
        });
      }

      if (!Object.keys(changes).length && !Object.keys(writes).length) {
        result.skipped.push(flow.key);
        continue;
      }
      Object.assign(settings, writes);
      if (Object.keys(changes).length) pending.push({ flow_key: flow.key, changes });
      result.updated.push(flow.key);
    }

    if (result.updated.length) {
      await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await this.writeSettings(tx, store_id, settings);
        for (const { flow_key, changes } of pending) {
          await this.saveOverride(tx, store_id, flow_key, changes);
        }
      });
      await this.policy.invalidate(store_id);
      this.announceAttention(store_id, pending);
    }
    return result;
  }

  /**
   * Default e-mail of the flow with the sample data of its variables, as the
   * test would send it: the screen previews it without sending.
   */
  async defaultEmailPreview(flow_key: string): Promise<{ subject: string; html: string }> {
    const { store_id, user_id } = this.context();
    const flow = this.flowOrFail(flow_key);
    if (!flow.channels.email) throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE);
    const user = await this.global_prisma.users.findUnique({
      where: { id: user_id },
      select: { first_name: true },
    });
    return this.email_service.renderDefault(store_id, {
      first_name: user?.first_name ?? null,
      title: `Prueba: ${flow.name}`,
      body: defaultEmailSampleBody(flow),
    });
  }

  /**
   * "Enviar prueba" (S6.6): the email or WhatsApp of the flow to the person
   * asking, with the sample data of its variables. One test every 30 s per
   * person and store (`NOTIFICATION_TEST_RATE_LIMITED`); WhatsApp, at most
   * `WHATSAPP_TEST_DAILY_LIMIT` per store and day (`NOTIFICATION_TEST_DAILY_LIMIT`);
   * email, at most `EMAIL_TEST_DAILY_LIMIT` (`NOTIFICATION_TEST_EMAIL_DAILY_LIMIT`).
   */
  async test(
    flow_key: string,
    dto: TestNotificationFlowDto,
    now: number = Date.now(),
  ): Promise<NotificationFlowTestResult> {
    const { store_id, user_id } = this.context();
    const flow = this.flowOrFail(flow_key);
    // A WhatsApp test spends a message of the store's number on Meta: it asks
    // the same template permission as choosing or switching on that template.
    if (dto.channel === 'whatsapp') {
      this.requirePermission(WHATSAPP_TEMPLATES_PERMISSION, 'Enviar una prueba de WhatsApp de un aviso');
    }
    const plan = await this.testPlan(store_id, flow, dto);
    // Nothing would go out (no template, no default email): no slot is spent.
    if (plan.kind === 'no_default_email') {
      return { channel: 'email', status: 'failed', to: null, reason: 'no_default_email' };
    }

    const user = await this.global_prisma.users.findUnique({
      where: { id: user_id },
      select: { email: true, phone: true, first_name: true },
    });
    // Without an address nothing is sent, so the 30 s slot is not spent.
    const channel = plan.kind === 'whatsapp' ? 'whatsapp' : 'email';
    if (!(channel === 'whatsapp' ? user?.phone : user?.email)?.trim()) {
      return { channel, status: 'no_address', to: null };
    }

    const slotKey = `notification-flows:test:${store_id}:${user_id}`;
    const slot = await acquireNotificationTestSlot(this.redis, this.lastTest, this.logger, slotKey, now);
    if (!slot) throw new VendixHttpException(ErrorCodes.NOTIFICATION_TEST_RATE_LIMITED);

    const name = user?.first_name ?? null;
    const extra = sampleData(getNotificationFlowVariables(flow));

    if (plan.kind === 'whatsapp') {
      const phone = user?.phone?.trim();
      if (!phone) return { channel: 'whatsapp', status: 'no_address', to: null };
      // The phone is the profile's, not verified: a daily cap per store bounds
      // what a test can send on the store's number and Meta bill.
      // The quota is read after the 30 s slot, so a refused retry never
      // spends it; when the quota is the refusal, the slot is given back.
      if (!(await acquireDailyWhatsappTest(this.redis, this.whatsappTestsToday, this.logger, store_id, now))) {
        await releaseNotificationTestSlot(this.redis, this.lastTest, this.logger, slotKey);
        throw new VendixHttpException(ErrorCodes.NOTIFICATION_TEST_DAILY_LIMIT);
      }
      let sent: Awaited<ReturnType<TemplateDispatchService['dispatch']>> | null = null;
      try {
        sent = await this.dispatch.dispatch({
          storeId: store_id,
          channel: 'whatsapp',
          templateId: plan.template_id,
          recipient: { phone, name },
          context: { extra },
          // Each test is its own send: the 24 h duplicate guard must not swallow it.
          source: `notification_flow_test:${flow.key}:${now}`,
          test: true,
          // A test goes to the person asking (store staff): never to the inbox.
          outbound_log: false,
        });
      } finally {
        // Nothing went out (e.g. a MARKETING template without the opt-in of
        // that number, or the send threw): the test does not use the daily quota.
        if (!sent?.sent) {
          await releaseDailyWhatsappTest(this.redis, this.whatsappTestsToday, this.logger, store_id, now);
        }
      }
      // The number is whatever the profile says: the audit log keeps who sent
      // a test, billed to the store (S8.7), with the number masked as the
      // screen shows it (personal data). Never throws.
      await this.audit.log({
        userId: user_id,
        storeId: store_id,
        action: AuditAction.CUSTOM,
        resource: 'notification_flow_whatsapp_test',
        newValues: { flow_key: flow.key, template_id: plan.template_id, to: maskPhone(phone), sent: sent.sent },
      });
      return this.testResult(sent, maskPhone(phone));
    }

    const email = user?.email?.trim();
    if (!email) return { channel: 'email', status: 'no_address', to: null };
    // The address is the profile's, not verified: a daily cap per store, as
    // with WhatsApp. Read after the 30 s slot; a refusal gives the slot back.
    if (!(await acquireDailyTest(this.redis, this.emailTestsToday, this.logger, 'email', store_id, now))) {
      await releaseNotificationTestSlot(this.redis, this.lastTest, this.logger, slotKey);
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_TEST_EMAIL_DAILY_LIMIT);
    }
    let result: NotificationFlowTestResult | null = null;
    try {
      result = await this.sendEmailTest(flow, plan, store_id, email, name, extra, now);
      return result;
    } finally {
      // Nothing went out (store email off, provider error, or it threw): the quota is given back.
      if (result?.status !== 'sent') {
        await releaseDailyTest(this.redis, this.emailTestsToday, this.logger, 'email', store_id, now);
      }
    }
  }

  /** The email part of `test`: the template of the flow, or its default email. */
  private async sendEmailTest(
    flow: NotificationFlowDefinition,
    plan: Exclude<TestPlan, { kind: 'whatsapp' | 'no_default_email' }>,
    store_id: number,
    email: string,
    name: string | null,
    extra: ReturnType<typeof sampleData>,
    now: number,
  ): Promise<NotificationFlowTestResult> {
    if (plan.kind === 'customer_email') {
      const sent = await this.dispatch.dispatch({
        storeId: store_id,
        channel: 'email',
        templateId: plan.template_id,
        recipient: { email, name },
        context: { extra },
        // Each test is its own send, as with WhatsApp.
        source: `notification_flow_test:${flow.key}:${now}`,
        // A test goes to the person asking (store staff): never to the inbox.
        outbound_log: false,
      });
      return this.testResult(sent, maskEmail(email));
    }

    if (plan.kind === 'default_sample') {
      if (plan.behind_store_master && !(await this.storeEmailOn(store_id))) {
        return { channel: 'email', status: 'store_disabled', to: maskEmail(email) };
      }
      const sent = await this.email_service.send({
        store_id,
        to: email,
        first_name: name,
        title: `Prueba: ${flow.name}`,
        body: defaultEmailSampleBody(flow),
        url: null,
        // No flow: a saved staff template must not replace the default sample.
        flow_key: null,
        template_id: null,
      });
      return this.emailResult(flow, store_id, sent, email);
    }

    if (!(await this.storeEmailOn(store_id))) return { channel: 'email', status: 'store_disabled', to: maskEmail(email) };
    const sent = await this.email_service.send({
      store_id,
      to: email,
      first_name: name,
      title: flow.name,
      body: `Aviso de prueba: ${flow.description}`,
      url: NOTIFICATION_FLOWS_ROUTE,
      flow_key: flow.key,
      template_id: plan.template_id,
    });
    return this.emailResult(flow, store_id, sent, email);
  }

  /** Store master of the staff email; unreadable counts as off (the test is not sent). */
  private storeEmailOn(store_id: number): Promise<boolean> {
    return this.email_service.isStoreEmailEnabled(store_id).catch(() => false);
  }

  private emailResult(
    flow: NotificationFlowDefinition,
    store_id: number,
    sent: EmailResult,
    email: string,
  ): NotificationFlowTestResult {
    if (!sent.success) {
      this.logger.warn(`Test e-mail of flow ${flow.key} (store ${store_id}) failed: ${sent.error}`);
    }
    return {
      channel: 'email',
      status: sent.success ? 'sent' : 'failed',
      to: maskEmail(email),
      ...(sent.success ? {} : { reason: notificationFlowTestReason(sent.error) }),
    };
  }

  // ---------------------------------------------------------------- helpers

  private context(): { store_id: number; organization_id: number; user_id: number } {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context.organization_id || !context.user_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return {
      store_id: context.store_id,
      organization_id: context.organization_id,
      user_id: context.user_id,
    };
  }

  /**
   * The variables live on the CRM template (D5): changing them also needs the
   * permission the CRM asks to edit templates, on top of the route's
   * `store:settings:update`. Same pattern as `requireActionPermission`.
   */
  private requireTemplatePermission(): void {
    this.requirePermission(WHATSAPP_TEMPLATES_PERMISSION, 'Asignar las variables de una plantilla de WhatsApp');
  }

  /** A permission on top of the route's; the super admin always has it. */
  private requirePermission(permission: string, action: string): void {
    const context = RequestContextService.getContext();
    if (context?.is_super_admin) return;
    if (!(context?.permissions ?? []).includes(permission)) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001, `${action} requiere el permiso ${permission}.`);
    }
  }

  private flowOrFail(flow_key: string): NotificationFlowDefinition {
    const flow = getNotificationFlow(flow_key);
    if (!flow || NOTIFICATION_FLOWS_HIDDEN_UNTIL_RELEASE.has(flow_key)) {
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_NOT_FOUND);
    }
    return flow;
  }

  private unavailable(): never {
    throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_CHANNEL_UNAVAILABLE);
  }

  /**
   * What a test sends, validated before spending the cooldown:
   * - WhatsApp: the template of the request or the saved one, with every
   *   requirement of S1.8 (a test never reaches Meta with a broken template).
   * - Customer email: a store template (request or enabled assignment); with
   *   none, the sample of its default email, which every emitter
   *   builds with real data.
   * - Staff email the hub sends: the template of the request, the default
   *   (`null`) or what the flow has saved (`undefined`, resolved by
   *   `NotificationEmailService`).
   * - Staff email its emitter writes: the sample of its default email, behind
   *   the store master like the real one.
   */
  private async testPlan(
    store_id: number,
    flow: NotificationFlowDefinition,
    dto: TestNotificationFlowDto,
  ): Promise<TestPlan> {
    const binding = notificationFlowTemplateScope(flow);
    if (dto.channel === 'whatsapp') {
      if (!flow.channels.whatsapp || !binding) this.unavailable();
      const template_id =
        dto.template_id ?? (await this.currentAssignment(binding, 'whatsapp'))?.template_id;
      if (!template_id) {
        throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_REQUIRED);
      }
      await this.assertWhatsappReady(store_id, flow, template_id);
      return { kind: 'whatsapp', template_id };
    }

    if (!flow.channels.email) this.unavailable();
    if (typeof dto.template_id === 'number' && !binding) this.unavailable();
    if (flow.audience === 'admin') {
      if (flow.email_sender !== 'hub') {
        if (typeof dto.template_id === 'number') this.unavailable();
        return { kind: 'default_sample', behind_store_master: true };
      }
      if (typeof dto.template_id === 'number') await this.assertEmailTemplate(flow, dto.template_id);
      return { kind: 'staff_email', template_id: dto.template_id };
    }
    let template_id = dto.template_id;
    if (template_id === undefined && binding) {
      const saved = await this.currentAssignment(binding, 'email');
      template_id = saved?.enabled ? saved.template_id : null;
    }
    if (!template_id) {
      // Without a template this message does not go out: there is nothing to try.
      if (!flow.default_email) return { kind: 'no_default_email' };
      return { kind: 'default_sample', behind_store_master: false };
    }
    await this.assertEmailTemplate(flow, template_id);
    return { kind: 'customer_email', template_id };
  }

  /** Master switch: the bound setting when there is one (D3), otherwise the override. */
  private applyEnabled(
    flow: NotificationFlowDefinition,
    enabled: boolean,
    changes: OverrideChanges,
    settings: SettingWrites,
    reject_locked: boolean,
  ): void {
    if (flow.lock && !enabled) {
      if (reject_locked) throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_LOCKED);
      return;
    }
    if (flow.enabled_binding) settings[flow.enabled_binding.path] = enabled;
    else changes.enabled = enabled;
  }

  /** `default` is stored as null (sparse row); a sound id must be active in the catalog. */
  private async validSound(sound: string): Promise<string | null> {
    if (sound === NOTIFICATION_FLOW_SOUND_DEFAULT) return null;
    if (sound === NOTIFICATION_FLOW_SOUND_NONE) return sound;
    const id = sound.toLowerCase();
    const row = await this.global_prisma.notification_sounds.findFirst({
      where: { id, is_active: true },
      select: { id: true },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_SOUND_INVALID);
    return id;
  }

  /**
   * Roles must be visible to the store (system, its organization or the store
   * itself, never `customer`) and people must be active staff of the store.
   */
  private async validRecipients(
    store_id: number,
    organization_id: number,
    dto: NotificationFlowRecipientsDto,
  ): Promise<Prisma.InputJsonValue | typeof Prisma.DbNull> {
    const role_ids = [...new Set(dto.role_ids)];
    const user_ids = [...new Set(dto.user_ids)];
    if (!role_ids.length && !user_ids.length) return Prisma.DbNull;

    if (role_ids.length) {
      const roles = await this.prisma.roles.findMany({
        where: {
          id: { in: role_ids },
          name: { not: CUSTOMER_ROLE_NAME },
          ...buildRoleVisibilityWhere({ level: 'store', organization_id, store_id }),
        },
        select: { id: true },
      });
      if (roles.length !== role_ids.length) {
        throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_RECIPIENTS_INVALID);
      }
    }
    if (user_ids.length) {
      const people = await this.recipients_service.classify(store_id, user_ids);
      if (user_ids.some((id) => people.get(id)?.kind !== 'staff')) {
        throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_RECIPIENTS_INVALID);
      }
    }
    return { role_ids, user_ids };
  }

  /** Each value within the catalog range, written to the setting it is bound to (D3). */
  private validParams(flow: NotificationFlowDefinition, params: Record<string, unknown>): SettingWrites {
    const writes: SettingWrites = {};
    for (const [key, value] of Object.entries(params)) {
      const param = flow.params.find((p) => p.key === key);
      if (!param || !isNotificationFlowParamValue(param, value)) {
        throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_PARAM_INVALID, undefined, { param: key });
      }
      writes[param.binding] = value;
    }
    return writes;
  }

  /** A library template of the store that uses every required variable of the flow (D39). */
  private async assertEmailTemplate(flow: NotificationFlowDefinition, template_id: number): Promise<void> {
    const template = await this.prisma.email_templates.findFirst({
      // An inactive template is never sent: saving it would quietly send the default.
      where: { id: template_id, kind: 'library', is_active: true },
      select: { subject: true, body_html: true },
    });
    if (!template) throw new VendixHttpException(ErrorCodes.EMAIL_TEMPLATE_NOT_FOUND);
    const used = new Set(
      extractEmailTemplateVariables(`${template.subject ?? ''} ${template.body_html ?? ''}`),
    );
    const missing = flow.required_variables.filter((v) => !used.has(v.token.toLowerCase()));
    if (missing.length) {
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_TEMPLATE_MISSING_VARIABLES, undefined, {
        missing: missing.map((v) => v.label),
      });
    }
  }

  /**
   * Resulting WhatsApp of a flow after the request: template (kept unless
   * the request names one) and whether it is on. Turning it on, or keeping
   * it on with another template, checks every requirement (S1.8).
   */
  private async resolveWhatsapp(
    store_id: number,
    flow: NotificationFlowDefinition,
    binding: NotificationFlowTemplateBinding | null,
    dto: UpdateNotificationFlowDto,
  ): Promise<{ template_id: number | null; enabled: boolean }> {
    if (flow.template_source === 'product' && flow.channels.whatsapp) {
      // Each product picks its template: here WhatsApp is only switched.
      if (dto.whatsapp_template_id !== undefined || dto.whatsapp_enabled === undefined) this.unavailable();
      if (dto.whatsapp_enabled) await this.assertWhatsappConnected(store_id);
      return { template_id: null, enabled: dto.whatsapp_enabled };
    }
    if (!flow.channels.whatsapp || !binding) this.unavailable();
    const [current, override] = await Promise.all([
      this.currentAssignment(binding, 'whatsapp'),
      this.prisma.store_notification_flows.findFirst({
        where: { flow_key: flow.key },
        select: { whatsapp_enabled: true },
      }),
    ]);
    const template_id =
      dto.whatsapp_template_id !== undefined ? dto.whatsapp_template_id : (current?.template_id ?? null);
    // «Requiere atención» is not a switch the store turned off: a new template
    // keeps its intent and, being on, must be ready (D70).
    const was_on = !!current?.enabled && override?.whatsapp_enabled !== false;
    // Removing the template (`null`) without an explicit switch turns WhatsApp off.
    const enabled = dto.whatsapp_enabled ?? (dto.whatsapp_template_id === null ? false : was_on);
    if (enabled && template_id === null) {
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_REQUIRED);
    }
    if (template_id !== null) {
      if (enabled) await this.assertWhatsappReady(store_id, flow, template_id);
      else if (dto.whatsapp_template_id !== undefined) await this.assertWhatsappTemplateExists(template_id);
      // The kept template may be a draft since deleted from the WhatsApp
      // library: switched off, it is simply dropped so the flow can be saved.
      else if (!(await this.whatsappTemplateExists(template_id))) return { template_id: null, enabled };
    }
    return { template_id, enabled };
  }

  /**
   * Turning WhatsApp on clears «Requiere atención». The checks above ran
   * outside the transaction: a Meta webhook or a disconnection in between
   * could have marked the flow, and this write would hide it. The number and
   * the template are locked (their updates wait for this write) and checked
   * again, so the flag is only cleared while WhatsApp is really ready.
   */
  private async recheckWhatsappLocked(
    tx: Prisma.TransactionClient,
    store_id: number,
    flow: NotificationFlowDefinition,
    template_id: number | null,
  ): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM social_channels WHERE store_id = ${store_id} AND channel_type = 'whatsapp' FOR UPDATE`;
    if (template_id === null) return this.assertWhatsappConnected(store_id, tx);
    await tx.$queryRaw`SELECT 1 FROM crm_message_templates WHERE id = ${template_id} AND store_id = ${store_id} FOR UPDATE`;
    await this.assertWhatsappReady(store_id, flow, template_id, tx);
  }

  private async assertWhatsappConnected(store_id: number, db: WhatsappReadClient = this.prisma): Promise<void> {
    const channel = await db.social_channels.findFirst({
      where: connectedWhatsappChannelWhere(store_id),
      select: { id: true },
    });
    if (!channel) throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_NOT_CONNECTED);
  }

  private async assertWhatsappTemplateExists(template_id: number): Promise<void> {
    if (!(await this.whatsappTemplateExists(template_id))) {
      throw new VendixHttpException(ErrorCodes.CRM_WA_TEMPLATE_001);
    }
  }

  private async whatsappTemplateExists(template_id: number): Promise<boolean> {
    const template = await this.prisma.crm_message_templates.findFirst({
      where: { id: template_id },
      select: { id: true },
    });
    return template !== null;
  }

  /** Connected number, approved template Vendix can send, every variable bound to data of the flow. */
  private async assertWhatsappReady(
    store_id: number,
    flow: NotificationFlowDefinition,
    template_id: number,
    db: WhatsappReadClient = this.prisma,
  ): Promise<void> {
    const template = await db.crm_message_templates.findFirst({
      where: { id: template_id, store_id },
      select: {
        status: true,
        components: true,
        variable_bindings: true,
        header_media: true,
        social_channel_id: true,
      },
    });
    // Meta approves a template per number: its own number must be the connected one.
    const channel = await db.social_channels.findFirst({
      where: {
        ...connectedWhatsappChannelWhere(store_id),
        ...(template ? { id: template.social_channel_id } : {}),
      },
      select: { id: true },
    });
    if (!channel) throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_NOT_CONNECTED);
    if (!template) throw new VendixHttpException(ErrorCodes.CRM_WA_TEMPLATE_001);
    if (
      template.status !== 'APPROVED' ||
      waTemplateSendBlocker(template.components, waTemplateStoredFiles(template.header_media))
    ) {
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_TEMPLATE_NOT_APPROVED);
    }
    if (!waTemplateFlowVariablesComplete(flow, template.components, template.variable_bindings)) {
      throw new VendixHttpException(ErrorCodes.NOTIFICATION_FLOW_WHATSAPP_VARIABLES_UNASSIGNED);
    }
  }

  private currentAssignment(binding: NotificationFlowTemplateBinding, channel: TemplateChannel) {
    return this.prisma.template_assignments.findFirst({
      where: { scope: binding.scope, scope_ref: binding.scope_ref, channel },
      select: { template_id: true, enabled: true },
    });
  }

  private testResult(sent: TemplateDispatchResult, to: string | null): NotificationFlowTestResult {
    if (!sent.sent && notificationFlowTestReason(sent.reason) !== sent.reason) {
      this.logger.warn(`Test ${sent.channel} of a notification flow failed: ${sent.reason ?? 'unknown'}`);
    }
    return {
      channel: sent.channel,
      status: sent.sent ? 'sent' : 'failed',
      to,
      ...(sent.sent ? {} : { reason: notificationFlowTestReason(sent.reason) }),
    };
  }

  /** Overrides, settings and template assignments of the store in context. */
  private async loadState(): Promise<FlowsState> {
    const [rows, settingsRow, assignmentRows] = await Promise.all([
      this.prisma.store_notification_flows.findMany({ select: OVERRIDE_SELECT }),
      this.prisma.store_settings.findFirst({ select: { settings: true } }),
      this.prisma.template_assignments.findMany({
        where: { scope: { in: TEMPLATE_SCOPES } },
        select: { scope: true, scope_ref: true, channel: true, template_id: true, enabled: true },
      }),
    ]);
    const settings = settingsRow?.settings ?? null;
    const whatsappIds = [
      ...new Set(assignmentRows.filter((row) => row.channel === 'whatsapp').map((row) => row.template_id)),
    ];
    const templates = whatsappIds.length
      ? await this.prisma.crm_message_templates.findMany({
          where: { id: { in: whatsappIds } },
          select: { id: true, components: true, variable_bindings: true },
        })
      : [];
    return {
      whatsapp_templates: new Map(templates.map(({ id, ...template }) => [id, template])),
      overrides: new Map(rows.map((row) => [row.flow_key, row])),
      settings,
      snapshot: notificationFlowSettingsSnapshot(settings),
      assignments: new Map(
        assignmentRows.map((row) => [`${row.scope}:${row.scope_ref}:${row.channel}`, row]),
      ),
    };
  }

  private toView(flow: NotificationFlowDefinition, state: FlowsState): NotificationFlowView {
    const override = state.overrides.get(flow.key);
    const effective = computeEffectiveNotificationFlow(flow, override, state.snapshot);
    const configured = configuredNotificationFlowChannels(flow, override);
    const binding = notificationFlowTemplateScope(flow);
    const assignment = (channel: TemplateChannel): NotificationFlowTemplateView | null => {
      const row = binding ? state.assignments.get(assignmentKey(binding, channel)) : undefined;
      return row ? { template_id: row.template_id, enabled: row.enabled } : null;
    };
    const email_template = flow.channels.email ? assignment('email') : null;
    const whatsapp_template = flow.channels.whatsapp ? assignment('whatsapp') : null;
    const needs_attention = override?.needs_attention ?? false;
    const module_keys =
      flow.module_keys ??
      NOTIFICATION_FLOW_MODULES.find((module) => module.key === flow.module)?.module_keys ??
      [];

    return {
      key: flow.key,
      audience: flow.audience,
      module: flow.module,
      name: flow.name,
      description: flow.description,
      keywords: flow.keywords,
      channels: flow.channels,
      delivery: flow.delivery,
      external_recipients: flow.external_recipients,
      default_recipients: flow.default_recipients,
      lock: flow.lock,
      module_keys,
      templates: binding !== null,
      template_source: flow.template_source,
      email_note: flow.email_note,
      default_email: flow.default_email,
      variables: getNotificationFlowVariables(flow),
      required_tokens: flow.required_variables.map((v) => v.token),
      params: flow.params.map((param) => {
        const { binding, ...shown } = param;
        return { ...shown, value: notificationFlowParamValue(state.settings, param), setting: binding };
      }),
      enabled_setting: flow.enabled_binding?.path ?? null,
      takes_sound: takesSound(flow),
      enabled: effective.enabled,
      in_app: configured.in_app,
      sound: override?.sound ?? NOTIFICATION_FLOW_SOUND_DEFAULT,
      email_enabled: configured.email_enabled,
      email_template,
      whatsapp_enabled: this.whatsappOn(flow, state),
      whatsapp_template,
      whatsapp_variables: this.whatsappVariables(flow, whatsapp_template, state.whatsapp_templates),
      recipients:
        flow.delivery === 'broadcast' || takesCopies(flow)
          ? parseNotificationFlowRecipients(override?.recipients)
          : null,
      needs_attention,
      attention_reason: override?.attention_reason ?? null,
      attention_since: override?.attention_since ?? null,
    };
  }

  private whatsappVariables(
    flow: NotificationFlowDefinition,
    assignment: NotificationFlowTemplateView | null,
    templates: Map<number, { components: Prisma.JsonValue; variable_bindings: Prisma.JsonValue }>,
  ): NotificationFlowWhatsappVariableView[] | null {
    const template = assignment ? templates.get(assignment.template_id) : undefined;
    if (!template) return null;
    const tokens = new Set(getNotificationFlowVariables(flow).map((v) => v.token));
    return waTemplateVariableSlots(template.components, template.variable_bindings).map((slot) => ({
      ...slot,
      assigned: tokens.has(slot.token),
    }));
  }

  /**
   * Writes values bound to existing settings, keeping every other key of the
   * JSON. The row is locked first, so the merge starts from the latest saved
   * JSON and a save of the general preferences that committed meanwhile is
   * never overwritten with an old copy.
   */
  private async writeSettings(
    tx: Prisma.TransactionClient,
    store_id: number,
    writes: SettingWrites,
  ): Promise<void> {
    if (!Object.keys(writes).length) return;
    await tx.$queryRaw`SELECT 1 FROM store_settings WHERE store_id = ${store_id} FOR UPDATE`;
    const row = await tx.store_settings.findUnique({
      where: { store_id },
      select: { settings: true },
    });
    const current = row?.settings;
    const settings: Record<string, unknown> =
      current && typeof current === 'object' && !Array.isArray(current)
        ? structuredClone(current as Record<string, unknown>)
        : {};
    for (const [path, value] of Object.entries(writes)) setPath(settings, path, value);
    const json = settings as Prisma.InputJsonValue;
    await tx.store_settings.upsert({
      where: { store_id },
      update: { settings: json, updated_at: new Date() },
      create: { store_id, settings: json },
    });
  }

  /**
   * Sparse override row of the flow, one per store and flow: a single upsert
   * on `@@unique([store_id, flow_key])`, so two saves at once keep one row.
   */
  private async saveOverride(
    tx: Prisma.TransactionClient,
    store_id: number,
    flow_key: string,
    changes: OverrideChanges,
  ): Promise<void> {
    const { user_id } = this.context();
    const data = { ...changes, updated_by_user_id: user_id };
    await tx.store_notification_flows.upsert({
      where: { store_id_flow_key: { store_id, flow_key } },
      update: data,
      create: { ...data, store_id, flow_key },
    });
  }
}

import { AuditService } from '../../../common/audit/audit.service';
import { CustomersService } from '../../../domains/store/customers/customers.service';
import {
  ADVERTISING_HOURS_TEXT,
  advertisingDateText,
  advertisingSendWindow,
} from '../../../messaging/advertising-window';
import { CrmCampaignsService } from '../../../domains/store/customers/crm/campaigns/crm-campaigns.service';
import { assistantVia } from '../../../domains/store/customers/crm/campaigns/campaign-senders';
import {
  CreateCrmCampaignDto,
  CrmCampaignLaunchAudienceDto,
  CrmCampaignsQueryDto,
} from '../../../domains/store/customers/crm/campaigns/dto/crm-campaigns.dto';
import { CrmSegmentsService } from '../../../domains/store/customers/crm/segments/crm-segments.service';
import { CrmTasksService } from '../../../domains/store/customers/crm/tasks/crm-tasks.service';
import {
  CreateCrmTaskDto,
  CrmTasksQueryDto,
} from '../../../domains/store/customers/crm/tasks/dto/crm-tasks.dto';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import {
  CRM_PERMISSIONS,
  CRM_TOOL_DOMAIN,
  cleanString,
  crmPreviewError,
  crmToolError,
  crmToolFailure,
  crmToolSuccess,
  describeError,
  requireStoreId,
  resolveCustomerLabels,
  toPositiveInt,
  toValidatedDto,
} from './crm-tools.shared';
import { readBack } from './read-back';

/**
 * CRM tasks and campaigns for Vex and Vexi (QUI-1042, S6 tasks + S7).
 *
 * Every tool calls the service that owns the rule. `CrmTasksService` keeps the
 * seller visibility; `CrmCampaignsService.send` re-checks cost, status,
 * channel and limits and writes its own audit row, so this file adds no audit.
 */
export interface CrmTaskCampaignToolDeps {
  crmTasksService: CrmTasksService;
  crmCampaignsService: CrmCampaignsService;
  crmSegmentsService: CrmSegmentsService;
  customersService: CustomersService;
  auditService: AuditService;
}

/**
 * Same tolerance as `COST_TOLERANCE` in `crm-campaigns.service.ts` (not
 * exported there): estimates are compared at the 4 decimals of the spend
 * counter.
 */
const COST_TOLERANCE = 0.00005;

const MAX_LIST_ROWS = 25;

type Plain = Record<string, unknown>;

interface PersonLike {
  first_name?: string | null;
  last_name?: string | null;
}

function personName(person: PersonLike | null | undefined): string | null {
  if (!person) return null;
  return (
    [person.first_name, person.last_name].filter(Boolean).join(' ').trim() ||
    null
  );
}

function pick(args: Plain, keys: string[]): Plain {
  const out: Plain = {};
  for (const key of keys) {
    if (args[key] !== undefined) out[key] = args[key];
  }
  return out;
}

function money(value: number): string {
  return `US$ ${Number(value).toFixed(4)}`;
}

function isoOrNull(value: unknown): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

interface TaskView {
  id: number;
  title: string;
  status: string;
  due_at: Date | string | null;
  is_overdue?: boolean;
  customer?: PersonLike | null;
  assigned_user?: PersonLike | null;
}

function compactTask(task: TaskView) {
  return {
    id: task.id,
    title: task.title,
    status: task.status,
    due_at: isoOrNull(task.due_at),
    is_overdue: task.is_overdue ?? false,
    customer: personName(task.customer),
    assigned_to: personName(task.assigned_user),
  };
}

interface CampaignView {
  id: number;
  name: string;
  channel: string;
  status: string;
  segment_id?: number | null;
  segment?: { id: number; name: string } | null;
  segments?: Array<{ id: number; name: string }>;
  is_prepared?: boolean | null;
  launched_from?: { id: number; name: string } | null;
  recipients_pending?: number | null;
  failure_reason?: string | null;
  scheduled_at?: Date | string | null;
  /** Advertising waiting for the legal hours (QUI-1495). */
  waiting_until?: Date | string | null;
  recipients_total?: number | null;
  recipients_sent?: number | null;
  recipients_failed?: number | null;
  estimated_cost?: number | null;
  metrics?: unknown;
}

/** Every segment of a campaign; the old single one when there is no list. */
function segmentsOf(campaign: CampaignView): Array<{ id: number; name: string }> {
  if (campaign.segments?.length) return campaign.segments;
  return campaign.segment ? [campaign.segment] : [];
}

function segmentNames(campaign: CampaignView): string | null {
  return (
    segmentsOf(campaign)
      .map((segment) => segment.name)
      .join(', ') || null
  );
}

function compactCampaign(campaign: CampaignView) {
  return {
    id: campaign.id,
    name: campaign.name,
    channel: campaign.channel,
    status: campaign.status,
    // Prepared (QUI-1482): saved content that is sent as many times as wanted;
    // its segments are the suggested ones.
    is_prepared: campaign.is_prepared ?? false,
    archived: !!campaign.is_prepared && campaign.status === 'cancelled',
    launched_from: campaign.launched_from ?? null,
    segment: segmentNames(campaign),
    segment_id: campaign.segment_id ?? null,
    segments: segmentsOf(campaign),
    scheduled_at: isoOrNull(campaign.scheduled_at),
    waiting_until: isoOrNull(campaign.waiting_until),
    recipients_total: campaign.recipients_total ?? 0,
    recipients_sent: campaign.recipients_sent ?? 0,
    recipients_failed: campaign.recipients_failed ?? 0,
    recipients_pending: campaign.recipients_pending ?? 0,
    failure_reason: campaign.failure_reason ?? null,
    estimated_cost: campaign.estimated_cost ?? null,
  };
}

/** The call does not fit the campaign: told to the model, nothing was sent. */
class SendArgsError extends Error {}

/** Readable refusal text for a preview card (keeps the domain error code). */
function failureText(action: string, error: unknown): string {
  const { message } = describeError(error);
  return `No se pudo ${action}: ${message}`;
}

function nextStepForRefusal(): string {
  return 'Si es un tema de permisos o de visibilidad, díselo a la persona tal cual; no insistas con otros ids.';
}

export function createCrmTaskCampaignTools(
  deps: CrmTaskCampaignToolDeps,
): RegisteredTool[] {
  const {
    crmTasksService,
    crmCampaignsService,
    crmSegmentsService,
    customersService,
  } = deps;

  function readSavedTask(id: number) {
    return readBack(
      () => crmTasksService.findOne(id),
      (saved) => ({
        task_id: saved.id,
        titulo: saved.title,
        estado: saved.status,
        vence: isoOrNull(saved.due_at),
        cliente: personName(saved.customer),
        responsable: personName(saved.assigned_user),
      }),
      'list_crm_tasks',
    );
  }

  function readSavedCampaign(id: number) {
    return readBack(
      () => crmCampaignsService.get(id),
      (row) => {
        const saved = row as CampaignView;
        return {
          campaign_id: saved.id,
          nombre: saved.name,
          estado: saved.status,
          canal: saved.channel,
          segmento: segmentNames(saved),
          predisenada: saved.is_prepared ?? false,
          programada_para: isoOrNull(saved.scheduled_at),
          destinatarios: saved.recipients_total ?? null,
          costo_estimado:
            saved.estimated_cost == null ? null : Number(saved.estimated_cost),
        };
      },
      'list_crm_campaigns',
    );
  }

  // ─── Tasks ──────────────────────────────────────────────────────────

  function validateTaskArgs(
    args: Plain,
  ): { ok: true; dto: CreateCrmTaskDto } | { ok: false; message: string } {
    return toValidatedDto(
      CreateCrmTaskDto,
      pick(args, [
        'title',
        'description',
        'due_at',
        'customer_id',
        'opportunity_id',
        'assigned_user_id',
      ]),
    );
  }

  async function customerLabelFor(
    storeId: number,
    customerId: number | undefined,
  ): Promise<
    { ok: true; label: string | null } | { ok: false; message: string }
  > {
    if (!customerId) return { ok: true, label: null };
    const { labels, missing } = await resolveCustomerLabels(
      customersService,
      storeId,
      [customerId],
    );
    if (missing.length) {
      return {
        ok: false,
        message: `El cliente ${customerId} no existe en esta tienda. Búscalo con find_customer.`,
      };
    }
    return { ok: true, label: labels.get(customerId) ?? null };
  }

  const listCrmTasks: RegisteredTool = {
    name: 'list_crm_tasks',
    version: '1',
    domain: CRM_TOOL_DOMAIN,
    description:
      'Lista las tareas de seguimiento a clientes (llamadas, recordatorios). Úsala para «qué tareas tengo» o «tareas vencidas de hoy». No la uses para recordatorios personales que no son de clientes (list_reminders) ni para oportunidades de venta (list_crm_opportunities). No tiene requisitos; para filtrar por cliente saca antes su customer_id con find_customer. Por defecto muestra las tuyas; un vendedor solo ve las suyas. Devuelve por páginas título, estado, vencimiento, cliente y responsable, con el total.',
    parameters: {
      type: 'object',
      properties: {
        customer_id: {
          type: 'number',
          description: 'Id del cliente (de find_customer).',
        },
        status: {
          type: 'string',
          enum: ['pending', 'done', 'cancelled'],
          description: 'Estado de la tarea.',
        },
        due: {
          type: 'string',
          enum: ['overdue', 'today', 'week'],
          description: 'Vencidas, de hoy o de esta semana (hora de la tienda).',
        },
        assigned: {
          type: 'string',
          description:
            '«me» (las tuyas, por defecto), «unassigned» (sin responsable), «all» (todas) o el id numérico de un usuario.',
        },
        page: { type: 'number', description: 'Página (por defecto 1).' },
        limit: {
          type: 'number',
          description: 'Filas por página (por defecto 20, máximo 100).',
        },
      },
    },
    readOnly: true,
    requiredPermissions: [CRM_PERMISSIONS.TASKS_MANAGE],
    discovery: {
      synonyms: [
        'tareas',
        'pendientes',
        'seguimientos',
        'recordatorios',
        'tareas vencidas',
      ],
    },
    handler: async (args, context) => {
      const store = requireStoreId(context);
      if (!store.ok) return crmToolError(store.message);
      const checked = toValidatedDto(
        CrmTasksQueryDto,
        pick(args, [
          'customer_id',
          'status',
          'due',
          'assigned',
          'page',
          'limit',
        ]),
      );
      if (!checked.ok) return crmToolError(checked.message);
      try {
        const result = await crmTasksService.list(checked.dto);
        return crmToolSuccess(
          `${result.total} tarea(s) con ese filtro.`,
          {
            total: result.total,
            page: result.page,
            limit: result.limit,
            tasks: result.data.map(compactTask),
          },
          result.total > result.page * result.limit
            ? 'Hay más tareas: pide la página siguiente con page.'
            : undefined,
        );
      } catch (error) {
        return crmToolFailure('listar las tareas', error, nextStepForRefusal());
      }
    },
  };

  const createCrmTask: RegisteredTool = {
    name: 'create_crm_task',
    version: '1',
    domain: CRM_TOOL_DOMAIN,
    description:
      'Crea una tarea de seguimiento, ligada o no a un cliente u oportunidad. Úsala para «recuérdame llamar a Ana el viernes». No la uses para un recordatorio que no es de clientes (create_reminder) ni para una nota en su ficha (add_customer_note). Requiere que el responsable, si lo pones, sea personal activo de la tienda (list_store_users); el cliente sácalo con find_customer. Convierte «el viernes a las 3» a ISO 8601 con la zona horaria de la tienda (ej. 2026-11-20T15:00:00 con su desfase). Sin responsable queda para quien la pide; un vendedor solo se la puede asignar a sí mismo. Devuelve la tarea creada.',
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Título corto de la tarea (máx. 200).',
        },
        description: { type: 'string', description: 'Detalle opcional.' },
        due_at: {
          type: 'string',
          description: 'Fecha límite ISO 8601 con zona horaria de la tienda.',
        },
        customer_id: {
          type: 'number',
          description: 'Cliente ligado (de find_customer).',
        },
        opportunity_id: {
          type: 'number',
          description: 'Oportunidad ligada (de list_crm_opportunities).',
        },
        assigned_user_id: {
          type: ['number', 'null'],
          description:
            'Responsable. Omítelo para asignarla a quien pide; null la deja sin asignar.',
        },
      },
      required: ['title'],
    },
    requiredPermissions: [CRM_PERMISSIONS.TASKS_MANAGE],
    requiresConfirmation: true,
    discovery: {
      synonyms: [
        'crear tarea',
        'recordatorio',
        'agendar seguimiento',
        'recuérdame',
        'pendiente para cliente',
      ],
    },
    preview: async (args, context): Promise<ToolPreview> => {
      const target = cleanString(args.title) ?? 'Tarea';
      const store = requireStoreId(context);
      if (!store.ok) return crmPreviewError(target, store.message);
      const checked = validateTaskArgs(args);
      if (!checked.ok) return crmPreviewError(target, checked.message);
      const { dto } = checked;
      try {
        const customer = await customerLabelFor(store.storeId, dto.customer_id);
        if (!customer.ok) return crmPreviewError(dto.title, customer.message);
        const assignee =
          dto.assigned_user_id === undefined
            ? 'Tú (quien la pide)'
            : dto.assigned_user_id === null
              ? 'Sin asignar'
              : `Usuario #${dto.assigned_user_id}`;
        return {
          status: 'ok',
          target: dto.title,
          changes: [
            { field: 'title', label: 'Tarea', from: null, to: dto.title },
            {
              field: 'customer',
              label: 'Cliente',
              from: null,
              to: customer.label ?? 'Sin cliente',
            },
            {
              field: 'due_at',
              label: 'Vence',
              from: null,
              to: dto.due_at ?? 'Sin fecha',
            },
            {
              field: 'assigned_user',
              label: 'Responsable',
              from: null,
              to: assignee,
            },
          ],
          message: 'Se creará una tarea pendiente.',
          domain: CRM_TOOL_DOMAIN,
        };
      } catch (error) {
        return crmPreviewError(
          dto.title,
          failureText('preparar la tarea', error),
        );
      }
    },
    handler: async (args, context) => {
      const store = requireStoreId(context);
      if (!store.ok) return crmToolError(store.message);
      const checked = validateTaskArgs(args);
      if (!checked.ok) return crmToolError(checked.message);
      try {
        // Re-verify: the customer must still belong to this store.
        const customer = await customerLabelFor(
          store.storeId,
          checked.dto.customer_id,
        );
        if (!customer.ok) return crmToolError(customer.message);
        const task = await crmTasksService.create(checked.dto);
        return crmToolSuccess(
          `Tarea «${task.title}» creada${customer.label ? ` para ${customer.label}` : ''}.`,
          { task: compactTask(task) },
          undefined,
          await readSavedTask(task.id),
        );
      } catch (error) {
        return crmToolFailure(
          'crear la tarea',
          error,
          (error as { errorCode?: string })?.errorCode === 'CRM_STAFF_001'
            ? 'Busca el personal activo con list_store_users y usa uno de esos ids, o deja la tarea sin assigned_user_id.'
            : nextStepForRefusal(),
        );
      }
    },
  };

  const completeCrmTask: RegisteredTool = {
    name: 'complete_crm_task',
    version: '1',
    domain: CRM_TOOL_DOMAIN,
    description:
      'Marca como hecha una tarea de seguimiento pendiente. Úsala para «ya llamé a Ana, cierra esa tarea». No la uses para recordatorios (complete_reminder) ni para crear una nueva (create_crm_task). Requiere que la tarea esté pendiente; saca el task_id con list_crm_tasks. Devuelve la tarea ya hecha.',
    parameters: {
      type: 'object',
      properties: {
        task_id: {
          type: 'number',
          description: 'Id de la tarea (de list_crm_tasks).',
        },
      },
      required: ['task_id'],
    },
    requiredPermissions: [CRM_PERMISSIONS.TASKS_MANAGE],
    requiresConfirmation: true,
    discovery: {
      synonyms: [
        'completar tarea',
        'cerrar tarea',
        'marcar hecha',
        'tarea lista',
      ],
    },
    preview: async (args, context): Promise<ToolPreview> => {
      const taskId = toPositiveInt(args.task_id);
      const fallback = `Tarea ${String(args.task_id ?? '')}`.trim();
      if (!taskId)
        return crmPreviewError(
          fallback,
          'task_id debe ser un id de tarea válido. Obtenlo con list_crm_tasks.',
        );
      const store = requireStoreId(context);
      if (!store.ok) return crmPreviewError(fallback, store.message);
      try {
        const task = await crmTasksService.findOne(taskId);
        if (task.status !== 'pending') {
          return crmPreviewError(
            task.title,
            `La tarea ya está ${task.status === 'done' ? 'hecha' : 'cancelada'}; no hay nada que completar.`,
          );
        }
        return {
          status: 'ok',
          target: task.title,
          changes: [
            { field: 'status', label: 'Estado', from: 'pending', to: 'done' },
            {
              field: 'customer',
              label: 'Cliente',
              from: null,
              to: personName(task.customer) ?? 'Sin cliente',
            },
          ],
          message: 'La tarea pasará de pendiente a hecha.',
          domain: CRM_TOOL_DOMAIN,
        };
      } catch (error) {
        return crmPreviewError(fallback, failureText('leer la tarea', error));
      }
    },
    handler: async (args, context) => {
      const store = requireStoreId(context);
      if (!store.ok) return crmToolError(store.message);
      const taskId = toPositiveInt(args.task_id);
      if (!taskId)
        return crmToolError(
          'task_id debe ser un id de tarea válido.',
          'Obtén el id con list_crm_tasks.',
        );
      try {
        const current = await crmTasksService.findOne(taskId);
        if (current.status !== 'pending') {
          return crmToolError(
            `La tarea «${current.title}» ya está ${current.status === 'done' ? 'hecha' : 'cancelada'}.`,
          );
        }
        const task = await crmTasksService.complete(taskId);
        return crmToolSuccess(
          `Tarea «${task.title}» marcada como hecha.`,
          { task: compactTask(task) },
          undefined,
          await readSavedTask(taskId),
        );
      } catch (error) {
        return crmToolFailure(
          'completar la tarea',
          error,
          nextStepForRefusal(),
        );
      }
    },
  };

  // ─── Campaigns ──────────────────────────────────────────────────────

  /** `segment_ids` of the call; `undefined` = the ones saved in the campaign. */
  function segmentIdsArg(
    args: Plain,
  ): { ok: true; ids?: number[] } | { ok: false; message: string } {
    if (args.segment_ids === undefined || args.segment_ids === null) {
      return { ok: true };
    }
    const checked = toValidatedDto(
      CrmCampaignLaunchAudienceDto,
      pick(args, ['segment_ids']),
    );
    return checked.ok
      ? { ok: true, ids: checked.dto.segment_ids }
      : { ok: false, message: checked.message };
  }

  /** Decision 7C: they receive it, and whoever approves sees how many they are. */
  function unknownConsentChange(estimate: { recipients_unknown_consent: number }) {
    return {
      field: 'recipients_unknown_consent',
      label: 'Sin permiso registrado (también la reciben)',
      from: null,
      to: estimate.recipients_unknown_consent,
    };
  }

  /**
   * QUI-1492: this approval does not show what the rewards cost, that the card
   * goes back to 0 or when the benefit is given. The screen does.
   */
  function channelProblem(campaign: CampaignView): string | null {
    return campaign.channel === 'loyalty_card'
      ? 'Las campañas de la tarjeta de fidelidad se envían desde Clientes → Campañas, donde se confirma el costo de los premios. Dile a la persona que la envíe allí; no la envíes tú.'
      : null;
  }

  /** Estimate of sending `campaign` now: a prepared one needs its segments. */
  function estimateToSend(campaign: CampaignView, segmentIds?: number[]) {
    if (!campaign.is_prepared) return crmCampaignsService.estimateSaved(campaign.id);
    const ids = segmentIds ?? segmentsOf(campaign).map((segment) => segment.id);
    return crmCampaignsService.estimateLaunch(campaign.id, { segment_ids: ids });
  }

  /** What it costs today, or why it cannot be sent: reading never fails for it. */
  async function currentCost(campaign: CampaignView, segmentIds?: number[]) {
    const onlyOnScreen = channelProblem(campaign);
    if (onlyOnScreen) return { cannot_send: onlyOnScreen };
    if (campaign.is_prepared && !segmentIds?.length && !segmentsOf(campaign).length) {
      return {
        cannot_send:
          'La campaña no tiene segmentos guardados: pregunta a cuáles enviarla y pásalos en segment_ids.',
      };
    }
    try {
      const estimate = await estimateToSend(campaign, segmentIds);
      return {
        segment_ids: estimate.segment_ids,
        recipients: estimate.recipients,
        recipients_unknown_consent: estimate.recipients_unknown_consent,
        excluded_opted_out: estimate.excluded_opted_out,
        excluded_unknown: estimate.excluded_unknown,
        excluded_no_address: estimate.excluded_no_address,
        estimated_cost: estimate.estimated_cost,
        currency: estimate.currency,
      };
    } catch (error) {
      return { cannot_send: describeError(error).message };
    }
  }

  const listCrmCampaigns: RegisteredTool = {
    name: 'list_crm_campaigns',
    version: '1',
    domain: CRM_TOOL_DOMAIN,
    description:
      'Muestra las campañas de mensajes (WhatsApp, SMS, correo) y sus resultados. Úsala para «qué campañas tengo» o «cómo le fue a la campaña». No la uses para promociones o cupones (list_promotions, list_coupons) ni para enviar (send_crm_campaign). No tiene requisitos. Devuelve las más recientes con estado, canal y segmento; con campaign_id, el detalle, las métricas de entrega y, si aún no se envió, el costo vigente (en una prediseñada, para sus segmentos guardados o los de segment_ids). Úsala antes de enviar para conocer el id y el costo.',
    parameters: {
      type: 'object',
      properties: {
        campaign_id: {
          type: 'number',
          description: 'Id de una campaña para ver su detalle (por defecto lista todas).',
        },
        segment_ids: {
          type: 'array',
          items: { type: 'number' },
          description:
            'Solo con campaign_id de una prediseñada: segmentos para calcular el costo (por defecto, los guardados en la campaña).',
        },
        kind: {
          type: 'string',
          enum: ['all', 'prepared', 'sends'],
          description:
            'prepared: solo prediseñadas; sends: solo envíos y borradores (por defecto all).',
        },
        page: { type: 'number', description: 'Página (por defecto 1).' },
        limit: {
          type: 'number',
          description: 'Filas por página (por defecto 25, máximo 100).',
        },
      },
    },
    readOnly: true,
    requiredPermissions: [CRM_PERMISSIONS.CAMPAIGNS_SEND],
    discovery: {
      synonyms: [
        'campañas',
        'envíos masivos',
        'mensajes masivos',
        'borradores de campaña',
        'campañas prediseñadas',
        'campaña de whatsapp',
      ],
    },
    handler: async (args, context) => {
      const store = requireStoreId(context);
      if (!store.ok) return crmToolError(store.message);
      try {
        if (args.campaign_id !== undefined && args.campaign_id !== null) {
          const id = toPositiveInt(args.campaign_id);
          if (!id)
            return crmToolError(
              'campaign_id debe ser un id de campaña válido.',
              'Lista las campañas sin campaign_id para ver los ids.',
            );
          const audience = segmentIdsArg(args);
          if (!audience.ok) return crmToolError(audience.message);
          const campaign = await crmCampaignsService.get(id);
          const cost =
            campaign.status === 'draft'
              ? await currentCost(campaign, audience.ids)
              : null;
          return crmToolSuccess(
            `Campaña «${campaign.name}»: ${campaign.status}.`,
            {
              campaign: {
                ...compactCampaign(campaign),
                metrics: campaign.metrics,
              },
              ...(cost ? { current_estimate: cost } : {}),
            },
          );
        }
        const checked = toValidatedDto(
          CrmCampaignsQueryDto,
          pick(args, ['kind', 'page', 'limit']),
        );
        if (!checked.ok) return crmToolError(checked.message);
        const result = await crmCampaignsService.list(checked.dto);
        return crmToolSuccess(`${result.total} campaña(s).`, {
          total: result.total,
          page: result.page,
          limit: result.limit,
          campaigns: result.data
            .slice(0, MAX_LIST_ROWS * 4)
            .map(compactCampaign),
        });
      } catch (error) {
        return crmToolFailure(
          'consultar las campañas',
          error,
          nextStepForRefusal(),
        );
      }
    },
  };

  function validateDraftArgs(
    args: Plain,
  ):
    | { ok: true; dto: CreateCrmCampaignDto; segmentIds: number[] }
    | { ok: false; message: string } {
    const checked = toValidatedDto(
      CreateCrmCampaignDto,
      pick(args, [
        'name',
        'segment_id',
        'segment_ids',
        'prepared',
        'channel',
        'body',
        'subject',
        'template',
        'scheduled_at',
      ]),
    );
    if (!checked.ok) return checked;
    const { dto } = checked;
    const segmentIds = dto.segment_ids?.length
      ? dto.segment_ids
      : dto.segment_id
        ? [dto.segment_id]
        : [];
    // A prepared campaign may be saved without segments: each send chooses them.
    if (!segmentIds.length && !dto.prepared) {
      return {
        ok: false,
        message:
          'segment_id o segment_ids es obligatorio. Obtén los ids con list_crm_segments.',
      };
    }
    // QUI-1132: asking Vex for a WhatsApp campaign is turning on «Enviar este
    // WhatsApp»; nothing goes out until the owner approves send_crm_campaign.
    if (dto.channel === 'whatsapp') dto.whatsapp_template_enabled = true;
    return { ok: true, dto, segmentIds };
  }

  function preparedPreview(
    dto: CreateCrmCampaignDto,
    segments: string[],
  ): ToolPreview {
    return {
      status: 'ok',
      target: dto.name,
      changes: [
        { field: 'channel', label: 'Canal', from: null, to: dto.channel },
        {
          field: 'segment',
          label: 'Segmentos sugeridos',
          from: null,
          to: segments.join(', ') || 'Se eligen al enviarla',
        },
      ],
      message:
        'Se guarda PREDISEÑADA: no se envía nada. Cada envío se confirma con sus destinatarios y su costo.',
      domain: CRM_TOOL_DOMAIN,
    };
  }

  const createCrmCampaignDraft: RegisteredTool = {
    name: 'create_crm_campaign_draft',
    version: '1',
    domain: CRM_TOOL_DOMAIN,
    description:
      'Prepara una campaña masiva como borrador sobre uno o varios segmentos, o la guarda prediseñada (prepared) para enviarla cuantas veces se quiera; no envía nada. Úsala para «prepara una campaña de WhatsApp para los VIP». No la uses para enviarla (send_crm_campaign) ni para crear una promoción (create_promotion). Requiere segment_id o segment_ids (list_crm_segments; opcionales si es prediseñada) y, según el canal: WhatsApp solo con plantilla aprobada (template), SMS con body, correo con subject y body. Marcadores permitidos: {first_name}, {last_name}, {store_name}. Devuelve el id del borrador, destinatarios y costo estimado.',
    parameters: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Nombre interno de la campaña (máx. 120).',
        },
        segment_id: {
          type: 'number',
          description: 'Segmento destino (de list_crm_segments).',
        },
        segment_ids: {
          type: 'array',
          items: { type: 'number' },
          description:
            'Varios segmentos (máx. 10); quien esté en más de uno recibe un solo mensaje. Reemplaza a segment_id.',
        },
        prepared: {
          type: 'boolean',
          description:
            'true para guardarla prediseñada: queda lista para enviarse varias veces y sus segmentos son solo sugeridos (por defecto false).',
        },
        channel: {
          type: 'string',
          enum: ['whatsapp', 'sms', 'email'],
          description: 'Canal del envío: whatsapp, sms o email (correo).',
        },
        body: { type: 'string', description: 'Texto de SMS o correo.' },
        subject: { type: 'string', description: 'Asunto (solo correo).' },
        template: {
          type: 'object',
          description: 'Plantilla aprobada en Meta (solo WhatsApp).',
          properties: {
            name: { type: 'string', description: 'Nombre de la plantilla.' },
            language: { type: 'string', description: 'Ej. es_CO.' },
            variables: {
              type: 'array',
              items: { type: 'string' },
              description: 'Valores de las variables, en orden.',
            },
          },
          required: ['name', 'language'],
        },
        scheduled_at: {
          type: 'string',
          description:
            'Fecha futura ISO 8601 para programarla; omítela para enviar al aprobar el envío.',
        },
      },
      required: ['name', 'channel'],
    },
    requiredPermissions: [CRM_PERMISSIONS.CAMPAIGNS_SEND],
    requiresConfirmation: true,
    discovery: {
      synonyms: [
        'crear campaña',
        'borrador de campaña',
        'mensaje masivo',
        'campaña de marketing',
        'promoción por whatsapp',
      ],
    },
    preview: async (args, context): Promise<ToolPreview> => {
      const target = cleanString(args.name) ?? 'Campaña';
      const store = requireStoreId(context);
      if (!store.ok) return crmPreviewError(target, store.message);
      const checked = validateDraftArgs(args);
      if (!checked.ok) return crmPreviewError(target, checked.message);
      const { dto, segmentIds } = checked;
      try {
        const segments: string[] = [];
        for (const id of segmentIds) {
          segments.push((await crmSegmentsService.get(id)).name);
        }
        if (dto.prepared) return preparedPreview(dto, segments);
        const estimate = await crmCampaignsService.estimate(dto);
        const changes: ToolPreview['changes'] = [
          {
            field: 'segment',
            label: segments.length > 1 ? 'Segmentos' : 'Segmento',
            from: null,
            to: segments.join(', '),
          },
          { field: 'channel', label: 'Canal', from: null, to: dto.channel },
          {
            field: 'recipients',
            label: 'Destinatarios',
            from: null,
            to: estimate.recipients,
          },
          unknownConsentChange(estimate),
          {
            field: 'estimated_cost',
            label: 'Costo estimado',
            from: null,
            to: money(estimate.estimated_cost),
          },
        ];
        if (dto.channel === 'whatsapp') {
          // QUI-1132 · P3-5: the owner sees that the draft turns the switch on.
          changes.push({
            field: 'whatsapp_template_enabled',
            label: 'Enviar este WhatsApp',
            from: null,
            to: 'Encendido',
          });
        }
        if (dto.scheduled_at) {
          const leaves = advertisingSendWindow(new Date(dto.scheduled_at));
          changes.push({
            field: 'scheduled_at',
            label: 'Programada para',
            from: null,
            to: leaves.allowed
              ? dto.scheduled_at
              : `${advertisingDateText(leaves.send_at)}, hora de Colombia (siguiente hora permitida para publicidad)`,
          });
        }
        const warnings: string[] = [];
        if (estimate.recipients === 0) {
          warnings.push(
            'El segmento no tiene destinatarios elegibles (consentimiento o dato de contacto).',
          );
        }
        if (estimate.exceeds_max_recipients) {
          warnings.push(
            `Supera el máximo de ${estimate.max_recipients} destinatarios por campaña.`,
          );
        }
        return {
          status: warnings.length ? 'warning' : 'ok',
          target: dto.name,
          changes,
          message: [
            'Queda en BORRADOR: no se envía nada hasta que apruebes send_crm_campaign.',
            ...warnings,
          ].join(' '),
          domain: CRM_TOOL_DOMAIN,
        };
      } catch (error) {
        return crmPreviewError(
          dto.name,
          failureText('preparar la campaña', error),
        );
      }
    },
    handler: async (args, context) => {
      const store = requireStoreId(context);
      if (!store.ok) return crmToolError(store.message);
      const checked = validateDraftArgs(args);
      if (!checked.ok) return crmToolError(checked.message);
      try {
        if (checked.dto.prepared) {
          const saved = await crmCampaignsService.createPrepared(checked.dto);
          return crmToolSuccess(
            `Campaña prediseñada «${saved.name}» guardada. No se ha enviado nada.`,
            { campaign: compactCampaign(saved) },
            `Para enviarla, lee el costo con list_crm_campaigns (campaign_id=${saved.id}), pide aprobación y llama send_crm_campaign.`,
            await readSavedCampaign(saved.id),
          );
        }
        const created = await crmCampaignsService.create(checked.dto);
        const { estimate } = created;
        return crmToolSuccess(
          `Borrador «${created.name}» creado: ${estimate.recipients} destinatario(s), costo estimado ${money(estimate.estimated_cost)}. No se ha enviado nada.`,
          {
            campaign_id: created.id,
            name: created.name,
            status: created.status,
            channel: created.channel,
            recipients: estimate.recipients,
            recipients_unknown_consent: estimate.recipients_unknown_consent,
            estimated_cost: estimate.estimated_cost,
            currency: estimate.currency,
          },
          `Para enviarla, pide aprobación y llama send_crm_campaign con campaign_id=${created.id} y confirm_estimated_cost=${estimate.estimated_cost}.`,
          await readSavedCampaign(created.id),
        );
      } catch (error) {
        return crmToolFailure(
          'crear el borrador de la campaña',
          error,
          nextStepForRefusal(),
        );
      }
    },
  };

  function parseSendArgs(
    args: Plain,
  ):
    | {
        ok: true;
        id: number;
        cost: number;
        segmentIds?: number[];
        scheduledAt?: string;
      }
    | { ok: false; message: string } {
    const id = toPositiveInt(args.campaign_id);
    if (!id)
      return {
        ok: false,
        message:
          'campaign_id debe ser un id de campaña válido. Obtenlo con list_crm_campaigns.',
      };
    const raw = args.confirm_estimated_cost;
    const cost =
      typeof raw === 'string' && raw.trim() === '' ? NaN : Number(raw);
    if (
      raw === undefined ||
      raw === null ||
      !Number.isFinite(cost) ||
      cost < 0
    ) {
      return {
        ok: false,
        message:
          'confirm_estimated_cost es obligatorio: el costo estimado exacto (USD) que la persona vio en el borrador.',
      };
    }
    const audience = segmentIdsArg(args);
    if (!audience.ok) return audience;
    const scheduledAt = cleanString(args.scheduled_at);
    if (scheduledAt && !(new Date(scheduledAt).getTime() > Date.now())) {
      return { ok: false, message: 'scheduled_at debe ser una fecha futura ISO 8601.' };
    }
    return {
      ok: true,
      id,
      cost,
      segmentIds: audience.ids,
      ...(scheduledAt ? { scheduledAt } : {}),
    };
  }

  type SendArgs = Extract<ReturnType<typeof parseSendArgs>, { ok: true }>;

  /** Segments and date belong to the send of a prepared campaign; a draft has its own. */
  function sendArgsProblem(
    campaign: CampaignView,
    parsed: SendArgs,
  ): string | null {
    const onlyOnScreen = channelProblem(campaign);
    if (onlyOnScreen) return onlyOnScreen;
    if (campaign.is_prepared) {
      return parsed.segmentIds?.length || segmentsOf(campaign).length
        ? null
        : 'La campaña prediseñada no tiene segmentos guardados. Pregunta a cuáles enviarla y pásalos en segment_ids (list_crm_segments).';
    }
    return parsed.segmentIds || parsed.scheduledAt
      ? 'segment_ids y scheduled_at solo aplican a una campaña prediseñada; este borrador ya tiene los suyos. Llama otra vez sin ellos.'
      : null;
  }

  /** A prepared campaign goes out as a new send; a draft is sent itself. */
  async function sendNow(parsed: SendArgs) {
    const campaign: CampaignView = await crmCampaignsService.get(parsed.id);
    const problem = sendArgsProblem(campaign, parsed);
    if (problem) throw new SendArgsError(problem);
    if (!campaign.is_prepared) {
      return crmCampaignsService.send(parsed.id, parsed.cost, assistantVia());
    }
    return crmCampaignsService.launch(parsed.id, {
      segment_ids:
        parsed.segmentIds ?? segmentsOf(campaign).map((segment) => segment.id),
      confirm_estimated_cost: parsed.cost,
      ...(parsed.scheduledAt ? { scheduled_at: parsed.scheduledAt } : {}),
    }, assistantVia());
  }

  const sendCrmCampaign: RegisteredTool = {
    name: 'send_crm_campaign',
    version: '1',
    domain: CRM_TOOL_DOMAIN,
    description:
      'Envía o programa un borrador, o una campaña prediseñada a los segmentos elegidos; lo entregado no se puede retirar. Úsala solo para «envía la campaña». No la uses para prepararla (create_crm_campaign_draft) ni para ver cómo va (list_crm_campaigns). Requiere el canal conectado en la tienda y, en confirm_estimated_cost, el costo vigente que la persona aprobó; el campaign_id sale de create_crm_campaign_draft o list_crm_campaigns. Si el costo cambió, vuelve a leerlo antes de reintentar. Fuera del horario legal de publicidad queda programada para la siguiente hora permitida. Devuelve estado, destinatarios y métricas.',
    parameters: {
      type: 'object',
      properties: {
        campaign_id: {
          type: 'number',
          description: 'Id del borrador o de la campaña prediseñada.',
        },
        segment_ids: {
          type: 'array',
          items: { type: 'number' },
          description:
            'Solo prediseñada: segmentos de este envío (por defecto, los guardados en la campaña).',
        },
        scheduled_at: {
          type: 'string',
          description:
            'Solo prediseñada: fecha futura ISO 8601 para programar este envío; omítela para enviar al aprobar.',
        },
        confirm_estimated_cost: {
          type: 'number',
          description:
            'Costo estimado en USD que la persona aprobó; debe coincidir con la estimación actual.',
        },
      },
      required: ['campaign_id', 'confirm_estimated_cost'],
    },
    requiredPermissions: [CRM_PERMISSIONS.CAMPAIGNS_SEND],
    requiresConfirmation: true,
    irreversible: true,
    discovery: {
      synonyms: [
        'enviar campaña',
        'lanzar campaña',
        'disparar mensajes',
        'mandar la campaña',
        'programar campaña',
      ],
    },
    preview: async (args, context): Promise<ToolPreview> => {
      const fallback = `Campaña ${String(args.campaign_id ?? '')}`.trim();
      const store = requireStoreId(context);
      if (!store.ok) return crmPreviewError(fallback, store.message);
      const parsed = parseSendArgs(args);
      if (!parsed.ok) return crmPreviewError(fallback, parsed.message);
      try {
        const campaign = await crmCampaignsService.get(parsed.id);
        if (campaign.status !== 'draft') {
          return crmPreviewError(
            campaign.name,
            `La campaña ya no es un borrador (estado: ${campaign.status}); no se puede enviar de nuevo.`,
          );
        }
        const problem = sendArgsProblem(campaign, parsed);
        if (problem) return crmPreviewError(campaign.name, problem);
        const estimate = await estimateToSend(campaign, parsed.segmentIds);
        if (Math.abs(estimate.estimated_cost - parsed.cost) > COST_TOLERANCE) {
          return crmPreviewError(
            campaign.name,
            `El costo estimado actual es ${money(estimate.estimated_cost)} y no coincide con el confirmado (${money(parsed.cost)}). Vuelve a leer el costo con list_crm_campaigns y pide la aprobación de nuevo.`,
          );
        }
        if (estimate.recipients === 0 || estimate.exceeds_max_recipients) {
          return crmPreviewError(
            campaign.name,
            estimate.recipients === 0
              ? 'No hay destinatarios elegibles: nada que enviar.'
              : `Supera el máximo de ${estimate.max_recipients} destinatarios por campaña.`,
          );
        }
        if (estimate.exceeds_spend_limit) {
          return crmPreviewError(
            campaign.name,
            'El costo supera el tope mensual de gasto en SMS de la tienda.',
          );
        }
        const scheduledAt = isoOrNull(
          campaign.is_prepared ? parsed.scheduledAt : campaign.scheduled_at,
        );
        // QUI-1495: the approval says when it really goes out.
        const leaves = advertisingSendWindow(scheduledAt ? new Date(scheduledAt) : null);
        const chosen: string[] = [];
        if (campaign.is_prepared && parsed.segmentIds) {
          for (const id of parsed.segmentIds) {
            chosen.push((await crmSegmentsService.get(id)).name);
          }
        }
        return {
          status: 'warning',
          target: campaign.name,
          changes: [
            {
              field: 'status',
              label: 'Estado',
              from: 'draft',
              to: scheduledAt || !leaves.allowed ? 'scheduled' : 'sending',
            },
            ...(leaves.allowed
              ? []
              : [
                  {
                    field: 'scheduled_at',
                    label: 'Sale',
                    from: null,
                    to: `${advertisingDateText(leaves.send_at)}, hora de Colombia`,
                  },
                ]),
            {
              field: 'channel',
              label: 'Canal',
              from: null,
              to: campaign.channel,
            },
            {
              field: 'segment',
              label: 'Segmento',
              from: null,
              to: chosen.join(', ') || segmentNames(campaign) || 'Sin segmento',
            },
            {
              field: 'recipients',
              label: 'Destinatarios',
              from: null,
              to: estimate.recipients,
            },
            unknownConsentChange(estimate),
            {
              field: 'estimated_cost',
              label: 'Costo estimado',
              from: null,
              to: money(estimate.estimated_cost),
            },
          ],
          message: [
            !leaves.allowed
              ? `Se PROGRAMARÁ para el ${advertisingDateText(leaves.send_at)}, hora de Colombia, la siguiente hora permitida. ${ADVERTISING_HOURS_TEXT}`
              : scheduledAt
              ? `Se PROGRAMARÁ para ${scheduledAt}; no sale ahora.`
              : 'Se enviará AHORA a todos los destinatarios.',
            'Irreversible: los mensajes ya entregados no se pueden retirar.',
          ].join(' '),
          domain: CRM_TOOL_DOMAIN,
        };
      } catch (error) {
        return crmPreviewError(
          fallback,
          failureText('preparar el envío', error),
        );
      }
    },
    handler: async (args, context) => {
      const store = requireStoreId(context);
      if (!store.ok) return crmToolError(store.message);
      const parsed = parseSendArgs(args);
      if (!parsed.ok) return crmToolError(parsed.message);
      try {
        // The service re-checks cost, status, channel and limits, and audits.
        const sent = await sendNow(parsed);
        const scheduled = sent.status === 'scheduled';
        return crmToolSuccess(
          scheduled
            ? `Campaña «${sent.name}» programada para el ${advertisingDateText(new Date(sent.scheduled_at as Date))}, hora de Colombia.`
            : `Campaña «${sent.name}» en envío a ${sent.recipients_total ?? 0} destinatario(s).`,
          { campaign: { ...compactCampaign(sent), metrics: sent.metrics } },
          scheduled
            ? undefined
            : 'Consulta el avance con list_crm_campaigns (campaign_id).',
          await readSavedCampaign(sent.id ?? parsed.id),
        );
      } catch (error) {
        if (error instanceof SendArgsError) return crmToolError(error.message);
        const code = (error as { errorCode?: string })?.errorCode;
        return crmToolFailure(
          'enviar la campaña',
          error,
          code === 'CRM_CAMPAIGN_006'
            ? 'La persona conecta el canal en Configuración → Conectores y luego se envía.'
            : code === 'CRM_CAMPAIGN_010'
              ? 'Ese envío ya se confirmó. Revisa el historial con list_crm_campaigns; no lo repitas.'
              : 'Si el costo cambió, vuelve a leerlo con list_crm_campaigns y pide la aprobación otra vez.',
        );
      }
    },
  };

  return [
    listCrmTasks,
    createCrmTask,
    completeCrmTask,
    listCrmCampaigns,
    createCrmCampaignDraft,
    sendCrmCampaign,
  ];
}

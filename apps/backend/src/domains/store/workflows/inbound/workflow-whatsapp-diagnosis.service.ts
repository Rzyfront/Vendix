import { Injectable, Optional } from '@nestjs/common';
import {
  WorkflowDefinitionV1,
  WorkflowWhatsappTriggerDef,
} from '@common/workflows/contract';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { isOptOutKeyword } from '../../../../messaging/utils/opt-out-keywords.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  CrmAgentStateService,
  CrmAgentStateView,
} from '../../customers/crm/agent/crm-agent-state.service';
import { CrmSegmentMembersService } from '../../customers/crm/segments/crm-segment-members.service';
import { canSeeAllCrm } from '../../customers/crm/shared/crm-access';
import { WorkflowAccessPolicy } from '../access/workflow-access.policy';
import { listensWhatsapp } from '../definitions/workflow-definitions.service';
import { AGENT_RESOLVED_EVENT } from '../engine/workflow-agent-step.logic';
import { systemIdempotencyKey } from '../engine/workflow-idempotency';
import { DEFAULT_STORE_TIMEZONE } from '../engine/workflow-stage.service';
import { BUSINESS_EVENT_OUTBOX_KIND } from '../engine/workflow-trigger.outbox';
import { agentReasonEs, agentResultEs } from './workflow-whatsapp-diagnosis.texts';
import {
  WhatsappChatFacts,
  byPriority,
  chatMatches,
  hasKeyword,
  silenceReason,
  whatsappConfigOf,
} from './workflow-whatsapp-trigger.service';

export const DIAGNOSIS_MAX_MESSAGES = 5;
const EXCERPT = 80;
const MAX_FLOWS = 100;
const START_KIND = 'start_instance';

export interface WhatsappDiagnosisInput {
  conversation_id?: number;
  message_id?: number;
  phone?: string;
}

interface FlowRow {
  id: number;
  name: string;
  status: string;
  is_enabled: boolean;
  trigger_priority: number | null;
  published_version_id: number | null;
  draft_definition: unknown;
}

interface ListeningFlow {
  row: FlowRow;
  /** Null: only the draft listens to WhatsApp. */
  published: WorkflowDefinitionV1 | null;
}

interface MessageRow {
  id: number;
  conversation_id: number;
  body: string | null;
  created_at: Date;
}

interface OutboxRow {
  status: string;
  payload: unknown;
  last_error: string | null;
}

const idList = (ids: number[] | undefined) => (ids ?? []).join(', ');

/** One reason per filter of the trigger that does not hold for this chat. */
export function failedFilters(
  cfg: WorkflowWhatsappTriggerDef,
  chat: WhatsappChatFacts,
): string[] {
  // Each filter alone, through the same pure rule the trigger runs.
  const holds = (only: WorkflowWhatsappTriggerDef) =>
    chatMatches({ include_opt_out: true, ...only }, chat);
  const out: string[] = [];
  if (!chatMatches({ include_opt_out: cfg.include_opt_out }, chat)) {
    out.push('El cliente pidió no recibir más mensajes y el flujo no actúa en ese caso.');
  }
  if (cfg.first_message_only && !holds({ first_message_only: true })) {
    out.push('Solo actúa con el primer mensaje del cliente y este no lo era.');
  }
  if (cfg.only_unassigned && !holds({ only_unassigned: true })) {
    out.push('Solo actúa en chats sin asignar y este tiene responsable.');
  }
  if (cfg.assigned_to_user_ids?.length && !holds({ assigned_to_user_ids: cfg.assigned_to_user_ids })) {
    out.push(`Solo actúa en chats asignados a los usuarios ${idList(cfg.assigned_to_user_ids)}.`);
  }
  if (cfg.keywords?.length && !holds({ keywords: cfg.keywords })) {
    out.push(`El mensaje no tiene ninguna de las palabras: ${cfg.keywords.join(', ')}.`);
  }
  if (cfg.tags_any?.length && !holds({ tags_any: cfg.tags_any })) {
    out.push(`El cliente no tiene ninguna de las etiquetas ${idList(cfg.tags_any)}.`);
  }
  if (cfg.tags_all?.length && !holds({ tags_all: cfg.tags_all })) {
    out.push(`El cliente no tiene todas las etiquetas ${idList(cfg.tags_all)}.`);
  }
  if (cfg.segments_any?.length && !holds({ segments_any: cfg.segments_any })) {
    out.push(`El cliente no está en los segmentos ${idList(cfg.segments_any)}.`);
  }
  if (cfg.hours && !holds({ hours: cfg.hours })) {
    const where = cfg.hours.mode === 'inside' ? 'dentro' : 'fuera';
    out.push(
      `Solo actúa ${where} del horario ${cfg.hours.from}-${cfg.hours.to} y el mensaje llegó en otro momento.`,
    );
  }
  return out;
}

/** Long digit runs are phone numbers or documents: never in the excerpt. */
function excerpt(body: string | null): string {
  const clean = (body ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\+?\d[\d\s().-]{5,}\d/g, '[número]')
    .trim();
  return clean.length > EXCERPT ? `${clean.slice(0, EXCERPT)}…` : clean;
}

const record = (v: unknown): Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};

/**
 * QUI-1547 · Why the AI did or did not answer a WhatsApp message. Read only:
 * it never calls the trigger's `select()`, which pauses chats.
 */
@Injectable()
export class WorkflowWhatsappDiagnosisService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly agentState: CrmAgentStateService,
    private readonly access: WorkflowAccessPolicy,
    @Optional() private readonly segments?: CrmSegmentMembersService,
  ) {}

  private ctx() {
    const context = RequestContextService.getContext();
    if (!context?.store_id) {
      throw new VendixHttpException(ErrorCodes.WORKFLOW_DEFINITION_NOT_FOUND);
    }
    return { ...context, store_id: context.store_id };
  }

  async diagnose(input: WhatsappDiagnosisInput = {}) {
    const context = this.ctx();
    const storeId = context.store_id;
    const inbox =
      !!context.is_owner ||
      !!context.is_super_admin ||
      !!context.permissions?.includes('store:crm_inbox:read');
    const phone = (input.phone ?? '').replace(/\D/g, '');
    if (input.phone !== undefined) {
      if (!inbox) return { error: 'Buscar por teléfono requiere permiso de la bandeja de WhatsApp.' };
      if (phone.length < 7) return { error: 'Escribe el teléfono con al menos 7 dígitos.' };
    }

    const visible = (await this.access.visibleDefinitionsWhere()) as Record<string, unknown> | null;
    const flows = await this.listeningFlows(storeId, visible);
    const messages = inbox ? await this.messages(context, input, phone) : [];
    const published = flows.filter((f) => f.published);
    const tz = await this.timeZone(storeId);
    const diagnosed: Record<string, unknown>[] = [];
    for (const message of messages) {
      const row = await this.diagnoseMessage(context, message, published, inbox, tz, visible);
      if (row) diagnosed.push(row);
    }
    return {
      timezone: tz,
      note: 'Los filtros se evalúan contra el estado ACTUAL del chat (silencio, responsable, etiquetas), no el de cuando llegó el mensaje. El horario sí se evalúa con la hora del mensaje.',
      flows: flows
        .sort((a, b) => byPriority(this.candidate(a), this.candidate(b)))
        .map((f) => ({
          definition_id: f.row.id,
          name: f.row.name,
          state: this.state(f),
        })),
      ...(flows.length === 0
        ? { problem: 'Ningún flujo de la tienda escucha los mensajes de WhatsApp.' }
        : {}),
      messages: diagnosed,
      ...(!inbox
        ? { message_problem: 'Ver mensajes de WhatsApp requiere permiso de la bandeja de WhatsApp.' }
        : diagnosed.length === 0
          ? { message_problem: 'No hay mensajes entrantes de WhatsApp que coincidan.' }
          : {}),
    };
  }

  private state({ row, published }: ListeningFlow): string {
    if (row.status === 'archived') return 'archivado';
    if (!published) return 'sin publicar (solo el borrador escucha WhatsApp)';
    if (row.status !== 'active') return 'sin publicar';
    return row.is_enabled === false ? 'pausado' : 'activo';
  }

  private candidate(flow: ListeningFlow) {
    return {
      id: flow.row.id,
      trigger_priority: flow.row.trigger_priority,
      definition: (flow.published ?? flow.row.draft_definition) as WorkflowDefinitionV1,
    };
  }

  private async listeningFlows(
    storeId: number,
    visible: Record<string, unknown> | null,
  ): Promise<ListeningFlow[]> {
    const rows = (await this.prisma.workflow_definitions.findMany({
      where: { store_id: storeId, ...(visible ? { id: visible.id as never } : {}) },
      select: {
        id: true,
        name: true,
        status: true,
        is_enabled: true,
        trigger_priority: true,
        published_version_id: true,
        draft_definition: true,
      },
      orderBy: { id: 'asc' },
      take: MAX_FLOWS,
    })) as unknown as FlowRow[];
    const versionIds = rows.flatMap((r) => (r.published_version_id ? [r.published_version_id] : []));
    const versions: Array<{ id: number; definition: unknown }> = versionIds.length
      ? await this.prisma.workflow_versions.findMany({
          where: { store_id: storeId, id: { in: versionIds } },
          select: { id: true, definition: true },
        })
      : [];
    const byId = new Map<number, unknown>(versions.map((v) => [v.id, v.definition]));
    return rows.flatMap((row): ListeningFlow[] => {
      const published = byId.get(row.published_version_id ?? 0) as WorkflowDefinitionV1 | undefined;
      if (listensWhatsapp(published)) return [{ row, published: published! }];
      // A published version that does not listen wins over a draft that does.
      return listensWhatsapp(row.draft_definition as WorkflowDefinitionV1)
        ? [{ row, published: null }]
        : [];
    });
  }

  private async messages(
    context: ReturnType<WorkflowWhatsappDiagnosisService['ctx']>,
    input: WhatsappDiagnosisInput,
    phone: string,
  ): Promise<MessageRow[]> {
    const storeId = context.store_id;
    const seesAll = canSeeAllCrm(context);
    let conversationIds: number[] | null = null;
    if (phone || !seesAll) {
      const found = await this.prisma.crm_conversations.findMany({
        where: {
          store_id: storeId,
          channel: 'whatsapp',
          ...(phone ? { contact_address: { endsWith: phone.slice(-10) } } : {}),
          ...(!seesAll ? { assigned_user_id: context.user_id } : {}),
          ...(input.conversation_id !== undefined ? { id: input.conversation_id } : {}),
        },
        select: { id: true },
        take: phone ? 10 : 50,
      });
      const ids = found.map((c) => c.id);
      if (ids.length === 0) return [];
      conversationIds = ids;
    } else if (input.conversation_id !== undefined) {
      conversationIds = [input.conversation_id];
    }
    return (await this.prisma.crm_messages.findMany({
      where: {
        store_id: storeId,
        channel: 'whatsapp',
        direction: 'inbound',
        ...(conversationIds ? { conversation_id: { in: conversationIds } } : {}),
        ...(input.message_id !== undefined ? { id: input.message_id } : {}),
      },
      select: { id: true, conversation_id: true, body: true, created_at: true },
      orderBy: { id: 'desc' },
      take: DIAGNOSIS_MAX_MESSAGES,
    })) as MessageRow[];
  }

  private async diagnoseMessage(
    context: ReturnType<WorkflowWhatsappDiagnosisService['ctx']>,
    message: MessageRow,
    flows: ListeningFlow[],
    inbox: boolean,
    timeZone: string,
    visible: Record<string, unknown> | null,
  ) {
    const storeId = context.store_id;
    const conversation = await this.prisma.crm_conversations.findFirst({
      where: { id: message.conversation_id, store_id: storeId },
      select: { id: true, customer_id: true, assigned_user_id: true },
    });
    if (!conversation) return null;
    // Review r21 (M9): never expose metadata, tags, segments or executions of
    // another advisor's conversation when the caller lacks CRM see-all access.
    const readable =
      inbox && (canSeeAllCrm(context) || conversation.assigned_user_id === context.user_id);
    if (!readable) return null;
    const head = {
      message_id: message.id,
      conversation_id: message.conversation_id,
      received_at: message.created_at.toISOString(),
      excerpt: excerpt(message.body),
    };

    const chat = await this.facts(storeId, conversation, message, timeZone);
    const now = new Date();
    let wouldAct: number | null = null;
    let acting: ListeningFlow | undefined;
    const evaluated = [...flows]
      .sort((a, b) => byPriority(this.candidate(a), this.candidate(b)))
      .map((flow) => {
        const cfg = whatsappConfigOf(flow.published!)!;
        const failed = failedFilters(cfg, chat);
        const state = this.state(flow);
        const out: Record<string, unknown> = {
          definition_id: flow.row.id,
          name: flow.row.name,
          state,
          failed_filters: failed,
        };
        if (failed.length || state !== 'activo') return out;
        if (acting) {
          out.result = `Coincide, pero actúa antes «${acting.row.name}» por prioridad.`;
          return out;
        }
        acting = flow;
        if (chat.agent.status === 'active' && hasKeyword(chat.text, cfg.silence?.keywords)) {
          out.result = 'El mensaje tiene una palabra de silencio: pausa la IA en el chat.';
          return out;
        }
        const quiet = silenceReason(cfg, { ...chat, now });
        if (!quiet) wouldAct = flow.row.id;
        out.result = quiet
          ? `Coincide, pero calla: ${agentReasonEs(quiet)}.`
          : 'Es el flujo que respondería con el estado actual.';
        return out;
      });

    return {
      ...head,
      would_act: wouldAct,
      flows: evaluated,
      ...(await this.executions(storeId, message, visible)),
    };
  }

  private async facts(
    storeId: number,
    conversation: { id: number; customer_id: number | null; assigned_user_id: number | null },
    message: MessageRow,
    timeZone: string,
  ): Promise<WhatsappChatFacts> {
    const earlier = await this.prisma.crm_messages.findFirst({
      where: {
        store_id: storeId,
        conversation_id: conversation.id,
        direction: 'inbound',
        id: { lt: message.id },
      },
      select: { id: true },
    });
    let tagIds: number[] | null = null;
    let segmentIds: number[] | null = null;
    if (conversation.customer_id) {
      if (this.segments) {
        const [m] = await this.segments.membershipsOf([conversation.customer_id]);
        tagIds = (m?.tags ?? []).map((t) => t.id);
        segmentIds = (m?.segments ?? []).map((s) => s.id);
      } else {
        const rows = await this.prisma.crm_customer_tags.findMany({
          where: { store_id: storeId, customer_id: conversation.customer_id },
          select: { tag_id: true },
        });
        tagIds = rows.map((r) => r.tag_id);
      }
    }
    const agent: CrmAgentStateView = await this.agentState.get(storeId, conversation.id);
    return {
      text: message.body ?? '',
      is_first_message: !earlier,
      is_opt_out: isOptOutKeyword(message.body),
      assigned_user_id: conversation.assigned_user_id ?? null,
      tag_ids: tagIds,
      segment_ids: segmentIds,
      agent,
      // Hours are judged at the arrival; `silenceReason` gets the current time.
      now: message.created_at,
      time_zone: timeZone,
    };
  }

  private isVisibleDefinition(
    visible: Record<string, unknown> | null,
    definitionId: number,
  ): boolean {
    if (!visible) return true;
    const filter = record(visible.id);
    if (Array.isArray(filter.notIn)) return !filter.notIn.map(Number).includes(definitionId);
    if (Array.isArray(filter.in)) return filter.in.map(Number).includes(definitionId);
    return true;
  }

  /** What really happened with the message: queued starts and AI turns (visible flows only). */
  private async executions(
    storeId: number,
    message: MessageRow,
    visible: Record<string, unknown> | null,
  ) {
    const ofMessage = (kind: string, root: string) =>
      this.prisma.workflow_outbox.findMany({
        where: {
          store_id: storeId,
          kind,
          payload: { path: [root, 'conversation_id'], equals: message.conversation_id },
        },
        orderBy: { id: 'desc' },
        take: 50,
        select: { status: true, payload: true, last_error: true },
      }) as unknown as Promise<OutboxRow[]>;
    const same = (rows: OutboxRow[], root: string) =>
      rows.filter((r) => Number(record(record(r.payload)[root]).message_id) === message.id);
    const starts = same(await ofMessage(START_KIND, 'event_context'), 'event_context').filter((r) =>
      this.isVisibleDefinition(visible, Number(record(r.payload).definition_id)),
    );

    if (starts.length === 0) {
      const [event] = same(await ofMessage(BUSINESS_EVENT_OUTBOX_KIND, 'context'), 'context');
      return {
        started: false,
        execution_note:
          event?.status === 'dead'
            ? `El mensaje no se pudo procesar: ${event.last_error ?? 'error sin detalle'}.`
            : event && event.status !== 'done'
              ? 'El mensaje todavía está en la cola.'
              : 'No quedó ninguna solicitud en cola para este mensaje (ningún flujo coincidió o la IA callaba; los registros antiguos se depuran).',
      };
    }

    const runs: Record<string, unknown>[] = [];
    for (const start of starts) {
      const payload = record(start.payload);
      const key = String(payload.idempotency_key ?? '');
      const opened = key
        ? await this.prisma.workflow_instance_events.findFirst({
            where: { store_id: storeId, idempotency_key: systemIdempotencyKey(key) },
            select: { instance_id: true },
          })
        : null;
      const run: Record<string, unknown> = { definition_id: Number(payload.definition_id) };
      if (start.status === 'dead') {
        run.error = `No arrancó: ${start.last_error ?? 'error sin detalle'}.`;
      } else if (!opened) {
        run.result =
          start.status === 'done'
            ? 'Se descartó antes de empezar (la IA quedó en silencio, llegó un mensaje más nuevo, el cliente ya había entrado, el flujo se apagó o se llenó el cupo).'
            : 'Está en cola para arrancar.';
      } else {
        const instance = await this.prisma.workflow_instances.findFirst({
          where: { id: opened.instance_id, store_id: storeId },
          select: { id: true, reference: true, status: true },
        });
        const resolved = await this.prisma.workflow_instance_events.findFirst({
          where: { store_id: storeId, instance_id: opened.instance_id, type: AGENT_RESOLVED_EVENT },
          orderBy: { seq: 'desc' },
          select: { payload: true },
        });
        run.instance_id = opened.instance_id;
        run.reference = instance?.reference ?? null;
        run.status = instance?.status ?? null;
        run.ai_result = agentResultEs(resolved?.payload)?.text ?? 'La IA todavía no ha resuelto el turno.';
      }
      runs.push(run);
    }
    return { started: runs.some((r) => r.instance_id !== undefined), executions: runs };
  }

  private async timeZone(storeId: number): Promise<string> {
    const store = await this.prisma.withoutScope().stores.findFirst({
      where: { id: storeId },
      select: { timezone: true },
    });
    return store?.timezone || DEFAULT_STORE_TIMEZONE;
  }
}

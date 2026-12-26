import { readBackLine } from '../../../ai-engine/tools/applied-output';
import { Injectable, Logger } from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { NotificationsSseService } from '../notifications/notifications-sse.service';
import { SseNotificationPayload } from '../notifications/interfaces/notification-events.interface';
// Circular with the feed file (it imports the helpers below). Safe: both sides
// only touch the other's exports inside function bodies, never at load time.
import { buildAgentLiveEvent } from '../vex/services/vex-activity-feed.service';

/** One screen's worth. Past this it is an audit export, not a review panel. */
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;

/**
 * Messages scanned to build the feed.
 *
 * The trace lives inside `ai_messages.tool_calls`, so there is no way to filter for
 * "applied writes" in SQL without a JSON predicate that would not use an index.
 * Reading a bounded recent window and filtering in memory is the honest trade: the
 * feed is a review surface over recent activity, not a full history query.
 */
const SCAN_WINDOW = 400;

/**
 * Same budget the agent loop uses when persisting a tool result.
 *
 * Kept identical on purpose: `wasApplied` falls back to a regex when the JSON is
 * truncated, and that fallback was calibrated against this length.
 */
const APPLIED_RESULT_MAX_CHARS = 1000;

export interface ActivityEntry {
  at: Date;
  conversation_id: number;
  /** Which agent applied the change (`vexi`, `vex`, …). Absent on legacy rows. */
  agent_key?: string;
  tool: string;
  /** What the person asked for, in the words the tool recorded. */
  operation: string;
  applied: boolean;
  /** `ui` for interface commands, `write` for data changes (default). */
  kind?: 'write' | 'ui';
  /** Screen the UI command ran on, when the result carried it. */
  module_key?: string;
  /** Outcome of a UI command (`ok`, `no_host`, `needs_user_input`, …). */
  status?: string;
  /** The document that justified it, when one did. */
  document?: {
    attachment_id: string;
    original_name: string;
  };
  linked_entity_type?: string;
  linked_entity_id?: number;
}

/**
 * Whether a traced call is an interface command (G12).
 *
 * UI commands never mutate data — they drive the browser — so they are not
 * "applied writes", but "what Vexi changed on the screen for the user" still
 * belongs in the review trail next to the writes, correlated by turn.
 */
export function isUiAuditEntry(toolName: unknown): boolean {
  return typeof toolName === 'string' && toolName.startsWith('ui_');
}

/** Argument keys whose values are PII and never land in the audit trail. */
const UI_AUDIT_SENSITIVE_KEYS = [
  'document',
  'documento',
  'cedula',
  'cédula',
  'nit',
  'phone',
  'telefono',
  'teléfono',
  'celular',
  'mobile',
  'email',
  'correo',
  'address',
  'direccion',
  'dirección',
];

/**
 * Redacts one audit value (G12).
 *
 * Record names travel ("Orden 1046 de Acme") because the trail is useless
 * without them; documents and phones do not. Keyed by argument name rather
 * than by shape, so a new sensitive field is one list entry, not a regex.
 */
export function redactUiAuditValue(key: string, value: unknown): unknown {
  const lower = key.toLowerCase();
  if (UI_AUDIT_SENSITIVE_KEYS.some((sensitive) => lower.includes(sensitive))) {
    return '[redactado]';
  }
  return value;
}

/** Redacts a whole arguments map, preserving the record names. */
export function redactUiAuditArgs(
  args: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!args || typeof args !== 'object') return {};
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    redacted[key] = redactUiAuditDeep(key, value);
  }
  return redacted;
}

/** Recurses into plain objects AND arrays so PII nested in lists is redacted too. */
function redactUiAuditDeep(key: string, value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) =>
      item !== null && typeof item === 'object' && !Array.isArray(item)
        ? redactUiAuditArgs(item as Record<string, unknown>)
        : redactUiAuditValue(key, item),
    );
  }
  if (value !== null && typeof value === 'object') {
    return redactUiAuditArgs(value as Record<string, unknown>);
  }
  return redactUiAuditValue(key, value);
}

/** The operation in the words the arguments carry, never a raw route. */
export function describeAgentOperation(call: Record<string, any>): string {
  const args = call?.arguments as Record<string, any> | undefined;
  if (args?.path && args?.method) {
    const domain = String(args.path)
      .split('/')
      .filter((segment) => segment && !/^\d+$/.test(segment))
      .slice(-1)[0];
    const verb =
      {
        POST: 'registró',
        PATCH: 'modificó',
        PUT: 'reemplazó',
        DELETE: 'archivó',
      }[String(args.method).toUpperCase()] ?? 'cambió';
    return `${verb} ${domain?.replace(/-/g, ' ') ?? 'un registro'}`;
  }
  return String(call?.name ?? 'operación').replace(/_/g, ' ');
}

/** Redacted one-line summary of the call arguments (max 280 chars). */
export function summarizeAgentArgs(args: unknown): string {
  const redacted = redactUiAuditArgs(args as Record<string, unknown>);
  const summary = Object.entries(redacted)
    .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
    .join(' ');
  return summary.slice(0, 280);
}

/** Feed/live title for an applied agent action: `Vex: …` / `Vexi: …`. */
export function agentFeedTitle(
  agentKey: string,
  call: Record<string, any>,
): string {
  return `${agentKey === 'vex' ? 'Vex' : 'Vexi'}: ${describeAgentOperation(call)}`;
}

/**
 * The review trail for everything Vexi changed.
 *
 * An agent with write access to a commerce's inventory, payroll and accounting is
 * only acceptable if the owner can go back and see what it did. This is that view,
 * and it is built from what actually happened rather than from what the agent said:
 * the `applied: true` marker comes from the tool's own return value, and the document
 * link comes from the row `linkTo()` stamped after the write landed.
 *
 * Reconstructed from the persisted trace instead of a dedicated audit table on
 * purpose. A second table would have to be written by the same code path that
 * performs the write, which means a failure there either loses the audit entry or
 * fails the write — and the trace is already persisted for the transcript.
 */
@Injectable()
export class VexiActivityService {
  private readonly logger = new Logger(VexiActivityService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly sse: NotificationsSseService,
  ) {}

  /**
   * Records a write the person approved, at the moment it lands.
   *
   * Needed because the approval is a SEPARATE request from the turn that proposed
   * it: the loop persists `write_endpoint`'s proposal (`requires_confirmation`), and
   * the apply arrives later on `POST confirmations/apply`. A trail rebuilt only from
   * the turn's `tool_calls` therefore shows every proposal and not one applied
   * change — which is the opposite of what an owner reviewing the agent needs.
   *
   * Written as an `ai_messages` row of role `tool` so `list()` keeps ONE source of
   * truth instead of unioning a second table. `conversation_id` is required by that
   * table, so a voice approval — which has no conversation — is logged and skipped
   * rather than silently attached to an unrelated thread.
   */
  async recordApplied(input: {
    conversationId?: number;
    tool: string;
    args: Record<string, unknown>;
    output: string;
    /** Agent that applied the change; stamped on the trace for the audit feed. */
    agent_key?: string;
  }): Promise<void> {
    if (!input.conversationId) {
      this.logger.warn(
        `Applied write "${input.tool}" not recorded: the approval carried no conversation_id.`,
      );
      return;
    }

    const readback = readBackLine(input.output);
    try {
      const row = await this.prisma.ai_messages.create({
        data: {
          conversation_id: input.conversationId,
          role: 'tool',
          // The transcript renders `content`; an applied write has no prose, and a
          // duplicate of the tool payload here would show up twice in the thread.
          content: '',
          tool_calls: [
            {
              name: input.tool,
              arguments: input.args,
              // Truncated to the same budget the loop uses when it persists a
              // result, so `wasApplied`'s tolerance for truncation still holds.
              result: input.output.slice(0, APPLIED_RESULT_MAX_CHARS),
              // Aparte del resultado recortado: lo lee la continuación.
              ...(readback ? { readback } : {}),
              ...(input.agent_key ? { agent_key: input.agent_key } : {}),
            },
          ],
        },
      });
      this.emitLive(row.id, row.created_at, input);
    } catch (error: any) {
      // Never fails the apply. The change already landed in the business; refusing
      // the response now would tell the person their approved change did not happen.
      this.logger.error(
        `Could not record applied write "${input.tool}": ${error?.message}`,
      );
    }
  }

  /**
   * Pushes the applied action live over the store notifications SSE
   * (`vex_agent_action`). The id is the one the same `ai_messages` row gets in
   * `GET store/vex/activity-feed` (`agent-<row id>-0`), so the frontend dedupes.
   * Never throws: a failed push must not look like a failed apply.
   */
  private emitLive(
    messageId: number,
    createdAt: Date | undefined,
    input: {
      conversationId?: number;
      tool: string;
      args: Record<string, unknown>;
      agent_key?: string;
    },
  ): void {
    try {
      const storeId = RequestContextService.getStoreId();
      if (!storeId) return;
      const agent = input.agent_key === 'vex' ? 'vex' : 'vexi';
      const call = { name: input.tool, arguments: input.args };
      const event = buildAgentLiveEvent({
        id: `agent-${messageId}-0`,
        title: agentFeedTitle(agent, call),
        description: summarizeAgentArgs(input.args),
        created_at: createdAt ?? new Date(),
        agent,
        tool: input.tool,
        conversation_id: input.conversationId,
      });
      // Live-only frame: the string id never touches the `notifications` table.
      this.sse.push(storeId, event as unknown as SseNotificationPayload);
    } catch (error: any) {
      this.logger.error(
        `Could not push live agent action "${input.tool}": ${error?.message}`,
      );
    }
  }

  /**
   * Deja en la conversación el acuse del cambio que sí se aplicó.
   *
   * La fila de auditoría que escribe `recordApplied` va con `content: ''` a
   * propósito, y el navegador solo pinta el acuse en vivo, en la respuesta del
   * POST. Resultado: al reabrir la conversación quedaban dos propuestas
   * seguidas y ningún desenlace — se leía como que Vexi pidió permiso dos veces
   * y nunca hizo nada, justo lo contrario de lo que pasó.
   *
   * Va como mensaje `assistant` y SIN `tool_calls`, así que el feed de
   * actividad —que filtra por `tool_calls: { not: null }`— no lo cuenta dos
   * veces: la fila de auditoría sigue siendo la única evidencia del cambio.
   * También es la señal que corta la detección de propuestas pendientes en el
   * turno siguiente.
   *
   * Best-effort, igual que `recordApplied`: el cambio ya aterrizó en el
   * negocio y perder su acuse no puede convertirse en un error para la persona.
   */
  async recordAppliedNarration(input: {
    conversationId?: number;
    summary?: string | null;
  }): Promise<void> {
    const summary = input.summary?.trim();
    if (!input.conversationId || !summary) return;

    try {
      await this.prisma.ai_messages.create({
        data: {
          conversation_id: input.conversationId,
          role: 'assistant',
          content: summary,
        },
      });
    } catch (error: any) {
      this.logger.error(
        `Could not record the applied-write acknowledgement: ${error?.message}`,
      );
    }
  }

  async list(limit = DEFAULT_LIMIT): Promise<ActivityEntry[]> {
    // Checked, not used as a filter: without a store in context the scoped client
    // has nothing to scope by, and answering with an empty list beats answering
    // with somebody else's activity.
    if (!RequestContextService.getStoreId()) return [];

    const capped = Math.min(Math.max(limit || DEFAULT_LIMIT, 1), MAX_LIMIT);

    // No tenant predicate written here on purpose. `ai_messages` is one of the
    // relationally-scoped models in `StorePrismaService`, which injects
    // `conversation: { store_id, organization_id }` into every `where` — adding a
    // second `conversation` key would collide with the injected one, and the safe
    // outcome of that collision is not guaranteed to be the narrower filter.
    const messages = await this.prisma.ai_messages.findMany({
      where: {
        tool_calls: { not: null },
      },
      orderBy: { id: 'desc' },
      take: SCAN_WINDOW,
      select: {
        conversation_id: true,
        created_at: true,
        tool_calls: true,
      },
    });

    const documents = await this.prisma.ai_attachments.findMany({
      where: { linked_entity_type: { not: null } },
      orderBy: { id: 'desc' },
      take: SCAN_WINDOW,
      select: {
        id: true,
        original_name: true,
        conversation_id: true,
        linked_entity_type: true,
        linked_entity_id: true,
        linked_at: true,
      },
    });

    const entries: ActivityEntry[] = [];

    for (const message of messages) {
      const calls = Array.isArray(message.tool_calls)
        ? (message.tool_calls as Array<Record<string, any>>)
        : [];

      for (const call of calls) {
        // UI commands (G12): recorded next to the writes, correlated by
        // conversation (= turn), with PII redacted. They never carry
        // `applied: true` — driving a screen is not changing the business —
        // so they enter through their own branch instead of `wasApplied`.
        if (isUiAuditEntry(call?.name)) {
          entries.push(this.describeUiCommand(message, call));
          if (entries.length >= capped) return entries;
          continue;
        }

        const applied = this.wasApplied(call?.result);
        // Reads are the overwhelming majority of the trace and they are not what
        // this view is for: an owner reviewing the agent wants the changes.
        if (!applied) continue;

        // Preferred: the handle the call itself carried. Exact, and it works for a
        // document uploaded before the conversation existed — which is the normal
        // case, because the panel stages the file while the thread is still new and
        // the attachment row therefore has no `conversation_id` to match on.
        const handle = this.attachmentIdOf(call);

        const document =
          (handle !== null
            ? documents.find((candidate) => candidate.id === handle)
            : undefined) ??
          documents.find(
            (candidate) =>
              candidate.conversation_id === message.conversation_id &&
              candidate.linked_at !== null &&
              Math.abs(
                candidate.linked_at.getTime() - message.created_at.getTime(),
              ) < 5 * 60 * 1000,
          );

        entries.push({
          at: message.created_at,
          conversation_id: message.conversation_id,
          ...(typeof call?.agent_key === 'string' && call.agent_key
            ? { agent_key: call.agent_key }
            : {}),
          tool: String(call?.name ?? 'desconocida'),
          operation: this.describeOperation(call),
          applied: true,
          ...(document
            ? {
                document: {
                  attachment_id: `att_${document.id}`,
                  original_name: document.original_name,
                },
                linked_entity_type: document.linked_entity_type ?? undefined,
                linked_entity_id: document.linked_entity_id ?? undefined,
              }
            : {}),
        });

        if (entries.length >= capped) return entries;
      }
    }

    return entries;
  }

  /**
   * Whether the tool reported the change as landed.
   *
   * Matches on the marker the tools themselves emit rather than assuming a
   * non-error result means success — a write that came back `applied: false` with a
   * validation message must not appear in the trail as a change to the business.
   */
  private wasApplied(result: unknown): boolean {
    if (typeof result !== 'string') return false;

    try {
      const parsed = JSON.parse(result) as { applied?: unknown };
      return parsed?.applied === true;
    } catch {
      // Truncated at 1.000 chars on persist, so a long result may not parse. The
      // marker sits at the head of the object, which survives truncation.
      return /"applied"\s*:\s*true/.test(result);
    }
  }

  /**
   * The attachment the call declared, as a numeric id.
   *
   * Accepts `att_4` and a bare `4` for the same reason `parseHandle` does: the model
   * writes the handle, and a dropped prefix must not cost the audit trail its link
   * between the document and the record it justified.
   */
  private attachmentIdOf(call: Record<string, any>): number | null {
    const raw = String(call?.arguments?.attachment_id ?? '').trim();
    if (!raw) return null;

    const digits = raw.startsWith('att_') ? raw.slice(4) : raw;
    const id = Number(digits);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  /**
   * One UI command as an audit entry (G12).
   *
   * The envelope is `{turno, module_key, acción, resultado}`: the turn is
   * `conversation_id`, the screen comes from the result the browser reported
   * (`module`, `screen.module_key` or `target`), the action is the command
   * with its redacted arguments, and the result is the `status` the screen
   * answered. `applied` stays false — navigating and filtering are reviewable
   * activity, not changes to the business.
   */
  private describeUiCommand(
    message: { conversation_id: number; created_at: Date },
    call: Record<string, any>,
  ): ActivityEntry {
    const result = this.parseUiResult(call?.result);
    const args = redactUiAuditArgs(call?.arguments);
    const argSummary = Object.entries(args)
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join(' ')
      .slice(0, 200);

    return {
      at: message.created_at,
      conversation_id: message.conversation_id,
      ...(typeof call?.agent_key === 'string' && call.agent_key
        ? { agent_key: call.agent_key }
        : {}),
      tool: String(call?.name ?? 'desconocida'),
      operation: argSummary
        ? `${String(call?.name)} ${argSummary}`
        : String(call?.name ?? 'operación'),
      applied: false,
      kind: 'ui',
      module_key: result.moduleKey,
      status: result.status,
    };
  }

  /** Best-effort read of the screen outcome the browser reported. */
  private parseUiResult(result: unknown): {
    moduleKey?: string;
    status?: string;
  } {
    if (typeof result !== 'string') return {};
    try {
      const parsed = JSON.parse(result) as Record<string, any>;
      const screen = parsed?.screen as Record<string, any> | undefined;
      const moduleKey =
        (typeof parsed?.module === 'string' && parsed.module) ||
        (typeof screen?.module_key === 'string' && screen.module_key) ||
        (typeof parsed?.target === 'string' && parsed.target) ||
        undefined;
      const status =
        typeof parsed?.status === 'string' ? parsed.status : undefined;
      return { moduleKey, status };
    } catch {
      return {};
    }
  }

  /** The operation in the words the arguments carry, never a raw route. */
  private describeOperation(call: Record<string, any>): string {
    const args = call?.arguments as Record<string, any> | undefined;

    if (args?.path && args?.method) {
      const domain = String(args.path)
        .split('/')
        .filter((segment) => segment && !/^\d+$/.test(segment))
        .slice(-1)[0];

      const verb =
        {
          POST: 'registró',
          PATCH: 'modificó',
          PUT: 'reemplazó',
          DELETE: 'archivó',
        }[String(args.method).toUpperCase()] ?? 'cambió';

      return `${verb} ${domain?.replace(/-/g, ' ') ?? 'un registro'}`;
    }

    return String(call?.name ?? 'operación');
  }
}

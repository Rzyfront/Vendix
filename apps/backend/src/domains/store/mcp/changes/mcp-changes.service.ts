import { Injectable, Logger } from '@nestjs/common';
import type {
  mcp_change_requests,
  platform_whatsapp_approval_status_enum,
  Prisma,
} from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import { AuditResource, AuditService } from '@common/audit/audit.service';
import {
  AIToolRegistry,
  holdsToolPermissions,
  toolPreviewHash,
} from '../../../../ai-engine/tools/ai-tool-registry';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { resolveStoreAccessContext } from '../../../../common/utils/user-store-permissions.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  ChangeEngine,
  ChangeOutcome,
  MAX_CHANGE_RESULT,
  NotAllowed,
  PreparedChange,
} from '../../change-approvals/change-engine';
import { storeMoney } from '../../change-approvals/store-money';
import { storeAdminUrl } from '../../notifications/store-admin-url.util';
import { OrdersService } from '../../orders/orders.service';
import { SettingsService } from '../../settings/settings.service';
import { SubscriptionGateConfig } from '../../subscriptions/config/subscription-gate.config';
import { SubscriptionAccessService } from '../../subscriptions/services/subscription-access.service';
import { NotApprovable } from '../../vendix-whatsapp-assistant/approval-details';
import {
  canonicalJson,
  VexiConfirmationService,
} from '../../vexi/vexi-confirmation.service';
import { LateWithholdingService } from '../../withholding-tax/late-withholding.service';
import type { McpSession } from '../auth/mcp-principal.service';
import { McpConfigService } from '../config/mcp-config.service';
import { redactSecretText } from '../catalog/mcp-output';
import {
  MCP_CHANGE_STUCK_MINUTES,
  MCP_CHANGE_TTL_MINUTES,
  MCP_CHANGES_PATH,
  MCP_INNER_BREAK,
  MCP_LONG_LINE,
  MCP_MAX_CONFIG_SUMMARY,
  MCP_CONNECT_PERMISSION,
  MCP_MAX_PENDING_CHANGES,
  MCP_PANEL_PLACE,
  MCP_PROPOSE_SCOPE,
} from '../mcp.constants';
import { mcpException } from '../mcp-error';
import { isMcpOpen, McpSettingsService } from '../settings/mcp-settings.service';
import { McpChangeNoticesService } from './mcp-change-notices.service';
import {
  assertChangeData,
  DO_IT_IN_VENDIX,
  cleanArgs,
  MCP_CHANGES,
  proposableTool,
  refusedArgs,
} from './mcp-change-rules';

const MAX_SUMMARY = 8_000;
const LISTED = 50;
/** Distingue lo que cortó una desconexión de lo que la persona descartó. */
const DISCONNECTED_RESULT = 'Se desconectó la inteligencia artificial.';
const READ_ONLY_RESULT = 'La conexión pasó a solo consultar.';

/** `pending` vencido o de una conexión cortada ya no se puede aprobar. */
export type McpChangeStatus =
  | platform_whatsapp_approval_status_enum
  | 'expired'
  | 'disconnected';

/** Lo que ve la IA: nunca el permiso de un solo uso ni cómo aprobar. */
export type ProposalResult =
  | { ok: true; change: { id: number; summary: string; expires_at: Date; repeated: boolean; url: string | null } }
  | { ok: false; code: string; text: string };

const no = (code: string, text: string): ProposalResult => ({ ok: false, code, text });

const ROW_INCLUDE = {
  store: { select: { name: true } },
  api_key: { select: { name: true, revoked_at: true, expires_at: true } },
} as const;
type Row = mcp_change_requests & {
  store: { name: string };
  api_key: { name: string; revoked_at: Date | null; expires_at: Date | null };
};

/**
 * QUI-1385 — cambios que propone una IA externa y aprueba la persona.
 *
 * Proponer entra con la llave; aprobar, solo con la sesión de la persona en
 * Vendix o desde su WhatsApp vinculado. Son dos caminos que no se tocan: nada
 * de lo que recibe la IA sirve para aprobar. La fila es el permiso: vence,
 * sirve una vez y solo para esa persona, tienda, conexión y datos.
 */
@Injectable()
export class McpChangesService {
  private readonly logger = new Logger(McpChangesService.name);
  private readonly engine: ChangeEngine;
  /** Los de Configuración viven en su propio catálogo (QUI-1550). */
  private readonly config_engine: ChangeEngine;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly store_prisma: StorePrismaService,
    private readonly tools: AIToolRegistry,
    confirmations: VexiConfirmationService,
    orders: OrdersService,
    withholding: LateWithholdingService,
    store_settings: SettingsService,
    private readonly settings: McpSettingsService,
    private readonly subscriptions: SubscriptionAccessService,
    private readonly gate: SubscriptionGateConfig,
    private readonly audit: AuditService,
    private readonly notices: McpChangeNoticesService,
    private readonly config: McpConfigService,
  ) {
    const engine = (registry: AIToolRegistry) =>
      new ChangeEngine(registry, confirmations, store_prisma, orders, withholding, () =>
        storeMoney(store_settings, prisma, true),
      );
    this.engine = engine(tools);
    this.config_engine = engine(config.registry);
  }

  // ── La IA propone ─────────────────────────────────────────────────────────

  async propose(
    session: McpSession,
    action: string,
    given: Record<string, unknown>,
    now = new Date(),
  ): Promise<ProposalResult> {
    if (session.changes === 'off_in_store') {
      return no('CHANGES_DISABLED', `Esta tienda no permite proponer cambios desde una IA. Se enciende en Vendix, en ${MCP_PANEL_PLACE}.`);
    }
    if (session.changes !== 'on') {
      return no('CHANGES_NOT_ALLOWED', `Esta conexión solo consulta. Para proponer cambios, la persona cambia el modo de esta conexión en Vendix, en ${MCP_PANEL_PLACE}.`);
    }
    const tool = this.proposable(action);
    if (!tool) return no('NOT_ALLOWED', DO_IT_IN_VENDIX);
    if (!holdsToolPermissions(tool, session.context.permissions ?? [])) {
      return no('PERMISSION_DENIED', 'Tu usuario no tiene permiso para hacer ese cambio en Vendix.');
    }
    // En Configuración un dato vacío es un cambio (quitar un texto) y las fichas
    // dicen qué se acepta.
    const is_config = McpConfigService.isChange(action);
    const args = is_config ? structuredClone(given) : cleanArgs(action, structuredClone(given));
    const refused = is_config ? null : refusedArgs(action, args);
    if (refused) return no('DATA_NOT_ALLOWED', refused);

    const request_hash = createHash('sha256')
      .update(canonicalJson({ action, args }))
      .digest('hex');

    let prepared: { change: PreparedChange; summary: string };
    try {
      prepared = await RequestContextService.runIsolated(
        { ...session.context },
        () => this.prepare(action, args),
      );
    } catch (error) {
      if (error instanceof NotApprovable) return no('NOT_ALLOWED', channelText(error.message));
      if (!(error instanceof VendixHttpException)) throw error;
      return no('INVALID_ARGS', `No se puede proponer ese cambio: ${channelText(error.message)}`);
    }

    const { change, summary } = prepared;
    const preview_hash = toolPreviewHash(change.preview);
    const saved = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        // Toma la llave: propuestas a la vez se cuentan una por una, y una
        // conexión que se acaba de cortar ya no deja nada pendiente.
        const { count } = await tx.store_api_keys.updateMany({
          where: { id: session.api_key_id, revoked_at: null },
          data: { last_used_at: now },
        });
        if (count === 0) return 'revoked' as const;
        const same = await this.findSame(tx, session, request_hash, now);
        if (same?.preview_hash === preview_hash && same.summary === summary) {
          return { row: same, repeated: true };
        }
        if (same) {
          // Lo que mostraba ya no es lo que hay: aprobarlo no serviría.
          await tx.mcp_change_requests.updateMany({
            where: { id: same.id, status: 'pending' },
            data: {
              status: 'superseded',
              finished_at: now,
              result: 'Los datos cambiaron y se propuso otra vez con los actuales.',
            },
          });
        }
        const waiting = await tx.mcp_change_requests.count({
          where: { api_key_id: session.api_key_id, status: 'pending', expires_at: { gt: now } },
        });
        if (waiting >= MCP_MAX_PENDING_CHANGES) return 'full' as const;
        const row = await tx.mcp_change_requests.create({
          data: {
            api_key_id: session.api_key_id,
            user_id: session.user_id,
            store_id: session.store_id,
            action,
            arguments: change.args as Prisma.InputJsonObject,
            summary,
            preview_hash,
            request_hash,
            expires_at: new Date(now.getTime() + MCP_CHANGE_TTL_MINUTES * 60_000),
          },
          include: ROW_INCLUDE,
        });
        return { row, repeated: false };
      },
    );
    if (saved === 'revoked') return no('NOT_ALLOWED', 'Esta conexión ya no está activa.');
    if (saved === 'full') {
      return no('TOO_MANY_PENDING', `Hay ${MCP_MAX_PENDING_CHANGES} cambios sin responder. Pide a la persona que los apruebe o los descarte en Vendix.`);
    }
    if (!saved.repeated) {
      await this.notices.pending(
        {
          id: saved.row.id,
          user_id: session.user_id,
          store_id: session.store_id,
          store_name: saved.row.store.name,
          connection_name: saved.row.api_key.name,
          summary,
        },
        now,
      );
    }
    return this.proposed(session, saved.row, saved.repeated);
  }

  /** Solo los de su propia conexión: otro «no existe». */
  async statusFor(session: McpSession, id: number, now = new Date()) {
    const row = await this.prisma.mcp_change_requests.findFirst({
      where: {
        id,
        api_key_id: session.api_key_id,
        user_id: session.user_id,
        store_id: session.store_id,
      },
      include: ROW_INCLUDE,
    });
    return (
      row && {
        ...toView(row, now),
        summary: summaryForAi(session, row),
        result: resultForAi(session, row, toView(row, now).result),
      }
    );
  }

  /** Cómo quedaron los que propuso una conexión, para su actividad. */
  async statusesOf(
    store_id: number,
    api_key_id: number,
    ids: number[],
    now = new Date(),
  ): Promise<Map<number, McpChangeStatus>> {
    if (!ids.length) return new Map();
    const rows = await this.prisma.mcp_change_requests.findMany({
      where: { id: { in: ids }, store_id, api_key_id },
      include: ROW_INCLUDE,
    });
    return new Map(rows.map((row) => [row.id, statusOf(row, now)]));
  }

  private findSame(
    db: Prisma.TransactionClient,
    session: McpSession,
    request_hash: string,
    now: Date,
  ): Promise<Row | null> {
    return db.mcp_change_requests.findFirst({
      where: {
        api_key_id: session.api_key_id,
        user_id: session.user_id,
        store_id: session.store_id,
        request_hash,
        status: 'pending',
        expires_at: { gt: now },
      },
      include: ROW_INCLUDE,
    });
  }

  private async proposed(session: McpSession, row: Row, repeated: boolean): Promise<ProposalResult> {
    return {
      ok: true,
      change: {
        id: row.id,
        summary: summaryForAi(session, row),
        expires_at: row.expires_at,
        repeated,
        url: await storeAdminUrl(this.prisma, session.store_id, `${MCP_CHANGES_PATH}/${row.id}`),
      },
    };
  }

  private async prepare(action: string, args: Record<string, unknown>) {
    const change = await this.engineOf(action).prepare(action, args);
    const summary = await this.summary(change);
    if (!summary) {
      throw new NotApprovable(`Ese cambio tiene datos que no se pueden mostrar completos antes de aprobarlo. ${DO_IT_IN_VENDIX}`);
    }
    return { change, summary };
  }

  /** Lo que la persona aprueba, escrito por Vendix y no por la IA. */
  private async summary(change: PreparedChange): Promise<string | null> {
    if (change.amount !== undefined) {
      throw new NotApprovable(`Ese cambio mueve dinero. ${DO_IT_IN_VENDIX}`);
    }
    if (McpConfigService.isChange(change.action)) {
      const settings = this.config.summary(change.preview);
      if (settings.length > MCP_MAX_CONFIG_SUMMARY) {
        throw new NotApprovable(
          `Es demasiado largo para aprobarlo por aquí: caben ${MCP_MAX_CONFIG_SUMMARY.toLocaleString('es-CO')} caracteres, contando el antes y el después. La persona lo hace en Vendix, en Configuración.`,
        );
      }
      return settings;
    }
    const effect = await this.catalogSummary(change);
    const { max_summary, too_long } = MCP_CHANGES[change.action];
    if (effect && effect.length > (max_summary ?? MAX_SUMMARY)) {
      throw new NotApprovable(
        too_long ??
          'Es demasiado largo para una sola aprobación. Divídelo en grupos más pequeños y propón cada uno.',
      );
    }
    return effect;
  }

  private async catalogSummary(change: PreparedChange): Promise<string | null> {
    await assertChangeData(change.action, change.args, this.store_prisma);
    const { args: rules, hides } = MCP_CHANGES[change.action];
    return this.engine.effect(change, { rules, hides, single_line: true });
  }

  private proposable(action: string) {
    return McpConfigService.isChange(action)
      ? this.config.registry.get(action)
      : proposableTool(this.tools, action);
  }

  private engineOf(action: string): ChangeEngine {
    return McpConfigService.isChange(action) ? this.config_engine : this.engine;
  }

  // ── La persona responde ───────────────────────────────────────────────────

  /** Los suyos en la tienda en la que está. */
  async list(now = new Date()) {
    const { user_id, store_id } = this.person();
    const rows = await this.prisma.mcp_change_requests.findMany({
      where: { user_id, store_id },
      include: ROW_INCLUDE,
      orderBy: { id: 'desc' },
      take: LISTED,
    });
    // La lista solo muestra el título: el texto completo se pide al abrir uno.
    return rows.map((row) => toView({ ...row, summary: shorten(row.summary) }, now));
  }

  async get(id: number, now = new Date()) {
    return toView(await this.mine(id), now);
  }

  async approve(id: number, now = new Date()) {
    const row = await this.mine(id);
    await this.run(row, 'vendix', now);
    return this.get(id);
  }

  async discard(id: number, now = new Date()) {
    const row = await this.mine(id);
    await this.close(row, now);
    return this.get(id);
  }

  /** Botón del WhatsApp vinculado de la persona. Devuelve qué decirle. */
  async answerFromWhatsapp(
    user_id: number,
    id: number,
    choice: 'approve' | 'discard',
    now = new Date(),
  ): Promise<{ text: string; store_id?: number }> {
    const row = await this.prisma.mcp_change_requests.findFirst({
      where: { id, user_id },
      include: ROW_INCLUDE,
    });
    if (!row) return { text: 'Ese cambio ya no está disponible.' };
    const { store_id } = row;
    if (choice === 'discard') {
      if (await this.close(row, now)) return { text: 'Listo, no se aplicó nada.', store_id };
    } else {
      if (!(await this.notices.canUseWhatsapp(user_id, store_id))) {
        return { text: 'Aquí ya no puedes aprobar cambios de esa tienda. Hazlo en Vendix.', store_id };
      }
      const outcome = await this.run(row, 'whatsapp', now);
      if (outcome) return { text: outcome.text, store_id };
    }
    const fresh = await this.prisma.mcp_change_requests.findFirst({
      where: { id, user_id },
      include: ROW_INCLUDE,
    });
    return { text: LATE[fresh ? statusOf(fresh, now) : 'cancelled'], store_id };
  }

  /** Desconectar, o dejarla solo para consultar, cancela lo pendiente. */
  async cancelOf(
    api_key_id: number,
    now = new Date(),
    why: 'disconnected' | 'read_only' = 'disconnected',
  ): Promise<void> {
    await this.prisma.mcp_change_requests.updateMany({
      where: { api_key_id, status: 'pending' },
      data: { status: 'cancelled', finished_at: now, result: why === 'read_only' ? READ_ONLY_RESULT : DISCONNECTED_RESULT },
    });
  }

  private async close(row: Row, now: Date): Promise<boolean> {
    const { count } = await this.prisma.mcp_change_requests.updateMany({
      where: { id: row.id, user_id: row.user_id, status: 'pending', expires_at: { gt: now } },
      data: { status: 'cancelled', finished_at: now },
    });
    return count > 0;
  }

  /**
   * Quién aprueba sale de la sesión del panel. Una llave, de la familia que
   * sea, no es una persona.
   */
  private person(): { user_id: number; store_id: number } {
    const context = RequestContextService.getContext();
    if (
      !context?.user_id ||
      !context.store_id ||
      context.auth_source === 'api_key' ||
      context.api_key_id
    ) {
      throw mcpException('MCP_CHANGE_NOT_FOUND');
    }
    return { user_id: context.user_id, store_id: context.store_id };
  }

  /** De otra persona «no existe», también para quien administra la tienda. */
  private async mine(id: number): Promise<Row> {
    const { user_id, store_id } = this.person();
    const row = await this.prisma.mcp_change_requests.findFirst({
      where: { id, user_id },
      include: ROW_INCLUDE,
    });
    if (!row) throw mcpException('MCP_CHANGE_NOT_FOUND');
    if (row.store_id !== store_id) throw mcpException('MCP_CHANGE_OTHER_STORE');
    return row;
  }

  // ── Aplicar ───────────────────────────────────────────────────────────────

  /** `null`: ya no se podía responder. Vendix y WhatsApp reservan la misma fila. */
  private async run(row: Row, via: 'vendix' | 'whatsapp', now: Date): Promise<ChangeOutcome | null> {
    const outcome = await ChangeEngine.once({
      claim: () =>
        this.prisma.mcp_change_requests.updateMany({
          where: { id: row.id, user_id: row.user_id, status: 'pending', expires_at: { gt: now } },
          data: { status: 'executing', approved_at: now, approved_via: via },
        }),
      apply: (progress) => this.apply(row, progress, now),
      save: ({ status, text }) =>
        this.prisma.mcp_change_requests.updateMany({
          where: { id: row.id, status: 'executing' },
          data: { status, result: text.slice(0, MAX_CHANGE_RESULT), finished_at: new Date() },
        }),
      log: (message) => this.logger.error(`MCP change ${row.id} (${row.action}) ${message}`),
    });
    if (outcome) await this.recordAudit(row, via, outcome);
    return outcome;
  }

  /** Todo se lee otra vez: conexión, persona, permisos, interruptores y plan. */
  private async apply(row: Row, progress: { started: boolean }, now: Date): Promise<ChangeOutcome> {
    const key = await this.prisma.store_api_keys.findFirst({
      where: {
        id: row.api_key_id,
        store_id: row.store_id,
        acting_user_id: row.user_id,
        revoked_at: null,
      },
      select: { scopes: true, expires_at: true },
    });
    if (!key || (key.expires_at && key.expires_at <= now) || !key.scopes.includes(MCP_PROPOSE_SCOPE)) {
      throw new NotAllowed('Esa inteligencia artificial ya no está conectada. No se aplicó nada.');
    }
    const context = await resolveStoreAccessContext(this.prisma, row.user_id, row.store_id, now);
    if (!context?.permissions?.includes(MCP_CONNECT_PERMISSION)) {
      throw new NotAllowed('Ya no tienes acceso a esa tienda o a sus conexiones. No se aplicó nada.');
    }
    const switches = await this.settings.switches(row.store_id);
    if (!isMcpOpen(switches) || !switches.changes_enabled) {
      throw new NotAllowed('Los cambios propuestos por una IA están apagados en esta tienda. No se aplicó nada.');
    }
    const { mode } = await this.subscriptions.canUseModule(row.store_id, 'store-operations');
    if (mode === 'block' && this.gate.isEnforce()) {
      throw new NotAllowed('El plan de la tienda no permite hacer cambios ahora. No se aplicó nada.');
    }
    const tool = this.proposable(row.action);
    if (!tool) throw new NotAllowed(`Ese cambio ya no se aprueba aquí. ${DO_IT_IN_VENDIX}`);
    if (!holdsToolPermissions(tool, context.permissions)) {
      throw new NotAllowed('Ya no tienes permiso para ese cambio. No se aplicó nada.');
    }
    return RequestContextService.runIsolated({ ...context, request_id: randomUUID() }, () =>
      this.engineOf(row.action).apply(
        // La cantidad de dinero no aplica: `summary` rechaza lo que la tenga.
        { ...row, amount: null },
        row.user_id,
        {
          summary: (change) => this.summary(change),
          plain: channelText,
          execution: {},
          onApplied: async () => undefined,
        },
        progress,
      ),
    );
  }

  private async recordAudit(row: Row, via: string, { status }: ChangeOutcome): Promise<void> {
    try {
      await this.audit.log({
        userId: row.user_id,
        storeId: row.store_id,
        action: 'MCP_CHANGE_APPROVED',
        resource: AuditResource.SETTINGS,
        resourceId: row.id,
        newValues: {
          action: row.action,
          ...changedSetting(row),
          connection_id: row.api_key_id,
          via,
          status,
        },
        metadata: { connection_name: row.api_key.name, status },
      });
    } catch (error) {
      this.logger.error(`MCP change ${row.id} not audited: ${(error as Error)?.name}`);
    }
  }
}

/** Un correo entero no cabe en la respuesta, y quien lo lee completo es la persona. */
function shorten(summary: string): string {
  return summary
    .split('\n')
    .map((line) =>
      line.length > MCP_LONG_LINE
        ? `${line.slice(0, 200).split(MCP_INNER_BREAK).join(' ')}… (${line.length.toLocaleString('es-CO')} caracteres; completo en Vendix)`
        : line,
    )
    .join('\n');
}

/** Lo que Vendix leyó de la persona no viaja a una conexión que no lo permite. */
function summaryForAi({ personal_data }: McpSession, { action, summary, arguments: args }: Row): string {
  const personal = McpConfigService.isChange(action)
    ? McpConfigService.isPersonal(action, args)
    : MCP_CHANGES[action]?.personal;
  if (personal_data || !personal) return shorten(summary);
  const title = McpConfigService.titleWithoutName(action, args) ?? summary.split('\n')[0];
  return `${title}\nLos datos personales se ven en Vendix.`;
}

/** El resultado repite el título del cambio. */
function resultForAi(
  { personal_data }: McpSession,
  { action, summary, arguments: args }: Row,
  result: string | null,
): string | null {
  const title = McpConfigService.titleWithoutName(action, args);
  if (personal_data || !title || !result) return result;
  return result.split(summary.split('\n')[0]).join(title);
}

/** Qué ajuste se cambió, para la auditoría. Sin los datos: pueden ser personales. */
function changedSetting({ action, arguments: args }: Row): Record<string, unknown> {
  if (!McpConfigService.isChange(action)) return {};
  const { ajuste, operacion, id } = args as Record<string, unknown>;
  return { setting: ajuste, operation: operacion, ...(id === undefined ? {} : { record_id: id }) };
}

/** Los avisos compartidos con WhatsApp nombran ese canal. */
function channelText(text: string): string {
  return redactSecretText(text).replace(/ por WhatsApp\b/g, ' por esta conexión').slice(0, 400);
}

const LATE: Record<McpChangeStatus, string> = {
  applied: 'Ese cambio ya se aplicó.',
  executing: 'Ese cambio ya se envió. Revísalo en Vendix.',
  unknown: 'Ese cambio ya se envió. Revísalo en Vendix.',
  expired: 'Ese cambio venció y no se aplicó.',
  disconnected: 'Esa inteligencia artificial ya no está conectada. No se aplicó nada.',
  pending: 'Ese cambio ya no está disponible.',
  awaiting_amount: 'Ese cambio ya no está disponible.',
  failed: 'Ese cambio ya no está disponible y no se aplicó.',
  changed: 'Ese cambio ya no está disponible y no se aplicó.',
  cancelled: 'Ese cambio ya no está disponible y no se aplicó.',
  superseded: 'Ese cambio ya no está disponible y no se aplicó.',
};

function statusOf(row: Row, now: Date): McpChangeStatus {
  if (row.status === 'executing') {
    const since = row.approved_at?.getTime() ?? 0;
    return now.getTime() - since > MCP_CHANGE_STUCK_MINUTES * 60_000
      ? 'unknown'
      : 'executing';
  }
  if (row.status === 'cancelled' && row.result === DISCONNECTED_RESULT) {
    return 'disconnected';
  }
  if (row.status !== 'pending') return row.status;
  if (row.expires_at <= now) return 'expired';
  const { revoked_at, expires_at } = row.api_key;
  return revoked_at || (expires_at && expires_at <= now) ? 'disconnected' : 'pending';
}

function toView(row: Row, now: Date) {
  const [title, ...lines] = row.summary.split('\n');
  const status = statusOf(row, now);
  return {
    id: row.id,
    status,
    title,
    lines: lines.map((line) => line.split(MCP_INNER_BREAK).join('\n')),
    store_name: row.store.name,
    connection_name: row.api_key.name,
    result:
      row.result ??
      (status === 'unknown'
        ? 'No se pudo confirmar si quedó. Revísalo en Vendix antes de pedirlo otra vez.'
        : null),
    approved_via: row.approved_via,
    created_at: row.created_at,
    expires_at: row.expires_at,
    finished_at: row.finished_at,
  };
}
export type McpChangeView = ReturnType<typeof toView>;

import { Inject, Injectable, Logger } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import type Redis from 'ioredis';
import { AIToolRegistry } from '../../../../ai-engine/tools/ai-tool-registry';
import { AuditResource, AuditService } from '@common/audit/audit.service';
import {
  RequestContext,
  RequestContextService,
} from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { REDIS_CLIENT } from '../../../../common/redis/redis.module';
import {
  activePermissionNames,
  resolveStoreAccessContext,
} from '../../../../common/utils/user-store-permissions.util';
import { EmailService } from '../../../../email/email.service';
import { buildNotificationEmail } from '../../../../email/templates/notification-email.template';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { MCP_KEYS_WHERE } from '../../integrations/api-keys/api-key.util';
import {
  ApiKeyOwnerScope,
  PUBLIC_SELECT,
  StoreApiKeysService,
} from '../../integrations/api-keys/store-api-keys.service';
import { McpChangesService } from '../changes/mcp-changes.service';
import { McpActivityService } from '../activity/mcp-activity.service';
import type {
  CreateMcpConnectionDto,
  UpdateMcpConnectionModeDto,
} from '../dto/mcp-connections.dto';
import { buildMcpGuide, McpGuide } from '../guide/mcp-guide';
import { mcpException } from '../mcp-error';
import { mcpActionTitle } from '../mcp-tools.service';
import {
  MCP_CONNECT_PERMISSION,
  MCP_CONSENT_TEXT,
  MCP_CONSENT_VERSION,
  MCP_MANAGE_PERMISSION,
  MCP_PASSWORD_ATTEMPTS,
  MCP_PASSWORD_WINDOW_SECONDS,
  MCP_PERSONAL_DATA_SCOPE,
  MCP_PROPOSE_SCOPE,
} from '../mcp.constants';
import { isMcpOpen, McpSettingsService } from '../settings/mcp-settings.service';

const CONNECTION_SELECT = {
  ...PUBLIC_SELECT,
  auth_method: true,
  client_name: true,
  acting_user: { select: { id: true, first_name: true, last_name: true } },
} as const;

/** Desconectadas y vencidas que se muestran; las activas salen todas. */
const PAST_CONNECTIONS = 50;

type ConnectionStatus = 'active' | 'expired' | 'revoked';

interface ConnectionRow {
  id: number;
  name: string;
  prefix: string;
  scopes: string[];
  auth_method?: string;
  client_name?: string | null;
  acting_user_id: number;
  last_used_at: Date | null;
  last_used_ip: string | null;
  expires_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
  acting_user?: {
    id: number;
    first_name: string | null;
    last_name: string | null;
  };
}

/**
 * Conexiones de IA de la tienda, desde el panel. Cada persona crea la suya y
 * nadie puede crear una a nombre de otra; quien administra ve y desconecta
 * todas.
 */
@Injectable()
export class McpConnectionsService {
  private readonly logger = new Logger(McpConnectionsService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly keys: StoreApiKeysService,
    private readonly settings: McpSettingsService,
    private readonly activity: McpActivityService,
    private readonly audit: AuditService,
    private readonly email: EmailService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly registry: AIToolRegistry,
    private readonly changes: McpChangesService,
  ) {}

  async getSettings() {
    const { owner, manages } = this.session();
    return {
      ...(await this.settings.switches(owner.store_id)),
      can_manage: manages,
      endpoint: McpSettingsService.endpoint(),
      consent: { version: MCP_CONSENT_VERSION, text: MCP_CONSENT_TEXT },
    };
  }

  /** Lo mismo que `getSettings`, para que la pantalla no pierda datos. */
  async setEnabled(enabled: boolean) {
    await this.settings.setEnabled(this.session().owner, enabled);
    return this.getSettings();
  }

  /** `session()` deja por fuera a quien no entra con su sesión del panel. */
  guide(): McpGuide {
    this.session();
    return buildMcpGuide(McpSettingsService.endpoint());
  }

  async setChangesEnabled(enabled: boolean) {
    await this.settings.setChangesEnabled(this.session().owner, enabled);
    return this.getSettings();
  }

  async list(now = new Date()) {
    const { owner, manages } = this.session();
    const mine = {
      store_id: owner.store_id,
      ...MCP_KEYS_WHERE,
      ...(manages ? {} : { acting_user_id: owner.user_id }),
    };
    const [active, past] = await Promise.all([
      this.prisma.store_api_keys.findMany({
        where: {
          ...mine,
          revoked_at: null,
          OR: [{ expires_at: null }, { expires_at: { gt: now } }],
        },
        select: CONNECTION_SELECT,
        orderBy: { id: 'desc' },
      }),
      this.prisma.store_api_keys.findMany({
        where: {
          ...mine,
          OR: [{ revoked_at: { not: null } }, { expires_at: { lte: now } }],
        },
        select: CONNECTION_SELECT,
        orderBy: { id: 'desc' },
        take: PAST_CONNECTIONS,
      }),
    ]);
    return [...active, ...past].map((row) => toView(row, owner.user_id, now));
  }

  /** El secreto viaja una sola vez, en esta respuesta. */
  async create(dto: CreateMcpConnectionDto, now = new Date()) {
    const { owner } = this.session();
    const { secret, ...row } = await this.connect(owner, dto, undefined, now);
    return { ...toView(row, owner.user_id, now), secret };
  }

  /**
   * Único punto donde nace una conexión, con llave o iniciando sesión: mismos
   * interruptores, permiso, contraseña, tope, registro y aviso. Con `oauth` el
   * secreto devuelto no se usa ni se muestra: nadie lo conoce.
   */
  async connect(
    owner: ApiKeyOwnerScope,
    dto: CreateMcpConnectionDto,
    oauth?: { grant_id: string; client_name: string },
    now = new Date(),
  ) {
    const switches = await this.settings.switches(owner.store_id);
    if (!isMcpOpen(switches)) throw mcpException('MCP_DISABLED');
    if (dto.can_propose && !switches.changes_enabled) {
      throw mcpException('MCP_CHANGES_DISABLED');
    }
    // La misma lectura que hará la conexión: una llave que nunca serviría
    // (soporte de Vendix dentro de la tienda, por ejemplo) no se crea.
    const access = await resolveStoreAccessContext(
      this.prisma,
      owner.user_id,
      owner.store_id,
      now,
    );
    if (!access?.permissions?.includes(MCP_CONNECT_PERMISSION)) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
    await this.assertPassword(owner.user_id, dto.password);

    const created = await this.keys.createFor(
      owner,
      {
        name: dto.name,
        scopes: [
          'mcp:read',
          ...(dto.personal_data ? [MCP_PERSONAL_DATA_SCOPE] : []),
          ...(dto.can_propose ? [MCP_PROPOSE_SCOPE] : []),
        ],
        expires_in_days: dto.expires_in_days,
      },
      now,
      'mcp',
      oauth,
    );
    await this.audit.log({
      userId: owner.user_id,
      storeId: owner.store_id,
      organizationId: owner.organization_id,
      action: 'MCP_CONNECTION_CREATED',
      resource: AuditResource.SETTINGS,
      resourceId: created.id,
      newValues: {
        name: created.name,
        scopes: created.scopes,
        expires_at: created.expires_at,
        auth_method: oauth ? 'oauth' : 'key',
        consent_version: dto.consent_version,
      },
    });
    await this.notify(
      owner,
      'Conectaste una inteligencia artificial',
      (store) =>
        `La conexión «${created.name}» ya puede consultar ${store} con tus permisos${dto.can_propose ? ' y proponer cambios que tú apruebas' : ''}.`,
    );
    return created;
  }

  /**
   * Cambia solo el alcance: la llave y el inicio de sesión siguen iguales, y la
   * siguiente petición ya lo lee. Permitir más lo decide la persona a cuyo
   * nombre aprueba, con su contraseña; permitir menos, también quien administra.
   */
  async setMode(
    id: number,
    { can_propose, password }: UpdateMcpConnectionModeDto,
    now = new Date(),
  ) {
    const { owner, manages } = this.session();
    const row = await this.find(id, owner, manages);
    const view = toView(row, owner.user_id, now);
    if (view.status !== 'active' || (can_propose && !view.is_mine)) {
      throw mcpException('MCP_CONNECTION_NOT_FOUND');
    }
    if (view.can_propose === can_propose) return view;
    if (can_propose) {
      const switches = await this.settings.switches(owner.store_id);
      if (!switches.changes_enabled) throw mcpException('MCP_CHANGES_DISABLED');
      await this.assertPassword(owner.user_id, password ?? '');
    }
    const scopes = [
      ...row.scopes.filter((scope) => scope !== MCP_PROPOSE_SCOPE),
      ...(can_propose ? [MCP_PROPOSE_SCOPE] : []),
    ];
    const { count } = await this.prisma.store_api_keys.updateMany({
      where: { id: row.id, store_id: owner.store_id, revoked_at: null },
      data: { scopes },
    });
    if (!count) throw mcpException('MCP_CONNECTION_NOT_FOUND');
    if (!can_propose) await this.changes.cancelOf(row.id, now, 'read_only');
    await this.audit.log({
      userId: owner.user_id,
      storeId: owner.store_id,
      organizationId: owner.organization_id,
      action: 'MCP_CONNECTION_MODE_CHANGED',
      resource: AuditResource.SETTINGS,
      resourceId: row.id,
      oldValues: { scopes: row.scopes },
      newValues: { name: row.name, scopes },
    });
    if (can_propose) {
      await this.notify(
        owner,
        'Una conexión de inteligencia artificial ya puede proponer cambios',
        (store) =>
          `Cambiaste el modo de la conexión «${row.name}»: además de consultar ${store}, ahora puede proponer cambios que tú apruebas.`,
      );
    }
    return toView({ ...row, scopes }, owner.user_id, now);
  }

  /** Corta al instante: la llave se lee de la base en cada petición. */
  async revoke(id: number, now = new Date()) {
    const { owner, manages } = this.session();
    const row = await this.find(id, owner, manages);
    if (!row.revoked_at) {
      await this.prisma.store_api_keys.updateMany({
        where: { id: row.id, store_id: owner.store_id, revoked_at: null },
        data: { revoked_at: now },
      });
      await this.changes.cancelOf(row.id, now);
      await this.audit.log({
        userId: owner.user_id,
        storeId: owner.store_id,
        organizationId: owner.organization_id,
        action: 'MCP_CONNECTION_REVOKED',
        resource: AuditResource.SETTINGS,
        resourceId: row.id,
        newValues: { name: row.name, acting_user_id: row.acting_user_id },
      });
    }
    return toView(
      { ...row, revoked_at: row.revoked_at ?? now },
      owner.user_id,
      now,
    );
  }

  async activityOf(id: number, page: number, limit: number) {
    const { owner, manages } = this.session();
    const row = await this.find(id, owner, manages);
    const { data, total } = await this.activity.list(
      owner.store_id,
      row.id,
      page,
      limit,
    );
    const statuses = await this.changes.statusesOf(
      owner.store_id,
      row.id,
      data.flatMap(({ change_id }) => change_id ?? []),
    );
    return {
      total,
      data: data.map(({ proposal, change_id, ...entry }) => ({
        ...entry,
        title: mcpActionTitle(this.registry, entry.action, proposal),
        /** Cómo quedó lo que propuso; `null` si no dejó un cambio. */
        change_status:
          change_id === null ? null : (statuses.get(change_id) ?? 'unknown'),
      })),
    };
  }

  /** Una conexión ajena o de otra tienda «no existe» para quien no administra. */
  private async find(
    id: number,
    owner: ApiKeyOwnerScope,
    manages: boolean,
  ): Promise<ConnectionRow> {
    const row = await this.prisma.store_api_keys.findFirst({
      where: {
        id,
        store_id: owner.store_id,
        ...MCP_KEYS_WHERE,
        ...(manages ? {} : { acting_user_id: owner.user_id }),
      },
      select: CONNECTION_SELECT,
    });
    if (!row) throw mcpException('MCP_CONNECTION_NOT_FOUND');
    return row;
  }

  private session(): { owner: ApiKeyOwnerScope; manages: boolean } {
    const context: RequestContext | undefined =
      RequestContextService.getContext();
    if (
      !context?.store_id ||
      !context.organization_id ||
      !context.user_id ||
      context.auth_source === 'api_key'
    ) {
      throw mcpException('MCP_CONNECTION_NOT_FOUND');
    }
    return {
      owner: {
        store_id: context.store_id,
        organization_id: context.organization_id,
        user_id: context.user_id,
      },
      manages:
        context.is_super_admin ||
        activePermissionNames(context.permissions).includes(
          MCP_MANAGE_PERMISSION,
        ),
    };
  }

  private async assertPassword(
    user_id: number,
    password: string,
  ): Promise<void> {
    const key = `mcp:password:${user_id}`;
    // Se cuenta antes de comparar: intentos en paralelo no pasan del límite.
    await this.redis.set(key, 0, 'EX', MCP_PASSWORD_WINDOW_SECONDS, 'NX');
    if ((await this.redis.incr(key)) > MCP_PASSWORD_ATTEMPTS) {
      throw mcpException('MCP_TOO_MANY_ATTEMPTS');
    }
    const user = await this.prisma.users.findUnique({
      where: { id: user_id },
      select: { password: true },
    });
    if (!user?.password || !(await bcrypt.compare(password, user.password))) {
      throw mcpException('MCP_PASSWORD_INVALID');
    }
    await this.redis.del(key);
  }

  /** Aviso de seguridad. Nunca lleva la llave ni impide el cambio. */
  private async notify(
    owner: ApiKeyOwnerScope,
    title: string,
    what: (store: string) => string,
  ): Promise<void> {
    try {
      const [user, store] = await Promise.all([
        this.prisma.users.findUnique({
          where: { id: owner.user_id },
          select: { email: true, first_name: true },
        }),
        this.prisma.stores.findUnique({
          where: { id: owner.store_id },
          select: { name: true },
        }),
      ]);
      if (!user?.email) return;
      const message = buildNotificationEmail({
        firstName: user.first_name,
        storeName: store?.name ?? null,
        title,
        body: `${what(store?.name ?? 'tu tienda')} Si no fuiste tú, cambia tu contraseña: eso la desconecta.`,
        actionUrl: null,
      });
      await this.email.sendEmail(
        user.email,
        message.subject,
        message.html,
        message.text,
      );
    } catch (error) {
      this.logger.error(`MCP connection e-mail failed: ${(error as Error)?.name}`);
    }
  }
}

function toView(row: ConnectionRow, viewer: number, now: Date) {
  const status: ConnectionStatus = row.revoked_at
    ? 'revoked'
    : row.expires_at && row.expires_at <= now
      ? 'expired'
      : 'active';
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    auth_method: row.auth_method ?? 'key',
    client_name: row.client_name ?? null,
    status,
    personal_data: row.scopes.includes(MCP_PERSONAL_DATA_SCOPE),
    can_propose: row.scopes.includes(MCP_PROPOSE_SCOPE),
    is_mine: row.acting_user_id === viewer,
    user_name: row.acting_user
      ? [row.acting_user.first_name, row.acting_user.last_name]
          .filter(Boolean)
          .join(' ')
      : null,
    last_used_at: row.last_used_at,
    last_used_ip: row.last_used_ip,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    created_at: row.created_at,
  };
}
